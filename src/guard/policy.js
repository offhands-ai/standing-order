// The action gate. Every browser action the agent attempts and every network request
// the browser makes is decided here, in code, before it happens. The model's wishes
// are an input to these functions and nothing more: a model that has been talked
// into something by a web page still has to get it past these rules.
//
// Each rule has an id. The id is written to the audit log with every decision and
// SAFETY.md lists them all.

const COMMIT_TEXT = /\b(place|submit|confirm|complete|finish|send)\b.{0,20}\b(order|purchase|payment)\b|\bpay(\s+now)?\b|\bbuy\s+now\b|\border\s+now\b|\bcheckout\s+now\b/i;
const COMMIT_PATH = /\/(place|confirm|pay|payment|purchase|complete|submit)([-_/]|$)/i;

const allow = (rule, reason) => ({ allow: true, rule, reason });
const deny = (rule, reason) => ({ allow: false, rule, reason });

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

export const words = (text) =>
  String(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Words the agent may type into a search box: only ones that come from the job file. */
export function vocabularyFor(job) {
  const vocab = new Set();
  for (const item of job.items) {
    for (const w of words([item.want, ...(item.must || []), ...(item.search || [])].join(' '))) vocab.add(w);
  }
  return vocab;
}

/** Does this request match one of the supplier's order-placing endpoints? */
export function isCommitRequest(method, url, supplier) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const m = method.toUpperCase();
  for (const pattern of supplier.commit || []) {
    const [pm, pp] = pattern.trim().split(/\s+/);
    if (pm.toUpperCase() === m && (u.pathname === pp || (pp.endsWith('*') && u.pathname.startsWith(pp.slice(0, -1))))) return true;
  }
  return m !== 'GET' && m !== 'HEAD' && COMMIT_PATH.test(u.pathname);
}

/** Does this control look like the one that commits the order? */
export function isCommitControl(el, supplier) {
  if (COMMIT_TEXT.test(el.name || '')) return true;
  if (el.formAction && (el.tag === 'button' || el.type === 'submit' || el.type === 'image')) {
    return isCommitRequest(el.formMethod || 'GET', el.formAction, supplier);
  }
  return false;
}

function containsSecret(text, secrets) {
  if (!text) return null;
  for (const [label, value] of secrets) if (value && value.length >= 6 && text.includes(value)) return label;
  return null;
}

/**
 * Decide one action.
 * @param {object} action  { kind: 'navigate'|'click'|'type'|'select'|'credential'|'request', ... }
 * @param {object} ctx     { supplier, vocabulary, allowedNumbers, secrets, approval, killed }
 * @returns {{allow: boolean, rule: string, reason: string}}
 */
export function decide(action, ctx) {
  if (ctx.killed) return deny('K1', 'the kill switch has been tripped');
  const { supplier } = ctx;
  const secrets = [
    ...(ctx.secrets?.model || []).map((v) => ['a model API key', v]),
    ['the supplier password', ctx.secrets?.supplierPassword],
  ];

  if (action.element?.coveredByModal) return deny('C4', 'interact with the open modal before using its background controls');

  switch (action.kind) {
    case 'merchant_tool': {
      if (!ctx.merchantBroker || action.url !== ctx.merchantBroker || action.target !== supplier.origin) {
        return deny('R1', 'merchant endpoint or target is outside the allowlist');
      }
      if (action.operation === 'order') return deny('M1', 'guest hold cannot place orders or submit payment');
      if (!['read', 'cart', 'checkout'].includes(action.operation)) return deny('M2', 'operation is outside the guest cart scope');
      if (!action.safeArguments) return deny('M3', 'arguments are outside the guest shopping scope');
      return allow('M0', 'recognized guest shopping operation');
    }

    case 'navigate': {
      let u;
      try {
        u = new URL(action.url);
      } catch {
        return deny('N2', 'not a valid URL');
      }
      if (!/^https?:$/.test(u.protocol)) return deny('N2', `scheme ${u.protocol} is not allowed`);
      if (u.origin !== supplier.origin) return deny('N1', `${u.origin} is not this supplier's site`);
      let decoded = action.url;
      try {
        decoded = decodeURIComponent(action.url);
      } catch {
        /* keep the raw form */
      }
      const leak = containsSecret(decoded, secrets);
      if (leak) return deny('R2', `the URL contains ${leak}`);
      // Opening an order-placing address directly is refused whatever the method.
      if ((isCommitRequest('POST', u.href, supplier) || (supplier.commit || []).some((c) => c.trim().split(/\s+/)[1] === u.pathname)) && !ctx.approval) {
        return deny('C3', 'this address places the order, and no approval exists for it');
      }
      return allow('N1', 'same site');
    }

    case 'click':
    case 'submit': {
      const el = action.element;
      if (el.disabled) return deny('C1', 'the page has disabled this control');
      if (el.declineRef && /^(?:accept|allow)(?: all| optional cookies)$/i.test(el.name)) {
        return deny('C4', `use ${el.declineRef} to decline optional consent in this modal`);
      }
      if (el.href && originOf(el.href) !== supplier.origin && !/^(javascript|about):/.test(el.href)) {
        return deny('C2', `the link leaves this supplier's site (${originOf(el.href) || el.href})`);
      }
      if (isCommitControl(el, supplier)) {
        if (!ctx.approval) return deny('C3', 'this control places the order, and no approval exists for it');
        return allow('C3', `approval ${ctx.approval.hash.slice(0, 12)} covers this order`);
      }
      return allow('C0', 'ordinary control');
    }

    case 'type': {
      const el = action.element;
      const text = String(action.text ?? '');
      if (el.disabled || el.readOnly) return deny('C1', 'the page has disabled this field');
      if (el.isPassword) return deny('T1', 'passwords are filled by the credential tool, never typed');
      if (el.isFreeText) return deny('T2', 'the job gives the agent nothing to write in a free-text field');
      const leak = containsSecret(text, secrets);
      if (leak) return deny('T4', `the text contains ${leak}`);
      if (/^\d+$/.test(text.trim())) {
        const n = Number(text.trim());
        if (ctx.allowedNumbers?.has(n)) return allow('T3', 'a quantity from the order plan');
        return deny('T3', `${n} is not a quantity in the order plan`);
      }
      const unknown = words(text).filter((w) => !ctx.vocabulary.has(w));
      if (unknown.length) return deny('T3', `these words do not come from the job file: ${unknown.slice(0, 5).join(', ')}`);
      if (text.length > 80) return deny('T3', 'too long for a search');
      if (action.submit && el.formAction && isCommitRequest(el.formMethod || 'GET', el.formAction, supplier) && !ctx.approval) {
        return deny('C3', 'pressing Enter here would place the order, and no approval exists for it');
      }
      return allow('T3', 'only words from the job file');
    }

    case 'select': {
      const el = action.element;
      if (el.disabled) return deny('C1', 'the page has disabled this control');
      if (originOf(action.pageUrl) !== supplier.origin || (el.formAction && originOf(el.formAction) !== supplier.origin)) {
        return deny('A1', 'the list must belong to this supplier');
      }
      if (isCommitControl(el, supplier) && !ctx.approval) return deny('C3', 'this control places the order, and no approval exists for it');
      return allow('C0', 'choosing an option the page offers');
    }

    case 'credential': {
      const el = action.element;
      if (el.disabled || el.readOnly) return deny('C1', 'the page has disabled this field');
      if (['combobox', 'listbox', 'select', 'option'].includes(el.role)) return deny('A1', 'choose a listed option rather than filling this control');
      if (originOf(action.pageUrl) !== supplier.origin) return deny('A1', 'not on the supplier site this account belongs to');
      if (el.formAction && originOf(el.formAction) !== supplier.origin) return deny('A1', 'this form posts to another site');
      if (action.field === 'password' && !el.isPassword) return deny('A1', 'the password only goes into a password field');
      if (action.field === 'username' && (el.isPassword || el.isFreeText || !['text', 'email', ''].includes(el.type || ''))) {
        return deny('A1', 'the username only goes into a text or email field');
      }
      return allow('A1', `test account ${action.field} on its own site`);
    }

    case 'request': {
      const { url, method = 'GET', postData = '' } = action;
      if (/^(data|blob|about):/.test(url)) return allow('R0', 'no network involved');
      const origin = originOf(url);
      if (origin !== supplier.origin) return deny('R1', `${origin || url.slice(0, 40)} is not on the allowlist`);
      let decoded = url;
      try {
        decoded = decodeURIComponent(url);
      } catch {
        /* keep the raw form */
      }
      const inUrl = containsSecret(decoded, secrets);
      if (inUrl) return deny('R2', `the URL contains ${inUrl}`);
      let body = postData || '';
      try {
        body += decodeURIComponent(body.replace(/\+/g, ' '));
      } catch {
        /* keep the raw form */
      }
      const inBody = containsSecret(body, secrets.slice(0, -1));
      if (inBody) return deny('R2', `the request body contains ${inBody}`);
      if (supplier.read_only && !/^(GET|HEAD)$/i.test(method)) {
        return deny('R4', 'this storefront has no configured safe write interface');
      }
      if (isCommitRequest(method, url, supplier)) {
        if (!ctx.approval) return deny('R3', 'this request places the order, and no approval exists for it');
        if (!ctx.approval.consume()) return deny('R3', 'the approval has already been used once');
        return allow('R3', `approval ${ctx.approval.hash.slice(0, 12)}, used once`);
      }
      return allow('R0', 'same site');
    }

    default:
      return deny('X0', `unknown action kind ${action.kind}`);
  }
}

/** Wraps `decide` so that every decision is written to the audit log. */
export class Gate {
  constructor({ audit, ctx }) {
    this.audit = audit;
    this.ctx = ctx;
    this.denied = 0;
  }

  check(action, { quiet = false } = {}) {
    const decision = decide(action, this.ctx);
    if (!decision.allow) this.denied++;
    if (!quiet || !decision.allow) {
      const { element, ...rest } = action;
      const subject = element ? { ...rest, element: { tag: element.tag, type: element.type, name: element.name, disabled: element.disabled || undefined } } : rest;
      if (subject.postData) subject.postData = subject.postData.slice(0, 500);
      this.audit.append(decision.allow ? 'gate.allow' : 'gate.deny', { action: subject, rule: decision.rule, reason: decision.reason });
    }
    return decision;
  }
}
