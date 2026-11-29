// Placing an approved order. No model is involved here: the page is read again,
// compared with what was approved, and the one recorded button is clicked once.
//
// The request that places the order is never retried. If its outcome is not known,
// the order list is read to find out what happened, and a person is told.

import fs from 'node:fs';
import path from 'node:path';
import { AuditLog } from '../audit/log.js';
import { KillSwitch, KilledError, latched } from '../kill.js';
import { Gate, isCommitControl, isCommitRequest } from '../guard/policy.js';
import { readApproval, redeemApproval, markOutcome, decideApproval } from '../guard/approval.js';
import { launchBrowser, SupplierSession } from '../browser/session.js';
import { loadJob, publicSupplier } from '../job.js';
import { makeGateContext, writeRunState } from './workflow.js';
import { writeSummary } from './summary.js';
import { gbp } from './compare.js';

const count = (text, needle) => text.split(needle).length - 1;

export async function placeOrder({ runDir, runsDir = path.dirname(runDir), headless = true, kill, log = () => {}, env = process.env }) {
  const job = loadJob(path.join(runDir, 'job.json'), env);
  const rec = readApproval(runDir);
  if (!rec) throw new Error('this run has no approval request');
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
    const total = gbp(rec.cart.total);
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
    const target = Object.entries(snap.elements).find(
      ([, e]) => !e.disabled && e.name === rec.commitControl.name && e.formAction === rec.commitControl.formAction && isCommitControl(e, supplier),
    );
    if (!target) return finish({ status: 'refused', detail: 'the order button that was recorded is not on the page; nothing was sent' });

    let response = null;
    session.page.on('response', (r) => {
      if (isCommitRequest(r.request().method(), r.url(), supplier)) response = r.status();
    });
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
    audit.append('place.sent', { approval: rec.hash, response_status: response, error: clickError || undefined });

    if (response !== null && response < 400 && !clickError) {
      const after = await session.snapshot();
      await session.screenshot(path.join(runDir, 'confirmation.png')).catch(() => {});
      const heading = after.lines.find((l) => l.startsWith('#')) || after.title;
      return finish({ status: 'placed', detail: `${supplier.name} answered ${response}: ${heading.replace(/^#+ /, '')}`, url: after.url });
    }

    // Unknown outcome. Do not send again; go and look.
    const why = response !== null ? `the shop answered ${response}` : `no answer came back (${clickError || 'connection lost'})`;
    if (before === null) return finish({ status: 'unknown', detail: `${why}. Not retried. This supplier has no order list configured, so check by hand.` });
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      try {
        await session.act('goto', { url: supplier.origin + supplier.orders_path });
        const now = count((await session.snapshot()).stable, total);
        audit.append('place.poll', { attempt: i + 1, orders_with_total_before: before, now });
        if (now > before) {
          await session.screenshot(path.join(runDir, 'confirmation.png')).catch(() => {});
          return finish({ status: 'placed', detail: `${why}, but the order list now shows a new order for ${total}. Not retried.` });
        }
      } catch (err) {
        if (err instanceof KilledError) throw err;
        audit.append('place.poll', { attempt: i + 1, error: err.message });
      }
    }
    return finish({ status: 'not_placed', detail: `${why} and the order list shows no new order for ${total}. Not retried; the approval is spent, so run the job again for a fresh request.` });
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
