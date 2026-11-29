import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { collect } from '../src/browser/snapshot.js';
import { browserOfferPrice, checkCart, checkoutEntry } from '../src/agent/workflow.js';

test('browser offers accept whole and decimal prices in the job currency', () => {
  assert.equal(browserOfferPrice('₹2,500', 'INR'), 250000);
  assert.equal(browserOfferPrice('Rs. 500', 'INR'), 50000);
  assert.equal(browserOfferPrice('$29.99', 'USD'), 2999);
  assert.equal(browserOfferPrice('£5', 'GBP'), 500);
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


test('final review checks the declared currency and minor-unit precision', () => {
  const rt = { job: { currency: 'JPY', budget: 5000 } };
  const supplier = { origin: 'https://shop.test', commit: [] };
  const choice = { lines: [{ title: 'Pen', pack: 'each', packs: 2, price: 2000 }] };
  const report = { lines: [{ title: 'Pen', pack: 'each', quantity: 2, unit_price: 2000, line_total: 4000 }], subtotal: 4000, total: 4000 };
  const snap = {
    stable: 'Pen JPY 2000 JPY 4000 Free delivery',
    elements: { e1: { name: 'Place order', role: 'button' } },
    arithmetic: [],
  };
  assert.equal(checkCart(rt, supplier, choice, report, snap).cart.currency, 'JPY');
  assert.equal(checkCart(rt, supplier, choice, report, { ...snap, stable: snap.stable.replaceAll('JPY', 'USD') }).ok, false);
  assert.equal(checkCart(rt, supplier, choice, { ...report, total: 4000.1 }, snap).ok, false);
});
