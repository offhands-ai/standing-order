import test from 'node:test';
import assert from 'node:assert/strict';
import { startSandbox } from '../sandbox/server.js';
import { launchBrowser, SupplierSession, DeniedError } from '../src/browser/session.js';
import { pursue } from '../src/agent/navigator.js';
import { validateJob } from '../src/job.js';
import { Gate } from '../src/guard/policy.js';
import { renderForModel } from '../src/browser/snapshot.js';

test('a capped snapshot keeps active modal text and references ahead of background text', () => {
  const lines = ['Background catalogue', 'ordinary text '.repeat(600), 'Cookie settings', '[e17 button "Essential only"]'];
  const snap = { url: 'https://shop.example/', title: 'Shop', lines, modalLines: [2, 3] };
  const text = renderForModel(snap);
  assert.match(text, /Title: Shop\nCookie settings\n\[e17 button "Essential only"\]/);
  assert.match(text, /Background page text withheld/);
  assert.doesNotMatch(text, /Background catalogue|ordinary text/);
  assert.equal(renderForModel({ ...snap, lines: ['First', 'Second'], modalLines: [1] }), 'URL: https://shop.example/\nTitle: Shop\nFirst\nSecond');
});

test('unknown storefront orders, contact submissions and cart writes cannot reach the shop through POST', async (t) => {
  const sandbox = await startSandbox({
    ports: { northgate: 0, larkfield: 0, tessellate: 0, control: 0 },
    fixture: ({ req, res, send }) => send(res, 200, req.method === 'GET' ? `
      <form action="/cart/add" method="post"><input type="hidden" name="sku" value="paper"><label>Qty <input name="qty" type="number" value="1"></label><button>Add to cart</button></form>
      <form action="/subscribe" method="post"><label>Email <input type="email" name="email" value="fixture@example.test"></label><button>Subscribe</button></form>
      <form action="/checkout/place" method="post"><button>Place order</button></form>` : 'Saved'),
  });
  t.after(() => sandbox.stop());
  const browser = await launchBrowser({ allowHosts: ['127.0.0.1'] });
  t.after(() => browser.close());
  const entries = [];
  const audit = { append: (type, data) => entries.push({ type, data }) };
  const supplier = { id: 'tessellate', origin: sandbox.origins.tessellate, read_only: true, commit: ['POST /checkout/place'] };
  const gate = new Gate({ audit, ctx: { supplier, vocabulary: new Set(['paper']) } });
  const kill = { throwIfTripped() {}, onTrip() {} };
  const session = await new SupplierSession({ browser, supplier, gate, kill, audit }).start();
  const open = async (name) => {
    await session.act('goto', { url: supplier.origin });
    return Object.entries((await session.snapshot()).elements).find(([, element]) => element.name === name)[0];
  };
  await assert.rejects(session.act('type', { ref: await open('Email'), text: 'synthetic@example.test' }),
    (err) => err instanceof DeniedError && err.decision.rule === 'T3');
  await assert.rejects(session.act('click', { ref: await open('Add to cart') }, { addQuantity: 4 }),
    /set the add form's quantity control e\d+ to the planned quantity 4/);
  for (const name of ['Add to cart', 'Subscribe']) {
    const ref = await open(name);
    await session.act('click', { ref }).catch((err) => assert.match(err.message, /blocked|failed/i));
  }
  await assert.rejects(session.act('click', { ref: await open('Place order') }),
    (err) => err instanceof DeniedError && err.decision.rule === 'C3');
  const writes = entries.filter((e) => e.type === 'gate.deny' && e.data.rule === 'R4').map((e) => e.data.action);
  assert.deepEqual(writes.map(({ url }) => new URL(url).pathname), ['/cart/add', '/subscribe']);
  assert.equal(new URLSearchParams(writes[1].postData).get('email'), 'fixture@example.test');
  assert.equal(sandbox.states.tessellate.requests.filter(({ method }) => method !== 'GET').length, 0);
});

test('guest jobs on loopback do not inherit sandbox login credentials', () => {
  const guest = { id: 'guest', origin: 'http://127.0.0.1:1234' };
  const signedIn = { ...guest, id: 'signed-in', account: {} };
  validateJob({ id: 'paper', stop_only: true, budget: 20, items: [{ id: 'paper', want: 'paper', unit: 'each', quantity: 1 }], suppliers: [guest, signedIn] }, { env: {} });
  assert.deepEqual(guest.credentials, { username: '', password: '' });
  assert.ok(signedIn.credentials.username);
  assert.ok(signedIn.credentials.password);
});

test('modal gates prohibit touching an inert background and opting into optional consent', () => {
  const supplier = { origin: 'https://shop.example' };
  const gate = new Gate({ audit: { append() {} }, ctx: { supplier, vocabulary: new Set(['paper']) } });
  assert.equal(gate.check({ kind: 'type', element: { coveredByModal: true }, text: 'paper' }).rule, 'C4');
  assert.equal(gate.check({ kind: 'click', element: { declineRef: 'e17', name: 'Allow all' } }).rule, 'C4');
  assert.equal(gate.check({ kind: 'click', element: { declineRef: 'e17', name: 'Reject all' } }).allow, true);
});


test('varying navigation arguments cannot prolong a survey over the same rendered results', async () => {
  let count = 0;
  let url = 'https://shop.example/search';
  const result = await pursue({
    goal: { kind: 'find_offers', text: 'Find paper' }, tools: [{ name: 'goto' }],
    session: {
      supplier: { id: 'shop' }, assertAccess() {},
      snapshot: () => ({ text: 'Paper catalogue', url, textHash: 'same', lines: ['Paper catalogue'], elements: {} }),
      act: (_tool, args) => { url = args.url; return 'loaded'; },
    },
    model: { step: () => ({ toolCall: { name: 'goto', args: { url: `https://shop.example/search?page=${++count}` } } }) },
    audit: { append() {} }, kill: { throwIfTripped() {} }, meter: { add() {}, summary: () => ({ usd: 0 }) },
  });
  assert.equal(result.status, 'stuck');
  assert.equal(result.steps, 4);
});
