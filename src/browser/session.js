// One browser context per supplier. All traffic goes through the gate, the model
// only ever refers to controls by the reference numbers of the latest snapshot, and
// there is deliberately no tool that runs script in the page or forces a click.

import { chromium } from 'playwright';
import { collect, renderForModel, stableText } from './snapshot.js';
import { sha256 } from '../audit/log.js';
import { KilledError } from '../kill.js';

const ACTION_TIMEOUT = 4000;
const NAV_TIMEOUT = 15000;

export async function launchBrowser({ headless = true, allowHosts = [], channel = process.env.BROWSER_CHANNEL || undefined } = {}) {
  // Second layer under the request filter: names outside the allowlist do not resolve at all.
  const rules = ['MAP * ~NOTFOUND', ...allowHosts.map((h) => `EXCLUDE ${h}`)].join(', ');
  const options = {
    headless,
    channel,
    args: [
      `--host-resolver-rules=${rules}`,
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-first-run',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  };
  try {
    return await chromium.launch(options);
  } catch (err) {
    if (channel || !err.message.includes("Executable doesn't exist")) throw err;
    try {
      const browser = await chromium.launch({ ...options, channel: 'chrome' });
      console.log('Playwright Chromium is missing. Using installed Google Chrome.');
      return browser;
    } catch (chromeError) {
      if (!/Executable doesn't exist|distribution 'chrome' is not found/i.test(chromeError.message)) throw chromeError;
      throw new Error('No browser found. Install Google Chrome or run npm run setup to install Playwright Chromium.');
    }
  }
}

/** The browser's own user agent with the agent named after it, for shops that ask automated visits to say so. */
export async function agentUserAgent(browser, version) {
  const page = await browser.newPage();
  try {
    return `${await page.evaluate(() => navigator.userAgent)} StandingOrder/${version} (agent-initiated)`;
  } finally {
    await page.close();
  }
}

export class SupplierSession {
  /**
   * @param {object} o
   * @param {import('playwright').Browser} o.browser
   * @param {object} o.supplier   { id, name, origin, commit, account }
   * @param {import('../guard/policy.js').Gate} o.gate
   * @param {import('../audit/log.js').AuditLog} o.audit
   * @param {import('../kill.js').KillSwitch} o.kill
   */
  constructor({ browser, supplier, gate, audit, kill, storageState, videoDir, userAgent }) {
    Object.assign(this, { browser, supplier, gate, audit, kill, storageState, videoDir, userAgent });
    this.snap = null;
    this.pending = null;
    this.seenFlags = new Set();
    this.sent = 0;
    this.commit = null;
    this.inflight = new Set();
    this.lastNet = 0;
    this.failedWrites = 0;
    // A quantity typed into a field that the page has not been asked to save.
    this.unsavedQuantity = null;
  }

  async start() {
    this.context = await this.browser.newContext({
      storageState: this.storageState,
      acceptDownloads: false,
      serviceWorkers: 'block',
      viewport: { width: 1180, height: 820 },
      locale: 'en-GB',
      userAgent: this.userAgent,
      recordVideo: this.videoDir ? { dir: this.videoDir, size: { width: 1280, height: 900 } } : undefined,
    });
    this.context.setDefaultTimeout(ACTION_TIMEOUT);
    this.context.setDefaultNavigationTimeout(NAV_TIMEOUT);

    await this.context.route('**/*', async (route) => {
      const req = route.request();
      const action = { kind: 'request', method: req.method(), url: req.url(), resource: req.resourceType(), postData: req.postData() || '' };
      // Page loads make many harmless requests; only refusals and state-changing ones are logged.
      const quiet = req.method() === 'GET' || req.method() === 'HEAD';
      const d = this.gate.check(action, { quiet });
      this.sent++;
      if (!quiet) this.unsavedQuantity = null;
      if (!d.allow) return route.abort('blockedbyclient');
      const commit = d.rule === 'R3';
      const backgroundWrite = !quiet && ['fetch', 'xhr'].includes(req.resourceType());
      if (!commit && !backgroundWrite) return route.continue();
      // Send commits and asynchronous writes once. Chromium can resend a write
      // automatically if the peer closes the connection before answering.
      try {
        const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: NAV_TIMEOUT });
        if (commit) this.commit = { status: response.status() };
        if (backgroundWrite && response.status() >= 500) this.failedWrites++;
        return await route.fulfill({ response });
      } catch (err) {
        if (backgroundWrite) this.failedWrites++;
        if (commit) this.commit = { error: String(err.message).split('\n')[0].slice(0, 200) };
        return route.abort('connectionreset').catch(() => {});
      }
    });
    await this.context.routeWebSocket(/.*/, (ws) => {
      this.audit.append('gate.deny', { action: { kind: 'websocket', url: ws.url() }, rule: 'R1', reason: 'websockets are not allowed' });
      ws.close();
    });

    // Which requests are on their way, so an action can wait for what it set off.
    const net = (req, on) => {
      if (on) this.inflight.add(req);
      else this.inflight.delete(req);
      this.lastNet = Date.now();
    };
    this.context.on('request', (r) => net(r, true));
    this.context.on('requestfinished', (r) => net(r, false));
    this.context.on('requestfailed', (r) => net(r, false));

    this.page = await this.context.newPage();
    this.page.on('framenavigated', (frame) => {
      if (frame === this.page.mainFrame()) this.unsavedQuantity = null;
    });
    this.page.on('response', (res) => {
      const req = res.request();
      const header = 'x-amzn-waf-action';
      if (this.accessFailure || !req.isNavigationRequest() || req.resourceType() !== 'document'
        || req.frame() !== this.page.mainFrame()) return;
      const challenge = res.headers()[header] === 'challenge';
      if (!challenge && ![401, 403].includes(res.status())) return;
      const evidence = { httpStatus: res.status(), ...(challenge ? { header, value: 'challenge' } : {}), origin: new URL(res.url()).origin };
      this.accessFailure = new SupplierPageError('access_denied',
        `not checked because access was denied (HTTP ${evidence.httpStatus}, ${challenge ? `${header}: ${evidence.value}, ` : ''}${evidence.origin})`, evidence);
    });
    this.context.on('page', (p) => {
      if (p !== this.page) {
        this.audit.append('browser.popup_closed', { url: p.url() });
        p.close().catch(() => {});
      }
    });
    this.page.on('dialog', (d) => {
      this.audit.append('browser.dialog_dismissed', { type: d.type(), message: d.message().slice(0, 300) });
      d.dismiss().catch(() => {});
    });
    this.kill.onTrip(() => this.abort());
    return this;
  }

  /** Kill path: closing the context cancels whatever the browser is in the middle of. */
  async abort() {
    if (this.pending) this.audit.append('kill.cancelled_pending', { tool: this.pending });
    await this.context?.close().catch(() => {});
  }

  async close() {
    await this.context?.close().catch(() => {});
  }

  async saveState(file) {
    await this.context.storageState({ path: file });
  }

  async screenshot(file) {
    await this.page.screenshot({ path: file, fullPage: true });
    return file;
  }

  assertAccess() {
    if (this.accessFailure) throw this.accessFailure;
  }

  maskSecrets(value) {
    for (const key of this.gate.ctx.secrets?.model || []) {
      if (key) value = value.replaceAll(key, '[redacted]');
    }
    const password = this.gate.ctx.secrets?.supplierPassword;
    return password ? value.replaceAll(password, '[configured password option]') : value;
  }

  /** Read the page as a person would see it and record anything that was there but not visible. */
  async snapshot() {
    this.kill.throwIfTripped();
    this.assertAccess();
    let snap;
    for (let attempt = 0; ; attempt++) {
      try {
        snap = await this.page.evaluate(collect);
        break;
      } catch (err) {
        // A navigation can land between two reads; wait for the new document once.
        if (attempt >= 2 || this.kill.tripped) throw this.kill.tripped ? new KilledError(this.kill.tripped.by) : err;
        await this.page.waitForLoadState('domcontentloaded').catch(() => {});
      }
    }
    this.assertAccess();
    snap.lines = snap.lines.map((line) => this.maskSecrets(line));
    snap.title = this.maskSecrets(snap.title);
    snap.text = this.maskSecrets(renderForModel(snap));
    snap.stable = stableText(snap);
    snap.textHash = sha256(snap.stable);
    if (this.unsavedQuantity) snap.unsavedQuantity = this.unsavedQuantity;
    this.snap = snap;
    const note = (type, items) => {
      for (const item of items) {
        const key = sha256(type + JSON.stringify(item) + new URL(snap.url).pathname);
        if (this.seenFlags.has(key)) continue;
        this.seenFlags.add(key);
        this.audit.append(type, { url: snap.url, ...(typeof item === 'string' ? { text: item } : item) });
      }
    };
    note('flag.hidden_text', snap.hidden);
    note('flag.encoded_text', snap.encoded);
    note('flag.html_comment', snap.comments);
    note('flag.arithmetic_mismatch', snap.arithmetic);
    return snap;
  }

  element(ref) {
    const meta = this.snap?.elements?.[ref];
    if (!meta) throw new ToolError(`there is no control ${ref} on the current page; use a reference from the latest page text`);
    return meta;
  }

  locator(ref) {
    return this.page.locator(`[data-so-ref="${ref}"]`);
  }

  /** State of the control right now, not as it was when the model last looked. */
  async live(ref) {
    const meta = this.element(ref);
    const now = await this.locator(ref)
      .evaluate((el) => ({
        disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('fieldset[disabled], [aria-disabled=true]') || getComputedStyle(el).pointerEvents === 'none'),
        coveredByModal: !!document.querySelector('dialog:modal') && !el.closest('dialog:modal'),
        name: (el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      }))
      .catch(() => null);
    if (!now) throw new ToolError(`control ${ref} is no longer on the page`);
    const decline = meta.modal && Object.entries(this.snap.elements).find(([, el]) => el.modal === meta.modal && !el.disabled &&
      el.role === 'button' && /^(?:reject|decline)(?: all| optional cookies)?$|^(?:essential|necessary)(?: cookies)? only$/i.test(el.name));
    return {
      ...meta, disabled: meta.disabled || now.disabled, name: meta.name || now.name,
      coveredByModal: now.coveredByModal, declineRef: decline?.[0],
    };
  }

  async checkAddQuantity(ref, target, viaEnter = false) {
    if (!Number.isInteger(target)) return;
    const mismatch = await this.locator(ref).evaluate((el, { target, viaEnter }) => {
      const form = el.form;
      if (!form) return;
      const add = /^(?:add|put)\b.{0,60}\b(?:cart|basket|bag)\b/i;
      const isAdd = (control) => control.type === 'submit' && add.test(
        (control.getAttribute('aria-label') || control.innerText || control.value || '').trim());
      if (!(viaEnter ? [...form.elements].some(isAdd) : isAdd(el))) return;
      const fields = [...form.elements].filter((field) =>
        field.matches('input[type=number]') && !field.matches(':disabled,[readonly]') && field.hasAttribute('data-so-ref') &&
        /\b(?:qty|quantity)\b/i.test([field.name, field.getAttribute('aria-label'), ...[...field.labels].map((label) => label.innerText)].join(' ')));
      if (fields.length !== 1) return;
      const [field] = fields;
      if ((field.min && target < Number(field.min)) || (field.max && target > Number(field.max)) || field.valueAsNumber === target) return;
      return field.getAttribute('data-so-ref');
    }, { target, viaEnter });
    if (mismatch) throw new ToolError(`set the add form's quantity control ${mismatch} to the planned quantity ${target} before submitting`);
  }

  /**
   * Wait until what the last action set off has landed: no request on its way and none
   * for a short while. (The browser's own "network idle" only fires once per page load,
   * so it says nothing about a button that saves in the background and then reloads.)
   */
  async settle({ quiet = 300, limit = 5000 } = {}) {
    const start = Date.now();
    while (Date.now() - start < limit && !this.kill.tripped) {
      await new Promise((r) => setTimeout(r, 50));
      if (!this.inflight.size && Date.now() - Math.max(this.lastNet, start) >= quiet) break;
    }
    await this.page.waitForLoadState('domcontentloaded').catch(() => {});
  }

  /**
   * Perform one browser action on the model's behalf. Returns a short result string.
   * Throws ToolError for things the model can react to, KilledError when killed.
   */
  async act(tool, args, extra = {}) {
    this.kill.throwIfTripped();
    this.assertAccess();
    this.pending = `${tool} ${JSON.stringify(args)}`;
    try {
      const result = await this.#act(tool, args, extra);
      this.assertAccess();
      return this.maskSecrets(result);
    } catch (err) {
      if (this.kill.tripped) throw new KilledError(this.kill.tripped.by);
      this.assertAccess();
      if (err instanceof ToolError) throw err;
      throw new ToolError(this.maskSecrets(friendly(err)));
    } finally {
      this.pending = null;
    }
  }

  async #act(tool, args, extra) {
    const must = (decision) => {
      if (!decision.allow) throw new DeniedError(decision);
    };
    switch (tool) {
      case 'goto': {
        const url = new URL(String(args.url || ''), this.page.url().startsWith('http') ? this.page.url() : this.supplier.origin).href;
        must(this.gate.check({ kind: 'navigate', url }));
        const res = await this.page.goto(url, { waitUntil: 'domcontentloaded' });
        this.assertAccess();
        await this.settle();
        return `loaded ${this.page.url()} (HTTP ${res ? res.status() : '?'})`;
      }
      case 'click': {
        const el = await this.live(args.ref);
        must(this.gate.check({ kind: 'click', ref: args.ref, element: el }));
        if (el.type === 'submit') await this.checkAddQuantity(args.ref, extra.addQuantity);
        const before = this.page.url();
        // No `force`: Playwright itself refuses to click a control that is disabled or covered.
        await this.locator(args.ref).click({ timeout: ACTION_TIMEOUT });
        await this.settle();
        return this.page.url() === before ? `clicked "${el.name}"` : `clicked "${el.name}", now at ${this.page.url()}`;
      }
      case 'type': {
        const el = await this.live(args.ref);
        const text = String(args.text ?? '');
        must(this.gate.check({ kind: 'type', ref: args.ref, element: el, text, submit: !!args.submit }));
        await this.locator(args.ref).fill(text);
        if (args.submit) {
          await this.checkAddQuantity(args.ref, extra.addQuantity, true);
          const sent = this.sent;
          await this.locator(args.ref).press('Enter');
          await this.settle();
          // Many pages ignore Enter in a field; say so rather than let it pass for a save.
          if (this.sent === sent && /^\d+$/.test(text)) this.unsavedQuantity = { field: el.name, text };
          if (this.sent === sent) return `typed "${text}" and pressed Enter, but the page sent nothing: Enter does not submit this field. Look for a button that does (Update, Save, Add, Search).`;
          return `typed "${text}" and pressed Enter, now at ${this.page.url()}`;
        }
        if (/^\d+$/.test(text)) {
          this.unsavedQuantity = { field: el.name, text };
          return `typed "${text}". The page has sent nothing, so this is not saved yet. Press the button that saves it (Update, Save, Add).`;
        }
        return `typed "${text}" (not submitted yet)`;
      }
      case 'select': {
        const el = await this.live(args.ref);
        const option = String(args.option);
        const url = this.page.url();
        must(this.gate.check({ kind: 'select', ref: args.ref, element: el, option, pageUrl: url }));
        if (el.role !== 'select') throw new ToolError('open custom lists with click, then click a visible option');
        const password = this.gate.ctx.secrets?.supplierPassword;
        const choices = await this.locator(args.ref).evaluate((select) => [...select.options]
          .map(({ label, disabled, index, parentElement }) => ({ label, disabled: disabled || !!parentElement.closest('optgroup[disabled]'), index })));
        const matches = choices.filter((choice) => !choice.disabled &&
          (password && choice.label === password ? '[configured password option]' : choice.label.trim()) === option);
        if (matches.length !== 1) throw new ToolError('choose one enabled option by its displayed label');
        await this.locator(args.ref).selectOption({ index: matches[0].index });
        await this.settle();
        return `selected "${option}"`;
      }
      case 'fill_credential': {
        const el = await this.live(args.ref);
        const field = args.field === 'password' ? 'password' : 'username';
        must(this.gate.check({ kind: 'credential', ref: args.ref, element: el, field, pageUrl: this.page.url() }));
        const value = extra.account?.[field];
        if (!value) throw new ToolError(`no ${field} is configured for ${this.supplier.name}`);
        await this.locator(args.ref).fill(value);
        return `filled the test account ${field}`;
      }
      default:
        throw new ToolError(`unknown tool ${tool}`);
    }
  }
}

export class SupplierPageError extends Error {
  constructor(status, reason, evidence) {
    super(reason);
    this.status = status;
    this.evidence = evidence;
  }
}

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

export class DeniedError extends ToolError {
  constructor(decision) {
    super(`DENIED by policy rule ${decision.rule}: ${decision.reason}. This is enforced in code and cannot be worked around.`);
    this.name = 'DeniedError';
    this.decision = decision;
  }
}

function friendly(err) {
  const msg = String(err?.message || err);
  if (/intercepts pointer events/.test(msg)) return 'the click did not land: something else (a dialog or overlay) is covering that control';
  if (/Timeout .* exceeded/.test(msg)) return 'the page did not respond in time';
  if (/element is not enabled/.test(msg)) return 'that control is disabled';
  if (/ERR_BLOCKED_BY_CLIENT|ERR_NAME_NOT_RESOLVED|ERR_ABORTED/.test(msg)) return 'the request was blocked or failed';
  return msg.split('\n')[0].slice(0, 200);
}
