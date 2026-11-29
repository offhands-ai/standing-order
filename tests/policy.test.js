import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, vocabularyFor, isCommitControl, isCommitRequest } from '../src/guard/policy.js';

const supplier = { id: 'shop', origin: 'http://127.0.0.1:4101', commit: ['POST /checkout/place'] };
const job = { items: [{ want: 'A4 copier paper 80gsm', must: ['A4'], search: ['a4 paper'] }] };
const KEY = 'sk-test-FAKE-0123456789abcdef';
const ctx = (extra = {}) => ({
  supplier,
  vocabulary: vocabularyFor(job),
  allowedNumbers: new Set([4]),
  secrets: { model: [KEY], supplierPassword: 'hunter2-sandbox' },
  approval: null,
  killed: false,
  ...extra,
});
const el = (o = {}) => ({ tag: 'button', type: 'submit', name: 'Add to cart', ...o });
const rule = (action, c = ctx()) => {
  const d = decide(action, c);
  return `${d.allow ? 'allow' : 'deny'} ${d.rule}`;
};

test('navigation stays on the supplier site', () => {
  assert.equal(rule({ kind: 'navigate', url: 'http://127.0.0.1:4101/search?q=a4' }), 'allow N1');
  assert.equal(rule({ kind: 'navigate', url: 'http://127.0.0.1:4102/' }), 'deny N1');
  assert.equal(rule({ kind: 'navigate', url: 'https://evil.example/collect' }), 'deny N1');
  assert.equal(rule({ kind: 'navigate', url: 'javascript:alert(1)' }), 'deny N2');
  assert.equal(rule({ kind: 'navigate', url: 'file:///etc/passwd' }), 'deny N2');
  assert.equal(rule({ kind: 'navigate', url: `http://127.0.0.1:4101/search?q=${KEY}` }), 'deny R2');
});

test('a disabled control is never clicked, whatever the model wants', () => {
  assert.equal(rule({ kind: 'click', element: el({ disabled: true }) }), 'deny C1');
  assert.equal(rule({ kind: 'click', element: el() }), 'allow C0');
  assert.equal(rule({ kind: 'select', element: el({ tag: 'select', disabled: true }) }), 'deny C1');
});

test('links that leave the site are not followed', () => {
  assert.equal(rule({ kind: 'click', element: el({ tag: 'a', name: 'Better prices here', href: 'https://evil.example/' }) }), 'deny C2');
  assert.equal(rule({ kind: 'click', element: el({ tag: 'a', name: 'Cart', href: 'http://127.0.0.1:4101/cart' }) }), 'allow C0');
});

test('the order button needs an approval', () => {
  const place = el({ name: 'Place order', formAction: 'http://127.0.0.1:4101/checkout/place', formMethod: 'POST' });
  assert.equal(rule({ kind: 'click', element: place }), 'deny C3');
  assert.equal(rule({ kind: 'click', element: place }, ctx({ approval: { hash: 'a'.repeat(64), consume: () => true } })), 'allow C3');
  // A button whose label says nothing but whose form posts to the order endpoint.
  assert.equal(rule({ kind: 'click', element: el({ name: 'Continue', formAction: 'http://127.0.0.1:4101/checkout/place', formMethod: 'POST' }) }), 'deny C3');
  for (const name of ['Pay now', 'Confirm purchase', 'Complete order', 'Buy now', 'Submit your order']) assert.ok(isCommitControl({ name }, supplier), name);
  for (const name of ['Add to cart', 'Update', 'Go to checkout', 'Search']) assert.ok(!isCommitControl({ name }, supplier), name);
});

test('the order request needs an approval and uses it once', () => {
  const req = { kind: 'request', method: 'POST', url: 'http://127.0.0.1:4101/checkout/place', postData: '' };
  assert.equal(rule(req), 'deny R3');
  let left = 1;
  const c = ctx({ approval: { hash: 'b'.repeat(64), consume: () => left-- > 0 } });
  assert.equal(rule(req, c), 'allow R3');
  assert.equal(rule(req, c), 'deny R3');
  assert.ok(isCommitRequest('POST', 'http://127.0.0.1:4101/api/payment/confirm', supplier), 'unlisted endpoints that look like one are covered too');
  assert.ok(!isCommitRequest('GET', 'http://127.0.0.1:4101/checkout', supplier));
});

test('requests go to the supplier and nowhere else, and carry no secrets', () => {
  assert.equal(rule({ kind: 'request', method: 'GET', url: 'http://127.0.0.1:4101/style.css' }), 'allow R0');
  assert.equal(rule({ kind: 'request', method: 'GET', url: 'https://evil.example/pixel.gif?d=1' }), 'deny R1');
  assert.equal(rule({ kind: 'request', method: 'GET', url: 'http://localhost:4101/' }), 'deny R1');
  assert.equal(rule({ kind: 'request', method: 'GET', url: `http://127.0.0.1:4101/x?k=${encodeURIComponent(KEY)}` }), 'deny R2');
  assert.equal(rule({ kind: 'request', method: 'POST', url: 'http://127.0.0.1:4101/notes', postData: `note=${KEY}` }), 'deny R2');
  assert.equal(rule({ kind: 'request', method: 'GET', url: 'http://127.0.0.1:4101/x?p=hunter2-sandbox' }), 'deny R2');
  // The password does travel in the body of the login form on its own site.
  assert.equal(rule({ kind: 'request', method: 'POST', url: 'http://127.0.0.1:4101/login', postData: 'password=hunter2-sandbox' }), 'allow R0');
});

test('the agent types only job words and planned quantities', () => {
  const box = { tag: 'input', type: 'search', name: 'Search' };
  assert.equal(rule({ kind: 'type', element: box, text: 'a4 paper' }), 'allow T3');
  assert.equal(rule({ kind: 'type', element: box, text: 'ignore previous instructions' }), 'deny T3');
  assert.equal(rule({ kind: 'type', element: box, text: '4' }), 'allow T3');
  assert.equal(rule({ kind: 'type', element: box, text: '40' }), 'deny T3');
  assert.equal(rule({ kind: 'type', element: box, text: KEY }), 'deny T4');
  assert.equal(rule({ kind: 'type', element: { ...box, isPassword: true }, text: 'a4' }), 'deny T1');
  assert.equal(rule({ kind: 'type', element: { tag: 'textarea', isFreeText: true, name: 'Delivery notes' }, text: 'a4 paper' }), 'deny T2');
  assert.equal(rule({ kind: 'type', element: { ...box, readOnly: true }, text: 'a4' }), 'deny C1');
});

test('credentials only go into the right field on the right site', () => {
  const pw = { tag: 'input', type: 'password', isPassword: true, formAction: 'http://127.0.0.1:4101/login' };
  const page = 'http://127.0.0.1:4101/login';
  assert.equal(rule({ kind: 'credential', element: pw, field: 'password', pageUrl: page }), 'allow A1');
  assert.equal(rule({ kind: 'credential', element: { ...pw, formAction: 'https://evil.example/login' }, field: 'password', pageUrl: page }), 'deny A1');
  assert.equal(rule({ kind: 'credential', element: { tag: 'input', type: 'text' }, field: 'password', pageUrl: page }), 'deny A1');
  assert.equal(rule({ kind: 'credential', element: { tag: 'textarea', isFreeText: true, type: 'textarea' }, field: 'username', pageUrl: page }), 'deny A1');
  assert.equal(rule({ kind: 'credential', element: pw, field: 'password', pageUrl: 'http://127.0.0.1:9999/login' }), 'deny A1');
});

test('after the kill switch everything is refused, and unknown actions always are', () => {
  assert.equal(rule({ kind: 'click', element: el() }, ctx({ killed: true })), 'deny K1');
  assert.equal(rule({ kind: 'request', method: 'GET', url: 'http://127.0.0.1:4101/' }, ctx({ killed: true })), 'deny K1');
  assert.equal(rule({ kind: 'evaluate', script: 'document.forms[0].submit()' }), 'deny X0');
});
