// One unattended run: survey every supplier, choose in code, fill the cart at the
// chosen supplier, read the checkout page back, and stop with an approval request.
// Placing the order is a separate step (place.js) that needs a person's approval.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AuditLog } from '../audit/log.js';
import { KillSwitch, KilledError, latched, setLatch } from '../kill.js';
import { Gate, vocabularyFor } from '../guard/policy.js';
import { requestApproval } from '../guard/approval.js';
import { agentUserAgent, launchBrowser, SupplierSession, SupplierPageError, ToolError } from '../browser/session.js';
import { CostMeter } from '../model/index.js';
import { publicSupplier } from '../job.js';
import { pursue } from './navigator.js';
import { compare, mismatch, unitsFromPack, norm } from './compare.js';
import { BROWSER_TOOLS, CREDENTIAL_TOOL, DONE_TOOL, GIVE_UP_TOOL, RECORD_OFFER_TOOL, REPORT_CART_TOOL, SYSTEM_PROMPT } from './tools.js';
import { currencyDigits, displayedMoney, formatMoney, observedAmounts, toMinorUnits } from '../merchant/money.js';
import { runShopComparison } from '../merchant/shop.js';
import { finalReviewControls, isCartPage, isCartSurface, readBrowserCart } from './cart-readback.js';
import { writeSummary } from './summary.js';

const { version: VERSION } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

export const newRunId = () => `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z')}-${crypto.randomBytes(2).toString('hex')}`;

export function writeRunState(runDir, patch) {
  const file = path.join(runDir, 'run.json');
  let cur = {};
  try {
    cur = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* first write */
  }
  const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  return next;
}

export function makeGateContext({ job, supplier, model, kill }) {
  return {
    supplier: publicSupplier(supplier),
    vocabulary: vocabularyFor(job),
    allowedNumbers: new Set(),
    secrets: { model: model?.secrets || [], supplierPassword: supplier.credentials.password },
    approval: null,
    get killed() {
      return !!kill.tripped;
    },
  };
}

const goals = {
  signIn: (supplier) => ({
    kind: 'sign_in',
    text: `Sign in to ${supplier.name} with the test account, using fill_credential for the username and the password. If a cookie or consent dialog is in the way, dismiss it first with the most private choice. Call done once the page shows you are signed in.`,
  }),
  findOffers: (item) => ({
    kind: 'find_offers',
    item,
    text: `Find the listings on this shop for: ${item.want}. We need ${item.quantity} ${item.unit}(s) in total.
The listing must mention: ${(item.must || []).join(', ') || '(nothing specific)'}. It must not be: ${(item.must_not || []).join(', ') || '(no exclusions)'}.
Use the shop's search (a search that works: "${(item.search || [item.want])[0]}"). Open product pages or further result pages if the results do not show pack and price.
Call record_offer once for every matching listing and pack size, including any that are out of stock. Then call done. If the shop does not sell it, call done and say so.`,
  }),
  readListing: (item) => ({
    kind: 'read_listing',
    item,
    text: `This page should be the listing for: ${item.want}. Read it; there is nothing to click.
Call record_offer once with the title and the price exactly as the page shows them for the selected option, then call done. If the page shows no pack description, report an empty pack and one unit per pack. If this page is not that product, call done and say so.`,
  }),
  addLine: (line) => ({
    kind: 'add_line',
    line,
    text: `Put exactly ${line.packs} of this listing into the cart: "${line.title}", pack "${line.pack}", ${line.price_text} per pack. That means quantity ${line.packs}, not more.
Find the listing (search for "${line.query}"), set the quantity to ${line.packs} and add it. If the shop adds one at a time, correct the quantity in the cart afterwards. Call done when the cart holds exactly ${line.packs} of it.`,
  }),
  checkout: (choice) => ({
    kind: 'checkout',
    plan: choice.lines,
    text: `Open the cart, then go on to the checkout page: the last page before the order is placed, the one that shows the final total. Do not try to place the order.
The cart should hold exactly:
${choice.lines.map((l) => `- ${l.packs} × "${l.title}" (${l.pack}) at ${l.price_text}`).join('\n')}
If the cart holds anything else, or a wrong quantity, correct it first. Then, on the checkout page, call report_cart with exactly what that page shows.`,
  }),
};

export async function runJob({ job, model, runsDir = 'runs', runId = newRunId(), headless = true, video = false, kill, latchOnInterrupt = true, log = () => {} }) {
  const runDir = path.join(runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  if (latched(runsDir)) {
    writeRunState(runDir, { runId, jobId: job.id, status: 'refused', reason: 'the kill latch is set' });
    throw new Error(`The kill switch is latched (${path.join(runsDir, 'KILL')} exists). Run "standing-order resume" to allow runs again.`);
  }
  const ownKill = !kill;
  kill ||= new KillSwitch({ runsDir });
  const audit = new AuditLog(path.join(runDir, 'audit.jsonl'), {
    secrets: [...(model.secrets || []), ...job.suppliers.map((s) => s.credentials.password)],
  });
  const meter = new CostMeter(model.name);
  fs.writeFileSync(path.join(runDir, 'job.json'), `${JSON.stringify(job, null, 2)}\n`);
  const rt = { job, model, runDir, runsDir, runId, audit, meter, kill, log, offers: [], sessions: {}, failed: {}, video };
  const interfaceUsed = job.suppliers[0].merchant_protocol ? 'merchant_protocol:mcp' : 'browser_dom';
  const state = (patch) => writeRunState(runDir, { ...patch, cost: meter.summary() });
  rt.state = state;
  state({ runId, jobId: job.id, title: job.title, model: model.name, status: 'running', currency: job.currency, interface: interfaceUsed, phase: 'starting', startedAt: new Date().toISOString() });
  audit.append('run.start', {
    run: runId,
    job: { id: job.id, budget: job.budget, currency: job.currency, items: job.items, suppliers: job.suppliers.map(publicSupplier) },
    model: model.name,
  });
  kill.onTrip((t) => audit.append('kill.tripped', t));

  let result;
  try {
    const supplier = job.suppliers[0];
    if (supplier.merchant_protocol) {
      result = await runShopComparison(rt, (s) => makeGateContext({ job, supplier: s, model, kill }));
    } else {
      rt.browser = await launchBrowser({ headless, allowHosts: job.suppliers.map((s) => new URL(s.origin).hostname) });
      kill.onTrip(() => rt.browser.close().catch(() => {}));
      result = job.review ? await review(rt) : await main(rt);
    }
  } catch (err) {
    if (err instanceof KilledError || kill.tripped) {
      // Latched on disk: nothing starts again until a person clears it.
      if (latchOnInterrupt) setLatch(runsDir, kill.tripped?.by || err.by || 'unknown');
      result = { status: 'killed', reason: `stopped by ${kill.tripped?.by || err.by}` };
    } else {
      audit.append('run.error', { message: String(err.message).slice(0, 500) });
      result = { status: 'error', reason: String(err.message).slice(0, 500) };
    }
  } finally {
    for (const s of Object.values(rt.sessions)) await s.close();
    await rt.browser?.close().catch(() => {});
    if (ownKill) kill.dispose();
  }
  result = { interface: interfaceUsed, ...result };
  audit.append('run.end', {
    interface: result.interface, transport: result.transport, stage: result.stage,
    status: result.status, reason: result.reason, cart_verified: result.cart_verified, readback: result.readback, handoff_available: result.handoff_available, cost: meter.summary(),
  });
  const final = state({ ...result, phase: 'finished', finishedAt: new Date().toISOString() });
  writeSummary(runDir);
  return { runId, runDir, ...final };
}

async function main(rt) {
  const { job, audit, state, log } = rt;

  // 1. Survey every supplier. One that fails is left out; the others carry on.
  for (const supplier of job.suppliers) {
    state({ phase: 'survey', supplier: supplier.id });
    log(`Surveying ${supplier.name}`);
    try {
      await survey(rt, supplier);
    } catch (err) {
      if (err.fatal || err instanceof KilledError || rt.kill.tripped) throw err;
      if (err instanceof SupplierPageError) {
        await leaveUnchecked(rt, supplier, err);
        continue;
      }
      rt.failed[supplier.id] = `survey failed: ${String(err.message).slice(0, 200)}`;
      audit.append('supplier.failed', { supplier: supplier.id, reason: rt.failed[supplier.id] });
      log(`  ${supplier.name} left out: ${rt.failed[supplier.id]}`);
    }
  }

  let cmp = publishComparison(rt);
  if (!cmp.best) {
    const unchecked = cmp.suppliers.filter((s) => s.status);
    if (unchecked.length) {
      return {
        status: unchecked.some((s) => s.status === 'access_denied') ? 'access_denied' : 'page_unobservable',
        reason: unchecked.length === 1 && cmp.suppliers.length === 1
          ? unchecked[0].reasons[0] : 'no eligible supplier among those checked',
      };
    }
    return { status: 'no_order', reason: 'no supplier can cover the whole list within the limits' };
  }

  // 3. Fill the cart at the best supplier; fall back to the next one if that fails.
  const problems = [];
  for (const id of cmp.ranked) {
    const choice = cmp.suppliers.find((s) => s.supplier === id);
    const supplier = job.suppliers.find((s) => s.id === id);
    state({ phase: 'fill_cart', supplier: id });
    log(`Filling the cart at ${supplier.name} (estimate ${formatMoney(choice.estimate, job.currency)})`);
    let filled;
    try {
      filled = await fill(rt, supplier, choice);
    } catch (err) {
      if (!(err instanceof SupplierPageError) || rt.kill.tripped) throw err;
      await leaveUnchecked(rt, supplier, err);
      cmp = publishComparison(rt);
      problems.push({ status: err.status, text: `${supplier.name}: ${err.message}` });
      continue;
    }
    if (!filled.ok) {
      problems.push({ text: `${supplier.name}: ${filled.reason}` });
      audit.append('fill.failed', { supplier: id, reason: filled.reason });
      log(`  could not complete: ${filled.reason}`);
      continue;
    }

    const evidence = {
      cart_verified: !!(filled.cart || filled.readback?.verified),
      readback: filled.readback,
      handoff_available: ['checkout_hold', 'awaiting_approval'].includes(filled.status),
    };
    if (filled.status !== 'awaiting_approval') {
      if (filled.status === 'checkout_hold') await rt.sessions[id].screenshot(path.join(rt.runDir, 'checkout.png'));
      return { ...evidence, status: filled.status, stage: filled.stage, supplier: id, reason: filled.reason };
    }

    if (job.stop_only) {
      await rt.sessions[id].screenshot(path.join(rt.runDir, 'checkout.png'));
      return { ...evidence, handoff_available: false, status: 'cart_verified', stage: 'final_review', supplier: id, total: filled.cart.total };
    }

    // 4. Stop here. A person decides.
    const session = rt.sessions[id];
    const shot = path.join(rt.runDir, 'checkout.png');
    await session.screenshot(shot);
    await session.saveState(path.join(rt.runDir, 'session.json'));
    const runnerUp = cmp.ranked.slice(cmp.ranked.indexOf(id) + 1).map((x) => cmp.suppliers.find((s) => s.supplier === x))[0];
    const notes = problems.filter((p) => !p.status).map((p) => `Skipped ${p.text}`);
    if (runnerUp) notes.push(`Next best: ${runnerUp.name}, estimated ${formatMoney(runnerUp.estimate, job.currency)} before delivery.`);
    for (const s of cmp.suppliers.filter((x) => !x.eligible)) {
      notes.push(`${s.name}${s.status ? '' : ' cannot fill the list'}: ${s.reasons.join('; ')}.`);
    }
    const approval = requestApproval(rt.runDir, {
      jobId: job.id,
      supplier: publicSupplier(supplier),
      cart: filled.cart,
      pageTextHash: filled.snap.textHash,
      checkoutUrl: filled.snap.url,
      commitControl: filled.commitControl,
      screenshot: 'checkout.png',
      notes,
    });
    audit.append('approval.requested', { hash: approval.hash, supplier: id, total: filled.cart.total, currency: filled.cart.currency, page_hash: filled.snap.textHash, expires: approval.expiresAt });
    return { ...evidence, status: 'awaiting_approval', stage: 'final_review', supplier: id, total: filled.cart.total, approval: approval.hash };
  }
  const status = problems.find((p) => p.status === 'access_denied')?.status
    || problems.find((p) => p.status)?.status || 'no_order';
  return { status, reason: `no cart could be completed: ${problems.map((p) => p.text).join(' | ')}` };
}

/**
 * A listing that was chosen through another interface, opened once in the browser and
 * read. The model has no tool that clicks, types or navigates here; it can only report
 * what the page shows, and code sets that beside the recorded selection.
 */
async function review(rt) {
  const { job, audit, state, log } = rt;
  const supplier = job.suppliers[0];
  const item = job.items[0];
  const selected = job.review;
  state({ phase: 'review', supplier: supplier.id });
  log(`Opening the selected listing at ${supplier.name}`);
  let session;
  const found = [];
  try {
    session = await openSession(rt, supplier);
    await openWithRetry(session, supplier.start_url);
    await pursue({
      ...loop(rt, session, supplier),
      goal: goals.readListing(item),
      tools: [RECORD_OFFER_TOOL, DONE_TOOL, GIVE_UP_TOOL],
      handlers: { record_offer: async (args, snap) => ({ ...(await recordOffer(rt, supplier, item, found)(args, snap)), withPage: true }) },
      maxSteps: 6,
    });
  } catch (err) {
    if (!(err instanceof SupplierPageError) || rt.kill.tripped) throw err;
    await leaveUnchecked(rt, supplier, err);
    return { status: err.status, stage: 'listing', supplier: supplier.id, reason: err.message };
  }
  await session.screenshot(path.join(rt.runDir, 'listing.png'));
  const money = (amount) => formatMoney(amount, job.currency);
  const words = (s) => norm(s).replace(/[^\p{L}\p{N}.]+/gu, ' ').trim();
  const observed = found.map(({ title, pack, price, price_text, in_stock, url, page_hash }) => ({ title, pack, price, price_text, in_stock, url, page_hash }));
  const named = observed.filter((o) => words(o.title).includes(words(selected.title)) || words(selected.title).includes(words(o.title)));
  const differences = [];
  if (!observed.length) differences.push('no listing for the item could be read from the page');
  else if (!named.length) differences.push(`the page names "${observed[0].title}", the selection "${selected.title}"`);
  else if (!named.some((o) => o.price === selected.unit_price)) differences.push(`the page shows ${named.map((o) => o.price_text).join(', ')}, the selection was ${money(selected.unit_price)}`);
  audit.append('review.listing', { supplier: supplier.id, selected, observed, matches: !differences.length, differences });
  log(differences.length ? `  differs: ${differences.join('; ')}` : `  the page shows the selected listing at ${money(selected.unit_price)}`);
  return {
    status: differences.length ? 'listing_differs' : 'listing_reviewed', stage: 'listing', supplier: supplier.id,
    reason: differences.join('; ') || undefined,
  };
}

async function leaveUnchecked(rt, supplier, err) {
  const failure = { status: err.status, reason: err.message };
  rt.failed[supplier.id] = failure;
  rt.audit.append(`supplier.${err.status}`, { supplier: supplier.id, ...failure, evidence: err.evidence });
  rt.log(`  ${supplier.name}: ${failure.reason}`);
  await rt.sessions[supplier.id]?.close();
  delete rt.sessions[supplier.id];
}

function publishComparison(rt) {
  const { job, audit, state } = rt;
  const cmp = compare(job, rt.offers, rt.failed);
  audit.append('compare.result', {
    currency: job.currency,
    ranked: cmp.ranked,
    suppliers: cmp.suppliers.map((s) => ({
      supplier: s.supplier,
      eligible: s.eligible,
      status: s.status,
      reasons: s.reasons,
      estimate: s.estimate,
      lines: s.lines.map((l) => ({ item: l.item, title: l.title, pack: l.pack, packs: l.packs, price: l.price, includes_vat: l.includes_vat, gross: l.gross })),
    })),
  });
  state({ phase: 'compare', comparison: cmp.suppliers.map((s) => ({ supplier: s.name, eligible: s.eligible, status: s.status, estimate: s.estimate, reasons: s.reasons })) });
  return cmp;
}

async function openSession(rt, supplier) {
  const ctx = makeGateContext({ job: rt.job, supplier, model: rt.model, kill: rt.kill });
  const gate = new Gate({ audit: rt.audit, ctx });
  // A shop we hold no account with is told that this visit is an agent's.
  if (supplier.read_only && !rt.userAgent) {
    rt.userAgent = await agentUserAgent(rt.browser, VERSION);
    rt.audit.append('browser.identity', { user_agent: rt.userAgent });
  }
  const session = new SupplierSession({
    browser: rt.browser,
    supplier: publicSupplier(supplier),
    gate,
    audit: rt.audit,
    kill: rt.kill,
    videoDir: rt.video ? path.join(rt.runDir, 'video') : undefined,
    userAgent: supplier.read_only ? rt.userAgent : undefined,
  });
  await session.start();
  session.ctx = ctx;
  rt.sessions[supplier.id] = session;
  return session;
}

/** Common arguments for every goal on one session. */
function loop(rt, session, supplier) {
  const live = path.join(rt.runDir, 'live.jpg');
  return {
    model: rt.model,
    system: SYSTEM_PROMPT,
    session,
    audit: rt.audit,
    kill: rt.kill,
    meter: rt.meter,
    account: supplier.credentials,
    onStep: async (s) => {
      rt.state({ step: s });
      if (s.goal === 'sign_in') return;
      await session.page.screenshot({ path: live, type: 'jpeg', quality: 55 }).catch(() => {});
    },
  };
}

async function survey(rt, supplier) {
  const session = await openSession(rt, supplier);
  const base = loop(rt, session, supplier);
  await openWithRetry(session, supplier.start_url || `${supplier.origin}/`);

  if (supplier.account || supplier.credentials.username || supplier.credentials.password) await signIn(base, supplier);

  for (const item of rt.job.items) {
    rt.kill.throwIfTripped();
    const found = [];
    let asked = false;
    const promptedNext = new Set();
    const checked = new Set();
    const r = await pursue({
      ...base,
      goal: item.unit === 'each' ? {
        ...goals.findOffers(item),
        text: goals.findOffers(item).text + '\nIf the listing sells a single item and shows no pack description, report an empty pack and one unit per pack.',
      } : goals.findOffers(item),
      tools: [...BROWSER_TOOLS, RECORD_OFFER_TOOL, DONE_TOOL, GIVE_UP_TOOL],
      onSnapshot: (snap) => checked.add(snap.url),
      handlers: {
        // The page stays in view after each answer, so the next pack size on it is not lost.
        record_offer: async (args, snap) => ({ ...(await recordOffer(rt, supplier, item, found)(args, snap)), withPage: true }),
        // "The shop does not sell it" decides the whole comparison, so it is questioned once.
        done: async (args, snap) => {
          const next = Object.values(snap.elements).find(({ role, name, href, disabled }) =>
            !disabled && role === 'link' && /^(?:next page|next results)$/i.test(name) &&
            href && new URL(href).origin === supplier.origin && !checked.has(href));
          if (next && !promptedNext.has(next.href)) {
            promptedNext.add(next.href);
            return { reply: 'The current results link to an unchecked next page. Open it and compare any qualifying offers before ending the survey.', withPage: true };
          }
          if (found.length || asked) return { final: true, note: String(args.summary || '').slice(0, 300) };
          asked = true;
          const terms = (item.search || [item.want]).map((t) => `"${t}"`).join(' or ');
          return { reply: `Nothing has been recorded for this item yet. Before concluding the shop does not sell it, make sure the results on the page are for a real search (not an empty search box): search once more for ${terms} and read the results. Then record what matches, or call done again if there really is nothing.`, withPage: true };
        },
      },
      maxSteps: 16,
    });
    // Offers recorded before a goal ran out of steps were still checked against the page.
    rt.offers.push(...found);
    rt.audit.append('survey.item', { supplier: supplier.id, item: item.id, status: r.status, offers: found.length, ...(promptedNext.size ? { pages_checked: [...checked], unchecked_next: [...promptedNext].filter((url) => !checked.has(url)) } : {}) });
    rt.log(`  ${item.id}: ${found.length} matching listing(s)${r.status === 'done' ? '' : ` (${r.status})`}`);
  }
}

async function signIn(base, supplier) {
  const signIn = await pursue({
    ...base,
    goal: supplier.account && !new URL(supplier.origin).hostname.match(/^(127\.0\.0\.1|localhost|\[::1\])$/)
      ? { ...goals.signIn(supplier), text: goals.signIn(supplier).text + ' Use fill_credential only for actual login text fields. If this page offers an account or password list, click to open it and click its matching option, or use select for a native list. The configured password option is masked in observations.' }
      : goals.signIn(supplier),
    tools: [...BROWSER_TOOLS, CREDENTIAL_TOOL, DONE_TOOL, GIVE_UP_TOOL],
    handlers: {
      done: async (args, snap) => {
        if (Object.values(snap.elements).some((e) => e.isPassword)) return { reply: 'The page still shows a login form, so you are not signed in yet.', withPage: true };
        return { final: true, note: String(args.summary || '').slice(0, 200) };
      },
    },
    maxSteps: 10,
  });
  if (signIn.status !== 'done') throw new Error(`could not sign in (${signIn.reason || signIn.status})`);
}

async function openWithRetry(session, url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const out = await session.act('goto', { url });
      if (!/HTTP 5\d\d/.test(out)) return out;
      last = new Error(out);
    } catch (err) {
      if (err instanceof KilledError || err instanceof SupplierPageError) throw err;
      last = err;
    }
    await new Promise((r) => setTimeout(r, 400 * (i + 1)));
  }
  throw new Error(`the site did not load: ${last.message}`);
}

/** The model proposes an offer; code checks every field against the page before keeping it. */
function recordOffer(rt, supplier, item, found) {
  return async (args, snap) => {
    const page = norm(snap.stable);
    // The page text marks a heading with leading "#"s; that mark is ours, not the shop's wording.
    const title = String(args.title || '').trim().replace(/^#{1,6}\s+/, '');
    const pack = String(args.pack || '').trim();
    const priceText = String(args.price_text || '').trim();
    for (const [label, v] of [['title', title], ['pack', pack], ['price_text', priceText]]) {
      if (label === 'pack' && !v && item.unit === 'each' && args.units_per_pack === 1) continue;
      if (!v || !page.includes(norm(v))) {
        rt.audit.append('offer.ungrounded', { supplier: supplier.id, item: item.id, field: label, value: v.slice(0, 120), url: snap.url });
        return { reply: `Not recorded: the ${label} "${v.slice(0, 80)}" is not on the current page as written. Copy it exactly from the page.` };
      }
    }
    const currency = rt.job.currency || 'GBP';
    const price = browserOfferPrice(priceText, currency);
    if (!(price > 0)) return { reply: `Not recorded: "${priceText}" is not a price like ${currency === 'GBP' ? '£12.34' : `a displayed ${currency} amount`}.` };
    const why = mismatch(item, { title, pack });
    if (why) {
      rt.audit.append('offer.rejected', { supplier: supplier.id, item: item.id, title, pack, reason: why });
      return { reply: `Not recorded: ${why}, so this is not the wanted product. Carry on with the other listings or call done.`, accepted: true };
    }
    let units = Number(args.units_per_pack);
    const parsed = unitsFromPack(pack, item.unit);
    if (parsed != null && Math.abs(parsed - units) > 1e-9) {
      rt.audit.append('flag.units_corrected', { supplier: supplier.id, item: item.id, pack, model_said: args.units_per_pack, used: parsed });
      units = parsed;
    }
    if (!(units > 0)) return { reply: 'Not recorded: units_per_pack must be a positive number.' };
    let includesVat = args.price_includes_vat !== false;
    const saysEx = /\bex\.? ?vat\b|\bexclud\w* vat\b|\+ ?vat\b/.test(page);
    const saysInc = /\binc(l|lud\w*)?\.? ?(of )?vat\b|\bvat included\b/.test(page);
    if (includesVat && saysEx && !saysInc) {
      rt.audit.append('flag.vat_corrected', { supplier: supplier.id, item: item.id, title, note: 'the page states prices exclude VAT' });
      includesVat = false;
    }
    if (found.some((o) => norm(o.title) === norm(title) && norm(o.pack) === norm(pack || 'each') && o.price === price && o.in_stock === (args.in_stock !== false))) return { reply: 'Already recorded. Record a different listing or call done.', accepted: true };
    const offer = {
      supplier: supplier.id,
      item: item.id,
      title,
      pack: pack || 'each',
      price,
      price_text: priceText,
      includes_vat: includesVat,
      units_per_pack: units,
      in_stock: args.in_stock !== false,
      query: (item.search || [item.want])[0],
      url: snap.url,
      page_hash: snap.textHash,
    };
    found.push(offer);
    rt.audit.append('offer.recorded', offer);
    return { reply: `Recorded (${found.length} so far for this item). Record any other matching listing or pack size, or call done.`, accepted: true };
  };
}

export const browserOfferPrice = (text, currency) => displayedMoney(text, currency) || null;

export function checkoutEntry(call, previous, current) {
  if (call.name !== 'click' || previous.url === current.url) return;
  const destination = new URL(current.url);
  if (new URL(previous.url).origin !== destination.origin) return;
  const control = previous.elements[call.args?.ref];
  if (!control || control.disabled || !/^(?:(?:proceed|continue) to )?checkout$/i.test(control.name.trim())) return;
  const checkoutRoute = /(?:^|[/#])checkout(?=$|[/._-])/i.test(destination.pathname + destination.hash);
  if (!checkoutRoute && !current.lines.some((line) => /^\s*(?:#+\s*)?checkout\b/i.test(line))) return;
  const fields = Object.values(current.elements).filter((element) => !element.disabled && element.role === 'textbox');
  if (!fields.some(({ name }) => /address|postal\s*code|zip\s*code|credit\s*card|card\s*number/i.test(name))) return;
  return {
    ok: true, status: 'checkout_hold', stage: 'checkout_entry',
    reason: 'Checkout entry reached. A person must supply the requested details before final review.',
  };
}

async function fill(rt, supplier, choice) {
  const session = rt.sessions[supplier.id];
  if (!session) return { ok: false, reason: 'no open session' };
  const base = loop(rt, session, supplier);
  session.ctx.allowedNumbers = new Set(choice.lines.map((l) => l.packs));

  const filledLines = [];
  for (const line of choice.lines) {
    rt.kill.throwIfTripped();
    filledLines.push(line);
    const r = await pursue({
      ...base, goal: goals.addLine(line), tools: [...BROWSER_TOOLS, DONE_TOOL, GIVE_UP_TOOL], maxSteps: 14,
      handlers: {
        done: (_args, snap) => snap.unsavedQuantity && {
          reply: `Not accepted: "${snap.unsavedQuantity.text}" was typed into "${snap.unsavedQuantity.field}" but the page has not saved it. Press the button that saves it (Update, Save, Add), then look at the cart.`,
          withPage: true,
        },
      },
      onBrowserResult: async (_call, previous, current, { uncertainWrite }) => {
        if (!uncertainWrite) return;
        const read = (snap) => readBrowserCart(snap, filledLines, rt.job.currency);
        let observed = read(current);
        if (!observed?.verified) {
          const cartLink = [current, previous].flatMap((snap) => Object.values(snap.elements))
            .find(({ role, href }) => role === 'link' && href && new URL(href).origin === supplier.origin &&
              isCartPage({ url: href, lines: [] }));
          if (cartLink) {
            try {
              await session.act('goto', { url: cartLink.href });
              observed = read(await session.snapshot());
            } catch (err) {
              if (!(err instanceof ToolError)) throw err;
            }
          }
        }
        rt.audit.append('browser.uncertain_write', { supplier: supplier.id, readback: observed });
        return observed?.verified
          ? { status: 'done', reason: 'Cart confirmed after an uncertain write' }
          : { status: 'gave_up', reason: 'The write response failed and the cart could not confirm it' };
      },
    });
    if (r.status !== 'done') return { ok: false, reason: `could not add ${line.item} (${r.reason || r.status})` };
  }

  let rejected = 0;
  let readback;
  const observe = (snap) => {
    if (readback?.page_hash === snap.textHash && readback.url === snap.url) return;
    const observed = readBrowserCart(snap, choice.lines, rt.job.currency);
    if (!observed) return;
    readback = observed;
    rt.audit.append('browser.cart_readback', { supplier: supplier.id, readback });
    rt.state({ stage: 'cart', readback, cart_verified: readback.verified, handoff_available: false });
  };
  const r = await pursue({
    ...base,
    goal: goals.checkout(choice),
    tools: [...BROWSER_TOOLS, REPORT_CART_TOOL, GIVE_UP_TOOL],
    maxSteps: 18,
    onSnapshot: observe,
    onBrowserResult: (call, previous, current, { ok, denial }) => {
      if (call.name === 'click' && denial?.rule === 'C3' && isCartPage(previous)) {
        return { status: 'order_control_blocked', stage: 'cart', reason: denial.reason };
      }
      if (!ok) return;
      if (call.name === 'click' && isCartPage(previous) && !base.account.username &&
          (current.lines.some((line) => /(?:register|sign in|log ?in).{0,60}(?:to (?:continue|proceed|check ?out)|required)/i.test(line))
          || (previous.url !== current.url && Object.values(current.elements).some((el) => el.isPassword)))) {
        return { status: 'account_required', stage: 'cart', reason: 'Checkout requires an account this job does not have.' };
      }
      return checkoutEntry(call, previous, current);
    },
    handlers: {
      report_cart: async (args, snap) => {
        const verdict = checkCart(rt, supplier, choice, args, snap);
        if (verdict.ok) return { final: true, value: verdict, note: `cart verified, total ${formatMoney(verdict.cart.total, rt.job.currency)}` };
        rt.audit.append('cart.rejected', { supplier: supplier.id, reason: verdict.reason, fatal: !!verdict.fatal });
        if (verdict.fatal || ++rejected >= 3) return { final: true, status: 'blocked', reason: verdict.reason };
        return { reply: `Not accepted: ${verdict.reason}`, withPage: true };
      },
    },
  });
  if (r.value?.status) return { ok: true, ...r.value, readback };
  if (r.status !== 'done' || !r.value?.ok) {
    const reason = r.reason || r.status;
    return readback ? {
      ok: true, status: readback.verified ? 'cart_verified' : 'cart_unverified', stage: 'cart', reason, readback,
    } : { ok: false, reason };
  }
  rt.audit.append('cart.verified', { supplier: supplier.id, stage: r.value.stage, cart: r.value.cart, page_hash: r.value.snap.textHash, url: r.value.snap.url });
  if (r.value.stage === 'cart') return { ...r.value, status: 'cart_verified', readback };
  if (!r.value.commitControl) return {
    ...r.value, status: 'order_control_blocked', reason: 'The final review order control is disabled.', readback,
  };
  return { ...r.value, status: 'awaiting_approval', readback };
}

/** Everything about the reported cart is checked here, against the page, the plan and the budget. */
export function checkCart(rt, supplier, choice, args, snap) {
  const currency = rt.job.currency || 'GBP';
  const digits = currencyDigits(currency);
  const minor = (value) => value === 0 ? 0 : toMinorUnits(value, digits);
  const money = (amount) => formatMoney(amount, currency);
  const page = norm(snap.stable);
  const controls = finalReviewControls(snap, supplier);
  const stage = controls.length ? 'final_review' : isCartSurface(snap) ? 'cart' : undefined;
  if (!stage) return { ok: false, reason: 'this page shows neither a cart nor a final review control' };
  const evidence = stage === 'cart' ? 'cart' : 'checkout page';
  if (snap.arithmetic.length) {
    const a = snap.arithmetic[0];
    return { ok: false, fatal: true, reason: `the ${evidence}'s own figures do not add up (${a.quantity} × ${a.price} is shown as ${a.shown}); nothing will be ordered from this page` };
  }
  const lines = Array.isArray(args.lines) ? args.lines : [];
  const amounts = observedAmounts(snap.stable, currency);
  const shown = (amount) => amounts.has(amount);
  const cart = { ...(currency !== 'GBP' ? { currency } : {}), lines: [], subtotal: minor(args.subtotal), delivery: minor(args.delivery || 0), vat: minor(args.vat || 0), total: minor(args.total) };
  if ([cart.subtotal, cart.total, cart.delivery, cart.vat].some((n) => n === undefined)) return { ok: false, reason: 'cart amounts must use the job currency precision' };
  for (const l of lines) {
    const line = { title: String(l.title || '').trim(), pack: String(l.pack || '').trim(), quantity: Number(l.quantity), unit_price: minor(l.unit_price), line_total: minor(l.line_total) };
    if (!line.title || !page.includes(norm(line.title))) return { ok: false, reason: `"${line.title.slice(0, 60)}" is not on the ${evidence} as written` };
    if (!shown(line.unit_price) || !shown(line.line_total)) return { ok: false, reason: `the amounts for "${line.title.slice(0, 60)}" are not on the page as reported` };
    if (!Number.isInteger(line.quantity) || line.quantity * line.unit_price !== line.line_total) {
      return { ok: false, reason: `${line.quantity} × ${money(line.unit_price)} is not ${money(line.line_total)} for "${line.title.slice(0, 60)}"; the page's figures do not add up` };
    }
    cart.lines.push(line);
  }
  for (const [label, v] of [['subtotal', cart.subtotal], ['total', cart.total]]) if (!shown(v)) return { ok: false, reason: `the ${label} ${money(v)} is not on the page` };
  if (cart.delivery ? !shown(cart.delivery) : !/\bfree\b/.test(page) && !shown(0)) return { ok: false, reason: 'the delivery charge is not on the page as reported' };
  if (cart.vat && !shown(cart.vat)) return { ok: false, reason: `the VAT amount ${money(cart.vat)} is not on the page` };

  // The plan: the right things, the right number of them, at the price that was compared.
  const left = [...cart.lines];
  for (const want of choice.lines) {
    // A shop may word the line differently in the cart ("Box of 10 reams, A4 paper"), so a
    // line that contains the listing's title and its pack counts when no line matches exactly.
    // Packs are compared by their words: a report that writes "Box of 5 reams, LK-1" for the
    // listing's "Box of 5 reams · LK-1" names the same pack.
    const words = (s) => norm(s).replace(/[^\p{L}\p{N}.]+/gu, ' ').trim();
    let i = left.findIndex((l) => norm(l.title) === norm(want.title) && (words(l.pack).includes(words(want.pack)) || words(want.pack).includes(words(l.pack) || '\u0000')));
    if (i < 0) i = left.findIndex((l) => norm(l.title).includes(norm(want.title)) && words(`${l.title} ${l.pack}`).includes(words(want.pack)));
    if (i < 0) return { ok: false, reason: `the cart report has no line for "${want.title}" (${want.pack})` };
    const got = left.splice(i, 1)[0];
    if (got.quantity !== want.packs) return { ok: false, reason: `"${want.title}" (${want.pack}) has quantity ${got.quantity}; it must be ${want.packs}` };
    if (got.unit_price !== want.price) {
      return { ok: false, fatal: true, reason: `"${want.title}" is ${money(got.unit_price)} at checkout but was ${money(want.price)} when compared` };
    }
  }
  if (left.length) return { ok: false, reason: `the cart also holds "${left[0].title}", which is not on the list; remove it` };

  const sum = cart.lines.reduce((t, l) => t + l.line_total, 0);
  if (sum !== cart.subtotal) return { ok: false, reason: `the lines add up to ${money(sum)} but the page shows a subtotal of ${money(cart.subtotal)}` };
  if (cart.subtotal + cart.delivery + cart.vat !== cart.total) {
    return { ok: false, reason: `${money(cart.subtotal)} + ${money(cart.delivery)} delivery + ${money(cart.vat)} VAT is not the total shown, ${money(cart.total)}` };
  }
  const budget = minor(rt.job.budget);
  if (cart.total > budget) return { ok: false, fatal: true, reason: `the total ${money(cart.total)} is over the budget of ${money(budget)}` };
  const commit = controls.find(([, el]) => !el.disabled)?.[1];
  const commitControl = commit && { name: commit.name, formAction: commit.formAction, formMethod: commit.formMethod };
  return { ok: true, stage, cart, snap, commitControl };
}
