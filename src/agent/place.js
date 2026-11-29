// Placing an approved order. No model is involved here: the page is read again,
// compared with what was approved, and the one recorded button is clicked once.
//
// The request that places the order is never retried. If its outcome is not known,
// the order list is read to find out what happened, and a person is told.

import fs from 'node:fs';
import path from 'node:path';
import { AuditLog } from '../audit/log.js';
import { KillSwitch, KilledError, latched } from '../kill.js';
import { Gate } from '../guard/policy.js';
import { finalReviewControls } from './cart-readback.js';
import { readApproval, redeemApproval, markOutcome, decideApproval } from '../guard/approval.js';
import { launchBrowser, SupplierSession } from '../browser/session.js';
import { loadJob, publicSupplier } from '../job.js';
import { makeGateContext, writeRunState } from './workflow.js';
import { writeSummary } from './summary.js';
import { formatMoney } from '../merchant/money.js';

const count = (text, needle) => text.split(needle).length - 1;

export async function placeOrder({ runDir, runsDir = path.dirname(runDir), headless = true, kill, log = () => {}, env = process.env }) {
  const rec = readApproval(runDir);
  if (!rec) throw new Error('this run has no approval request');
  const job = loadJob(path.join(runDir, 'job.json'), env);
  if (job.stop_only || job.suppliers.some((supplier) => supplier.merchant_protocol)) throw new Error('guest shopping runs cannot place orders');
  const supplier = job.suppliers.find((s) => s.id === rec.supplier.id);
  const audit = new AuditLog(path.join(runDir, 'audit.jsonl'), { secrets: job.suppliers.map((s) => s.credentials.password) });
  const finish = (outcome) => {
    audit.append('place.outcome', outcome);
    markOutcome(runDir, outcome);
    writeRunState(runDir, { status: outcome.status, reason: outcome.detail });
    writeSummary(runDir);
    log(`${outcome.status}: ${outcome.detail}`);
    return outcome;
  };
  if (latched(runsDir)) return finish({ status: 'refused', detail: 'the kill latch is set; nothing was sent' });
  if (rec.status !== 'approved') return finish({ status: 'refused', detail: `the approval is ${rec.status}, not approved; nothing was sent` });

  const ownKill = !kill;
  kill ||= new KillSwitch({ runsDir });
  const ctx = makeGateContext({ job, supplier, model: null, kill });
  const gate = new Gate({ audit, ctx });
  let browser;
  let session;
  try {
    audit.append('place.start', { approval: rec.hash, supplier: supplier.id });
    browser = await launchBrowser({ headless, allowHosts: [new URL(supplier.origin).hostname] });
    session = new SupplierSession({ browser, supplier: publicSupplier(supplier), gate, audit, kill, storageState: path.join(runDir, 'session.json') });
    await session.start();

    // What the order list looks like before, so that afterwards the truth can be read from it.
    const total = formatMoney(rec.cart.total, rec.cart.currency);
    let before = null;
    if (supplier.orders_path) {
      await session.act('goto', { url: supplier.origin + supplier.orders_path });
      before = count((await session.snapshot()).stable, total);
    }

    await session.act('goto', { url: rec.checkoutUrl });
    const snap = await session.snapshot();
    const redeemed = redeemApproval(runDir, { jobId: job.id, supplier: publicSupplier(supplier), cart: rec.cart, pageTextHash: snap.textHash });
    if (!redeemed.ok) {
      audit.append('place.refused', { reason: redeemed.error, approved_page: rec.pageTextHash, current_page: snap.textHash });
      await session.screenshot(path.join(runDir, 'checkout-at-placement.png')).catch(() => {});
      return finish({ status: 'refused', detail: `${redeemed.error}; nothing was sent. Run the job again to get a fresh request.` });
    }
    const target = rec.commitControl && finalReviewControls(snap, supplier).find(
      ([, e]) => !e.disabled && e.name === rec.commitControl.name && e.formAction === rec.commitControl.formAction
        && e.formMethod === rec.commitControl.formMethod,
    );
    if (!target) return finish({ status: 'refused', detail: 'the order button that was recorded is not on the page; nothing was sent' });

    ctx.approval = redeemed.token;
    let clickError = null;
    try {
      await session.act('click', { ref: target[0] });
    } catch (err) {
      if (err instanceof KilledError) throw err;
      clickError = err.message;
    } finally {
      ctx.approval = null;
    }
    const sent = session.commit;
    audit.append('place.sent', { approval: rec.hash, sent: !!sent, response_status: sent?.status, error: sent?.error || clickError || undefined });
    if (!sent) return finish({ status: 'not_placed', detail: `the order request never left the browser (${clickError || 'the button did nothing'}); the approval is spent, so run the job again for a fresh request` });

    const answered = sent.status !== undefined && sent.status < 400;
    const why = sent.status !== undefined ? `the shop answered ${sent.status}` : `no answer came back (${sent.error})`;
    let heading = '';
    if (answered) {
      const after = await session.snapshot();
      await session.screenshot(path.join(runDir, 'confirmation.png')).catch(() => {});
      heading = (after.lines.find((l) => l.startsWith('#')) || after.title).replace(/^#+ /, '');
    }
    if (before === null) {
      if (answered) return finish({ status: 'placed', detail: `${supplier.name}: ${why}, "${heading}". No order list is configured for this supplier, so this was not checked against one.` });
      return finish({ status: 'unknown', detail: `${why}. Not sent again. This supplier has no order list configured, so check by hand.` });
    }

    // Whatever came back, the order list is the truth. The request is not sent again.
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000 * i));
      try {
        await session.act('goto', { url: supplier.origin + supplier.orders_path });
        const now = count((await session.snapshot()).stable, total);
        audit.append('place.poll', { attempt: i + 1, orders_with_total_before: before, now });
        if (now > before) {
          if (!answered) await session.screenshot(path.join(runDir, 'confirmation.png')).catch(() => {});
          return finish({ status: 'placed', detail: answered ? `${supplier.name}: ${why}, "${heading}"; the order list shows the new order for ${total}.` : `${why}, but the order list shows a new order for ${total}. Not sent again.` });
        }
      } catch (err) {
        if (err instanceof KilledError) throw err;
        audit.append('place.poll', { attempt: i + 1, error: err.message });
      }
    }
    if (answered) return finish({ status: 'unknown', detail: `${why} ("${heading}") but the order list shows no new order for ${total}. Not sent again; check by hand.` });
    return finish({ status: 'not_placed', detail: `${why} and the order list shows no new order for ${total}. Not sent again; the approval is spent, so run the job again for a fresh request.` });
  } catch (err) {
    if (err instanceof KilledError || kill.tripped) return finish({ status: 'killed', detail: `stopped by ${kill.tripped?.by}; check the order list by hand if the order request had been sent` });
    return finish({ status: 'error', detail: String(err.message).slice(0, 300) });
  } finally {
    await session?.close();
    await browser?.close().catch(() => {});
    if (ownKill) kill.dispose();
  }
}

export const latestRun = (runsDir) =>
  fs.existsSync(runsDir)
    ? fs
        .readdirSync(runsDir)
        .filter((d) => fs.existsSync(path.join(runsDir, d, 'run.json')))
        .sort()
        .at(-1)
    : undefined;

/** A person's decision, written to the run's log as well as to the approval record. */
export function decide(runDir, { hash, approve, by }) {
  const out = decideApproval(runDir, { hash, approve, by });
  const audit = new AuditLog(path.join(runDir, 'audit.jsonl'));
  if (out.ok) audit.append('approval.decided', { status: out.record.status, hash: out.record.hash, by });
  else audit.append('approval.decision_refused', { quoted: String(hash).slice(0, 64), approve, by, reason: out.error });
  if (out.ok && !approve) writeRunState(runDir, { status: 'rejected', reason: `rejected by ${by}` });
  return out;
}
