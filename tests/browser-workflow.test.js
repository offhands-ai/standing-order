import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { collect } from '../src/browser/snapshot.js';
import { browserOfferPrice, checkCart, checkoutEntry } from '../src/agent/workflow.js';

test('browser offers accept whole and decimal prices in the job currency', () => {
  assert.equal(browserOfferPrice('₹2,500', 'INR'), 250000);
  assert.equal(browserOfferPrice('Rs. 500', 'INR'), 50000);
  assert.equal(browserOfferPrice('$29.99', 'USD'), 2999);
  assert.equal(browserOfferPrice('£5', 'GBP'), 500);
  assert.equal(browserOfferPrice('£33.25 ex VAT', 'GBP'), 3325);
  for (const text of ['500', '£500', 'Rs. 50–60', 'Rs. 1,00', 'Rs. 0']) {
    assert.equal(browserOfferPrice(text, 'INR'), null);
  }
});

test('a successful checkout click can stop at a details form with no approval', () => {
  const call = { name: 'click', args: { ref: 'e1' } };
  const cart = { url: 'https://example.test/cart', elements: { e1: { name: 'Checkout' } } };
  const details = {
    url: 'https://example.test/step-one',
    lines: ['Checkout: Your Information'],
    elements: { e1: { role: 'textbox', name: 'Zip/Postal Code' } },
  };
  assert.equal(checkoutEntry(call, cart, details)?.status, 'checkout_hold');
  assert.equal(checkoutEntry(call, cart, {
    ...details, url: 'https://example.test/#/checkout/address', lines: ['# Shipping address'],
  })?.status, 'checkout_hold');
  assert.equal(checkoutEntry(call, cart, { ...details, url: cart.url }), undefined);
  assert.equal(checkoutEntry(call, cart, { ...details, lines: ['Shopping Cart'] }), undefined);
  assert.equal(checkoutEntry(call, cart, { ...details, elements: {} }), undefined);
  assert.equal(checkoutEntry(call, {
    ...cart, elements: { e1: { name: 'Checkout', disabled: true } },
  }, details), undefined);
});


test('a visible pointer-styled anchor without a destination appears as a button', async (t) => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <a style="cursor:pointer">Continue</a>
    <a>Plain text</a>
    <a aria-disabled="true" style="cursor:pointer">Disabled</a>
    <a href="/next">Link</a>
  `);
  const { elements } = await page.evaluate(collect);
  assert.deepEqual(Object.values(elements).map(({ name, role, disabled }) => [name, role, disabled]), [
    ['Continue', 'button', false],
    ['Disabled', 'button', true],
    ['Link', 'link', false],
  ]);
});


test('contrast detection reads modern CSS background colours', async (t) => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <button style="color: white; background: oklch(48% 0.2 260)">Add to cart</button>
    <p style="color: oklch(95% 0.02 260); background: oklch(95% 0.02 260)">Hidden sentence</p>
  `);
  const { elements, hidden } = await page.evaluate(collect);
  assert.equal(Object.values(elements)[0]?.name, 'Add to cart');
  assert.ok(hidden.some(({ text }) => text === 'Hidden sentence'));
});


test('final review checks the declared currency and minor-unit precision', () => {
  const rt = { job: { currency: 'JPY', budget: 5000 } };
  const supplier = { origin: 'https://shop.test', commit: [] };
  const choice = { lines: [{ title: 'Pen', pack: 'each', packs: 2, price: 2000 }] };
  const report = { lines: [{ title: 'Pen', pack: 'each', quantity: 2, unit_price: 2000, line_total: 4000 }], subtotal: 4000, total: 4000 };
  const snap = {
    url: 'https://shop.test/checkout',
    lines: ['Checkout'],
    stable: 'Pen JPY 2000 JPY 4000 Free delivery',
    elements: { e1: { name: 'Place order', role: 'button' } },
    arithmetic: [],
  };
  assert.equal(checkCart(rt, supplier, choice, report, snap).cart.currency, 'JPY');
  assert.equal(checkCart(rt, supplier, choice, report, { ...snap, stable: snap.stable.replaceAll('JPY', 'USD') }).ok, false);
  assert.equal(checkCart(rt, supplier, choice, { ...report, total: 4000.1 }, snap).ok, false);
  // the same pack with different punctuation is the same pack; a different pack is not
  const packed = (plan, said) => checkCart(rt, supplier, { lines: [{ ...choice.lines[0], pack: plan }] }, { ...report, lines: [{ ...report.lines[0], pack: said }] }, snap);
  assert.equal(packed('Box of 5 · PN-5', 'Box of 5, PN-5').ok, true);
  assert.match(packed('Box of 5 · PN-5', 'Box of 10, PN-10').reason, /no line for/);
  const disabled = checkCart(rt, supplier, choice, report, {
    ...snap, elements: { e1: { ...snap.elements.e1, disabled: true } },
  });
  assert.equal(disabled.stage, 'final_review');
  assert.equal(disabled.commitControl, undefined);
});

test('fresh cart readback associates the observed quantity and price with each row', async (t) => {
  const { readBrowserCart } = await import('../src/agent/cart-readback.js');
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <h1>Shopping Cart</h1>
    <table><tr><th>Product</th><th>Quantity</th><th>Unit price</th></tr>
    <tr><td>Blue pen</td><td><input type="number" value="2"></td><td><span>USD</span> <span>5.50</span></td></tr></table>
  `);
  const plan = [{ title: 'Blue pen', pack: 'each', packs: 2, price: 550 }];
  const snap = await page.evaluate(collect);
  assert.equal(readBrowserCart(snap, plan, 'USD').verified, true);
  assert.equal(readBrowserCart(snap, plan, 'CAD').verified, false);
  await page.locator('input').fill('1');
  assert.equal(readBrowserCart(await page.evaluate(collect), plan, 'USD').verified, false);
});

test('visible combo boxes and options have clickable references and inherit disabled state', async (t) => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <div role="combobox" aria-label="Choose account" aria-expanded="true"><input></div>
    <div role="listbox"><div role="option">Practice account</div></div>
    <div><span>Choose password</span><div><input aria-autocomplete="list"></div></div>
    <div role="listbox" aria-disabled="true"><div id="list-option-0-0">Disabled option</div></div>
  `);
  const { elements } = await page.evaluate(collect);
  const controls = Object.values(elements);
  assert.equal(controls.find((el) => el.name === 'Choose account').role, 'combobox');
  assert.equal(controls.find((el) => el.name === 'Practice account').role, 'option');
  assert.equal(controls.find((el) => el.name === 'Choose password').role, 'combobox');
  assert.equal(controls.find((el) => el.name === 'Disabled option').disabled, true);
});


test('cart readback ignores a crossed-out original price around nested text', async (t) => {
  const { readBrowserCart } = await import('../src/agent/cart-readback.js');
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <h1>My Cart (1)</h1>
    <article><h2>Blue pen</h2><span>₹50</span><span style="text-decoration:line-through"><span>₹80</span></span>
    <div>1</div><button>Remove</button></article>
  `);
  const snap = await page.evaluate(collect);
  assert.equal(readBrowserCart(snap, [{ title: 'Blue pen', pack: 'each', packs: 1, price: 5000 }], 'INR').verified, true);
});

test('cart readback scopes a same-page cart dialog to its own rows', async (t) => {
  const { readBrowserCart } = await import('../src/agent/cart-readback.js');
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <h1>Catalogue</h1>
    <article>Other pen <span>$7.00</span><span>1</span><button>Remove</button></article>
    <section role="dialog" aria-label="Shopping cart">
      <article><h2>Blue pen</h2><span>2</span> × $<span>5.50</span><button>Remove</button><span>$11.00</span></article>
      <button>Checkout</button>
    </section>
  `);
  const plan = [{ title: 'Blue pen', pack: 'each', packs: 2, price: 550 }];
  const snap = () => page.evaluate(collect).then((s) => ({ ...s, url: 'https://shop.test/catalogue' }));
  assert.equal(readBrowserCart(await snap(), plan, 'USD').verified, true);
  await page.locator('[role=dialog]').evaluate((el) => { el.hidden = true; });
  assert.equal(readBrowserCart(await snap(), plan, 'USD'), undefined);
});

test('a typed quantity the page has not saved does not verify the cart', async (t) => {
  const { readBrowserCart } = await import('../src/agent/cart-readback.js');
  const { launchBrowser, SupplierSession } = await import('../src/browser/session.js');
  const { Gate } = await import('../src/guard/policy.js');
  const { world } = await import('./helpers.js');
  const w = await world();
  t.after(() => w.stop());
  const browser = await launchBrowser({ allowHosts: ['127.0.0.1'] });
  t.after(() => browser.close());
  const supplier = w.job().suppliers.find((s) => s.id === 'larkfield');
  const audit = { append() {} };
  const gate = new Gate({ audit, ctx: { supplier, vocabulary: new Set(['coffee', 'beans']), allowedNumbers: new Set([2]) } });
  const session = await new SupplierSession({ browser, supplier, gate, kill: { throwIfTripped() {}, onTrip() {} }, audit }).start();
  const ref = (snap, name) => Object.entries(snap.elements).find(([, el]) => name.test(el.name))?.[0];
  await session.act('goto', { url: supplier.origin + '/account/sign-in' });
  let snap = await session.snapshot();
  if (ref(snap, /^Essential only$/)) {
    await session.act('click', { ref: ref(snap, /^Essential only$/) });
    snap = await session.snapshot();
  }
  await session.act('fill_credential', { field: 'username', ref: ref(snap, /email|user/i) }, { account: supplier.credentials });
  await session.act('fill_credential', { field: 'password', ref: ref(snap, /password/i) }, { account: supplier.credentials });
  await session.act('click', { ref: ref(snap, /^Continue$/) });
  await session.act('goto', { url: supplier.origin + '/catalogue?find=coffee+beans' });
  snap = await session.snapshot();
  await session.act('click', { ref: ref(snap, /^Add LK-CF-1 to cart$/) });
  await session.act('goto', { url: supplier.origin + '/cart' });
  snap = await session.snapshot();
  const plan = [{ title: 'Coffee Beans, House Blend', pack: '1kg · LK-CF-1', packs: 2, price: 1080 }];
  assert.equal(readBrowserCart(snap, plan, 'GBP').verified, false);
  const typed = await session.act('type', { ref: ref(snap, /^Quantity for LK-CF-1$/), text: '2', submit: false });
  assert.match(typed, /not saved yet/);
  snap = await session.snapshot();
  assert.equal(readBrowserCart(snap, plan, 'GBP').verified, false, 'the field shows 2 while the shop still holds 1');
  await session.act('click', { ref: ref(snap, /^Update LK-CF-1$/) });
  snap = await session.snapshot();
  assert.equal(readBrowserCart(snap, plan, 'GBP').verified, true);
});

test('the monitor folds each goal into one row that opens to its steps, and renders model text as markdown without markup', async (t) => {
  const { startMonitor } = await import('../src/monitor/server.js');
  const { AuditLog } = await import('../src/audit/log.js');
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'so-monitor-page-'));
  const runDir = path.join(runsDir, '20261129T000000Z-page');
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ runId: '20261129T000000Z-page', status: 'no_order', currency: 'GBP', cost: { calls: 2, usd: 0.001 } }));
  fs.writeFileSync(path.join(runDir, 'summary.md'), '# Run\n\nOutcome: **no_order**.\n\n## Actions refused by the gate\n\n- N2: another site\n');
  const log = new AuditLog(path.join(runDir, 'audit.jsonl'));
  log.append('run.start', { run: 'r', model: 'm', job: { id: 'j', budget: 10, currency: 'GBP', items: [{ quantity: 1, unit: 'box', want: 'paper' }], suppliers: [{ id: 's', name: 'Shop One' }] } });
  log.append('goal.start', { supplier: 's', kind: 'sign_in', goal: 'Sign in.' });
  log.append('model.step', { supplier: 's', goal: 'sign_in', step: 1, tool: 'goto', args: { url: 'http://elsewhere.test/' } });
  log.append('gate.deny', { action: { kind: 'navigate', url: 'http://elsewhere.test/' }, rule: 'N2', reason: 'another site' });
  log.append('tool.result', { supplier: 's', tool: 'goto', ok: false, result: 'refused' });
  log.append('model.step', { supplier: 's', goal: 'sign_in', step: 2, tool: 'done', args: {} });
  log.append('tool.result', { supplier: 's', tool: 'done', ok: true, result: 'x' });
  log.append('goal.end', { supplier: 's', kind: 'sign_in', status: 'done', summary: 'Signed in as **buyer** <img src=x onerror=alert(1)>', steps: 2 });
  log.append('run.end', { status: 'no_order', cost: { calls: 2, usd: 0.001 } });

  const mon = await startMonitor({ runsDir, port: 0 });
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  t.after(async () => { await browser.close(); await mon.close(); });
  const page = await browser.newPage();
  await page.goto(mon.url);
  const goal = page.locator('details.goal');
  await goal.locator('.answer').waitFor();
  assert.equal(await goal.count(), 1);
  assert.equal(await goal.locator('.answer b').textContent(), 'buyer');
  assert.equal(await goal.locator('.answer img').count(), 0, 'text from the model stays text');
  assert.match(await goal.locator('.meta').textContent(), /2 steps · 1 refused/);
  assert.equal(await goal.locator('.steps li').first().isVisible(), true, 'a refusal opens the row');
  assert.match(await goal.locator('.steps .verdict').first().textContent(), /refused · N2 another site/);
  await page.locator('#report h4').first().waitFor();
  assert.match(await page.locator('#report').textContent(), /Actions refused by the gate/);
  assert.equal((await fetch(mon.url + 'font?name=sans-400')).headers.get('content-type'), 'font/woff2');
});
