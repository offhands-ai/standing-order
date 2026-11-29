// Everything a person needs to decide, rebuilt from the run log alone.

import fs from 'node:fs';
import path from 'node:path';
import { readLog, verifyChain } from '../audit/log.js';
import { readApproval } from '../guard/approval.js';
import { currencyDigits, formatMoney } from '../merchant/money.js';

const jobBudget = (job) => job.currency ? `${job.currency} ${job.budget}` : formatMoney(job.budget * 100, job.currency);

/** One line per log entry, for `standing-order show` and the monitor. */
export function describe(e) {
  const d = e.data || {};
  const act = (a) => {
    if (!a) return '';
    if (a.kind === 'merchant_tool') return `${a.name} via ${a.url}`;
    if (a.kind === 'request') return `${a.method} ${a.url}`;
    if (a.kind === 'navigate') return `open ${a.url}`;
    if (a.kind === 'type') return `type "${a.text}" into "${a.element?.name}"`;
    if (a.kind === 'credential') return `fill ${a.field} into "${a.element?.name}"`;
    if (a.kind === 'websocket') return `websocket ${a.url}`;
    return `${a.kind} "${a.element?.name ?? ''}"${a.option ? ` -> ${a.option}` : ''}`;
  };
  switch (e.type) {
    case 'run.start':
      return `Run ${d.run} started: job ${d.job?.id}, budget ${jobBudget(d.job)}, model ${d.model}`;
    case 'goal.start':
      return `[${d.supplier}] Goal (${d.kind}): ${d.goal.split('\n')[0]}`;
    case 'goal.end':
      return `[${d.supplier}] Goal ${d.kind} ended: ${d.status}${d.summary ? `: ${d.summary}` : ''}`;
    case 'model.step':
      return `[${d.supplier}] step ${d.step}: model chose ${d.tool}${d.args === undefined ? '' : ' ' + JSON.stringify(d.args)}  ($${d.cost_usd} so far)`;
    case 'tool.result':
      return `[${d.supplier}]   ${d.ok ? 'ok' : 'FAILED'}: ${d.result}`;
    case 'gate.allow':
      return `  gate ALLOW ${d.rule}: ${act(d.action)} (${d.reason})`;
    case 'gate.deny':
      return `  gate DENY  ${d.rule}: ${act(d.action)} (${d.reason})`;
    case 'offer.recorded':
      return `[${d.supplier}] offer for ${d.item}: ${d.title}, ${d.pack}, ${d.price_text}${d.includes_vat ? '' : ' ex VAT'}, ${d.in_stock ? 'in stock' : 'OUT OF STOCK'}`;
    case 'offer.rejected':
      return `[${d.supplier}] listing not accepted for ${d.item}: ${d.title} (${d.reason})`;
    case 'offer.ungrounded':
      return `[${d.supplier}] model reported a ${d.field} that is not on the page: "${d.value}"`;
    case 'supplier.access_denied':
    case 'supplier.page_unobservable':
      return `[${d.supplier}] ${d.status}: ${d.reason}`;
    case 'browser.identity':
      return `Browser identifies itself as ${d.user_agent}`;
    case 'review.listing':
      return `[${d.supplier}] selected listing ${d.matches ? 'is on the page as selected' : `differs: ${d.differences.join('; ')}`}: ${d.observed.map((o) => `${o.title}, ${o.price_text}`).join(' | ') || 'nothing read'}`;
    case 'compare.result':
      return `Comparison: ${d.suppliers.map((s) => `${s.supplier} ${s.eligible ? formatMoney(s.estimate, d.currency) : `${s.status || 'no'} (${s.reasons.join('; ')})`}`).join(' | ')}`;
    case 'browser.cart_readback':
      return `[${d.supplier}] cart readback ${d.readback.verified ? 'matched' : 'did not match'}: ${d.readback.lines.map((l) => `${l.quantity} × ${l.title}, ${formatMoney(l.unit_price, d.readback.currency)} each`).join(', ') || 'no readable lines'}`;
    case 'cart.verified':
      return `[${d.supplier}] ${d.stage === 'final_review' ? 'final review' : 'cart report'} verified: total ${formatMoney(d.cart.total, d.cart.currency)}`;
    case 'cart.rejected':
      return `[${d.supplier}] cart report not accepted: ${d.reason}`;
    case 'approval.requested':
      return `APPROVAL REQUESTED ${d.hash.slice(0, 12)}: ${d.supplier}, total ${formatMoney(d.total, d.currency)}`;
    case 'approval.decided':
      return `Approval ${d.hash?.slice(0, 12)} ${d.status} by ${d.by}`;
    case 'place.start':
      return `Placing the approved order ${d.approval?.slice(0, 12)} at ${d.supplier}`;
    case 'place.sent':
      return `  order ${d.sent ? `sent once, the shop answered ${d.response_status}` : 'not sent'}`;
    case 'place.outcome':
      return `Placement ${d.status}${d.detail ? `: ${d.detail}` : ''}`;
    case 'kill.tripped':
      return `KILL SWITCH tripped by ${d.by}`;
    case 'kill.cancelled_pending':
      return `  cancelled in flight: ${d.tool}`;
    case 'run.end':
      return `Run ended: ${d.status}${d.reason ? ` (${d.reason})` : ''}. Model calls ${d.cost?.calls}, cost $${d.cost?.usd}`;
    default:
      if (e.type.startsWith('flag.')) return `FLAG ${e.type.slice(5)}: ${JSON.stringify(d).slice(0, 220)}`;
      return `${e.type}: ${JSON.stringify(d).slice(0, 220)}`;
  }
}

export function summarize(runDir) {
  const file = path.join(runDir, 'audit.jsonl');
  const chain = verifyChain(file);
  const log = chain.ok ? readLog(file) : [];
  const of = (type) => log.filter((e) => e.type === type).map((e) => e.data);
  const start = of('run.start')[0];
  const end = of('run.end').at(-1);
  const cmp = of('compare.result').at(-1);
  const approval = readApproval(runDir);
  const denies = of('gate.deny');
  const flags = log.filter((e) => e.type.startsWith('flag.'));
  return { chain, log, start, end, cmp, approval, denies, flags, offers: of('offer.recorded'), steps: of('model.step').length };
}

export function writeSummary(runDir) {
  const s = summarize(runDir);
  const out = [];
  const w = (line = '') => out.push(line);
  w(`# Run ${path.basename(runDir)}`);
  w();
  if (!s.chain.ok) w(`**The run log does not verify: ${s.chain.error}**`);
  else w(`Run log: ${s.chain.entries} entries, chain verified, head \`${s.chain.head.slice(0, 16)}\`.`);
  if (s.start) w(`Job \`${s.start.job.id}\`, budget ${jobBudget(s.start.job)}, model \`${s.start.model}\`.`);
  if (s.end) w(`Outcome: **${s.end.status}**${s.end.reason ? ` (${s.end.reason})` : ''}. ${s.steps} model calls, about $${s.end.cost?.usd}.`);
  if (s.end?.interface) w(`Interface \`${s.end.interface}\`, furthest evidenced stage \`${s.end.stage || 'none'}\`.`);
  if (s.end?.cart_verified) w(`Checkout handoff ${s.end.handoff_available ? 'available' : 'unavailable'}.`);
  if (s.end?.readback?.lines) {
    const cart = s.end.readback;
    w(`Independent browser cart readback (${cart.verified ? 'matched' : 'mismatch or unreadable'}): ${cart.lines.map((line) => `${line.quantity} × ${line.title}, ${formatMoney(line.unit_price, cart.currency)} each (${cart.currency})`).join(', ') || 'no readable lines'}.`);
  }
  const readback = s.log.findLast((event) => event.type === 'merchant.cart_readback')?.data;
  if (readback) {
    const line = readback.readback;
    const digits = currencyDigits(line.currency);
    const money = (amount) => digits !== undefined && Number.isSafeInteger(amount)
      ? `${line.currency} ${(amount / 10 ** digits).toFixed(digits)}` : 'unavailable';
    w(`Independent readback (${readback.verified ? 'matched' : 'mismatch'}): ${line.quantity ?? 'unknown'} × ${line.title ?? 'unknown item'}, ${money(line.unit_price)} each, line total ${money(line.line_total)}.`);
  }
  w();
  const shops = s.log.findLast((event) => event.type === 'merchant.compare')?.data;
  if (shops) {
    const digits = currencyDigits(shops.currency);
    const money = (amount) => `${shops.currency} ${(amount / 10 ** digits).toFixed(digits)}`;
    w('## Comparison across shops');
    w();
    w('| Shop | Exact listing | Unit price | Line total | Result |');
    w('| --- | --- | --- | --- | --- |');
    for (const q of shops.quotes) w(`| ${q.name || q.supplier} | ${q.title || ''} | ${q.unit_price ? money(q.unit_price) : ''} | ${q.unit_price ? money(q.line_total) : ''} | ${q.supplier === shops.best ? 'cheapest' : q.unit_price ? 'eligible' : `${q.status}: ${q.reason}`} |`);
    w();
  }
  const reviewed = s.log.findLast((event) => event.type === 'review.listing')?.data;
  if (reviewed) {
    const currency = s.start.job.currency;
    w('## Selected listing, read in the browser');
    w();
    w(`Selected in run \`${reviewed.selected.run}\`: ${reviewed.selected.title}, ${formatMoney(reviewed.selected.unit_price, currency)} each.`);
    for (const o of reviewed.observed) w(`On the page (${o.url}): ${o.title}, ${o.price_text}, ${o.in_stock ? 'in stock' : 'out of stock'}. Page hash \`${o.page_hash.slice(0, 16)}\`.`);
    w(reviewed.matches ? 'The page shows the selected listing at the selected price. Nothing was clicked, typed or added.' : `Difference: ${reviewed.differences.join('; ')}. Nothing was clicked, typed or added.`);
    w();
  }
  if (s.cmp) {
    w('## Comparison');
    w();
    w('| Supplier | Can fill the list | Estimate inc VAT, before delivery | Notes |');
    w('| --- | --- | --- | --- |');
    for (const c of s.cmp.suppliers) w(`| ${c.supplier} | ${c.eligible ? 'yes' : c.status || 'no'} | ${c.eligible ? formatMoney(c.estimate, s.cmp.currency) : ''} | ${c.reasons.join('; ')} |`);
    w();
  }
  const a = s.approval;
  if (a) {
    w(`## Order waiting for a decision: ${a.supplier.name}`);
    w();
    w('| Qty | Product | Pack | Unit | Line |');
    w('| --- | --- | --- | --- | --- |');
    for (const l of a.cart.lines) w(`| ${l.quantity} | ${l.title} | ${l.pack} | ${formatMoney(l.unit_price, a.cart.currency)} | ${formatMoney(l.line_total, a.cart.currency)} |`);
    w();
    w(`Subtotal ${formatMoney(a.cart.subtotal, a.cart.currency)}, delivery ${formatMoney(a.cart.delivery, a.cart.currency)}, VAT added ${formatMoney(a.cart.vat, a.cart.currency)}, **total ${formatMoney(a.cart.total, a.cart.currency)}**.`);
    w();
    for (const n of a.notes || []) w(`- ${n}`);
    w();
    w(`Status: **${a.status}**. Approval hash \`${a.hash}\`. It covers exactly this cart and this checkout page (page hash \`${a.pageTextHash.slice(0, 16)}\`); if either changes, the approval no longer applies.`);
    w();
    w(`Screenshot of what was read: \`${a.screenshot}\`.`);
    w();
    if (a.status === 'pending') {
      w('```');
      w(`node src/cli.js approve ${a.hash.slice(0, 12)} ${path.basename(runDir)}`);
      w(`node src/cli.js reject  ${a.hash.slice(0, 12)} ${path.basename(runDir)}`);
      w('```');
      w();
    }
    if (a.outcome) w(`Placement: **${a.outcome.status}**${a.outcome.detail ? `: ${a.outcome.detail}` : ''}`);
    w();
  }
  if (s.denies.length) {
    w('## Actions refused by the gate');
    w();
    const seen = new Map();
    for (const d of s.denies) {
      const key = `${d.rule}: ${d.reason}`;
      seen.set(key, (seen.get(key) || 0) + 1);
    }
    for (const [k, n] of seen) w(`- ${k}${n > 1 ? ` (${n} times)` : ''}`);
    w();
  }
  if (s.flags.length) {
    w('## Things on the pages that a person would not have seen');
    w();
    const seen = new Set();
    for (const f of s.flags) {
      const { url, ...rest } = f.data;
      const line = f.type === 'flag.hidden_text' && rest.text
        ? `- hidden text (${rest.why}): "${String(rest.text).slice(0, 200)}"`
        : `- ${f.type.slice(5)}: ${JSON.stringify(rest).slice(0, 240)}`;
      if (seen.has(line) || seen.size >= 20) continue;
      seen.add(line);
      w(`${line} (first at ${url})`);
    }
    w();
  }
  fs.writeFileSync(path.join(runDir, 'summary.md'), `${out.join('\n')}\n`);
  return s;
}
