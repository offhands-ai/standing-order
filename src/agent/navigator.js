// A bounded tool loop for one small goal. Each goal starts with a fresh context:
// nothing a page said during an earlier goal is carried forward as text. Only the
// typed values that code has checked (offers, a cart report) cross goal boundaries.

import { canonical, sha256 } from '../audit/log.js';
import { KilledError } from '../kill.js';
import { ToolError, DeniedError, SupplierPageError } from '../browser/session.js';

const BROWSER = new Set(['goto', 'click', 'type', 'select', 'fill_credential']);

/** Page text is wrapped in <page> tags; a page must not be able to close them itself. */
const wrapPage = (text) => `<page>\n${text.replace(/<\s*\/?\s*page\s*>/gi, '[page tag]')}\n</page>`;

/**
 * @param {object} o
 * @param {object} o.goal      { kind, text, ... } (extra fields are hints for the offline driver)
 * @param {object[]} o.tools   tool definitions offered for this goal
 * @param {object} o.handlers  name -> async (args, snap) => { final, value } | { reply }
 * @returns {Promise<{status: 'done'|'gave_up'|'step_limit'|'stuck', value?: any, reason?: string, steps: number}>}
 */
export async function pursue({ model, system, session, audit, kill, meter, goal, tools, handlers = {}, account, maxSteps = 14, onStep = () => {}, omitToolArgs = false, onUnknownTool, onBrowserResult, onSnapshot }) {
  const supplier = session.supplier.id;
  audit.append('goal.start', { supplier, kind: goal.kind, goal: goal.text });
  let snap = await session.snapshot();
  onSnapshot?.(snap);
  const first = { role: 'user', content: `GOAL: ${goal.text}`, page: snap.text };
  const messages = [first];
  const seen = new Map();
  let nudged = false;
  let id = 0;
  let unchangedSurveyNavigations = 0;

  const end = (status, extra = {}) => {
    audit.append('goal.end', { supplier, kind: goal.kind, status, ...extra, value: undefined, summary: extra.reason || extra.summary });
    return { status, ...extra };
  };

  for (let step = 1; step <= maxSteps; step++) {
    kill.throwIfTripped();
    session.assertAccess();
    if (!snap.lines.some((line) => line.trim()) && !Object.keys(snap.elements).length) {
      const origin = new URL(snap.url).origin;
      const reason = `not checked because the page has no visible text or controls (${origin})`;
      end('page_unobservable', { reason, steps: step - 1 });
      throw new SupplierPageError('page_unobservable', reason, { origin });
    }
    // Only the newest page is sent in full; older ones are dropped to keep the context small.
    const outgoing = messages.map((m, i) => {
      if (!m.page) return strip(m);
      const latest = i === messages.length - 1 || (i === 0 && messages.length === 1);
      return { ...strip(m), content: `${m.content}\n\n${latest ? wrapPage(m.page) : '(an earlier page was here)'}` };
    });
    const promptHash = sha256(canonical({ system, outgoing, tools: tools.map((t) => t.name) }));
    onStep({ supplier, goal: goal.kind, step, maxSteps });
    let res;
    try {
      res = await model.step({ system, messages: outgoing, tools, signal: kill.signal, hint: goal, promptHash });
    } catch (err) {
      if (kill.tripped) {
        audit.append('kill.cancelled_pending', { tool: 'model request' });
        throw new KilledError(kill.tripped.by);
      }
      throw err;
    }
    meter.add(res.usage);
    const call = res.toolCall;
    audit.append('model.step', {
      supplier,
      goal: goal.kind,
      step,
      prompt_hash: promptHash,
      tool: call?.name || null,
      args: omitToolArgs ? undefined : call?.args || null,
      said: !omitToolArgs && res.text ? res.text.slice(0, 300) : undefined,
      usage: res.usage,
      cost_usd: meter.summary().usd,
    });

    if (!call) {
      messages.push({ role: 'assistant', text: res.text || '(no tool call)' });
      messages.push({ role: 'user', content: 'Call exactly one tool.' });
      continue;
    }
    // Our own ids, not the provider's random ones, so a replay sees the same transcript.
    call.id = `call_${++id}`;
    messages.push({ role: 'assistant', toolCall: call, text: res.text });
    const reply = (content, page) => messages.push({ role: 'tool', id: call.id, content, page });

    if (!tools.some((t) => t.name === call.name)) {
      onUnknownTool?.(call.name);
      audit.append('tool.unknown', { supplier, tool: call.name });
      // The page stays in view, so the goal can go on with the tools there are.
      reply(`There is no tool called ${call.name}.`, snap.text);
      continue;
    }

    const key = sha256(call.name + canonical(call.args) + snap.textHash);
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    if (n >= 3) {
      if (nudged) return end('stuck', { reason: `repeated ${call.name} with no effect`, steps: step });
      nudged = true;
      reply('You have done exactly this three times and the page has not changed. Try something else or call give_up.', snap.text);
      continue;
    }

    if (BROWSER.has(call.name)) {
      let result;
      const failedWrites = session.failedWrites;
      let ok = true;
      let denial;
      try {
        result = await session.act(call.name, call.args, { account, addQuantity: goal.kind === 'add_line' ? goal.line?.packs : undefined });
      } catch (err) {
        if (err instanceof KilledError) throw err;
        if (!(err instanceof ToolError)) throw err;
        ok = false;
        if (err instanceof DeniedError) denial = err.decision;
        result = err instanceof DeniedError ? err.message : `That did not work: ${err.message}`;
      }
      const previous = snap;
      snap = await session.snapshot();
      audit.append('tool.result', { supplier, tool: call.name, ok, result, url: snap.url, page_hash: snap.textHash });
      onSnapshot?.(snap, call, ok);
      const stop = await onBrowserResult?.(call, previous, snap, { ok, denial, uncertainWrite: session.failedWrites > failedWrites });
      if (stop) return end(stop.status, { value: stop, reason: stop.reason, steps: step });
      if (goal.kind === 'find_offers' && snap.textHash !== previous.textHash) unchangedSurveyNavigations = 0;
      if (goal.kind === 'find_offers' && ok && snap.textHash === previous.textHash
          && (call.name === 'goto' || (call.name === 'type' && call.args.submit)
            || (call.name === 'click' && (previous.url !== snap.url || previous.elements[call.args.ref]?.role === 'link')))) {
        if (++unchangedSurveyNavigations >= 4) {
          return end('stuck', { reason: 'the survey kept navigating without changing the visible results', steps: step });
        }
      }
      reply(result, snap.text);
      continue;
    }

    if (call.name === 'give_up') {
      return end('gave_up', { reason: omitToolArgs ? 'model ended the guest goal' : String(call.args.reason || '').slice(0, 300), steps: step });
    }
    const handler = handlers[call.name];
    const out = handler ? await handler(call.args, snap) : undefined;
    if (!out) {
      if (call.name === 'done') return end('done', { summary: omitToolArgs ? undefined : String(call.args.summary || '').slice(0, 300), steps: step });
      reply(`Tool ${call.name} is not available for this goal.`);
      continue;
    }
    const refused = out.final && out.status && out.status !== 'done';
    audit.append('tool.result', { supplier, tool: call.name, ok: refused ? false : !out.reply || !!out.accepted, result: out.reply || out.note || (refused ? `Not accepted: ${out.reason || out.status}` : 'accepted') });
    if (out.final) return end(out.status || 'done', { value: out.value, reason: out.reason, summary: out.note, steps: step });
    reply(out.reply, out.withPage ? snap.text : undefined);
  }
  return end('step_limit', { reason: `no result after ${maxSteps} steps`, steps: maxSteps });
}

function strip(m) {
  const { page, ...rest } = m;
  return rest;
}
