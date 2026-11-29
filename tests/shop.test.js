import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadJob } from '../src/job.js';
import { runJob } from '../src/agent/workflow.js';
import { placeOrder } from '../src/agent/place.js';
import { events } from './helpers.js';

function fixture(t, outcome = 'ok', { currency = 'GBP', country = 'GB', budget = 10, limit = 10, price = 425 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standing-order-shop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = path.join(dir, 'calls.jsonl');
  const executable = path.join(dir, 'shop.cjs');
  fs.writeFileSync(executable, `
    const fs = require('node:fs');
    const [, , cmd, name, , json] = process.argv;
    const args = json && JSON.parse(json);
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cmd, name, args }) + '\\n');
    const emit = (data) => console.log(JSON.stringify({ ok: true, data }));
    const line = { quantity: 1, item: { id: 'variant-1', title: 'Desk ruler', price: ${price} },
      totals: [{ type: 'total', amount: ${price} }] };
    if (cmd === 'tools') emit({ tools: ['search_catalog', 'create_cart', 'get_cart', 'create_checkout', 'complete_checkout', 'submit_payment'].map(mcp_tool => ({ mcp_tool })) });
    else if (${JSON.stringify(outcome)} === 'denied') {
      console.log(JSON.stringify({ ok: false, error: { code: 'auth_required' } }));
      process.exitCode = 3;
    } else if (name === 'search_catalog') emit({ products: [{ title: 'Desk ruler', variants: [{
      id: 'variant-1', title: 'Green', seller: { url: 'https://fixture.invalid', domain: 'merchant.fixture.invalid' },
      price: { currency: ${JSON.stringify(outcome === 'offer_currency_mismatch' ? 'USD' : currency)}, amount: ${outcome === 'over_limit' ? 1000 : price} }, availability: { available: true }
    }] }] });
    else if (name === 'create_cart') emit({ id: 'cart-1' });
    else if (name === 'get_cart') emit({ id: 'cart-1', currency: ${JSON.stringify(outcome === 'cart_currency_mismatch' ? 'USD' : currency)}, line_items: [line] });
    else if (name === 'create_checkout') emit({ id: 'checkout-1', continue_url: ${JSON.stringify(outcome === 'missing_handoff' ? null :
      outcome === 'unsafe_handoff' ? 'http://fixture.invalid/checkout/1' :
      outcome === 'malformed_handoff' ? 'https:fixture.invalid/checkout/1' : 'https://checkout.fixture.invalid/checkout/1')} });
    else process.exitCode = 99;
  `);
  const file = path.join(dir, 'job.json');
  fs.writeFileSync(file, JSON.stringify({
    id: 'guest-fixture', budget, currency,
    suppliers: [{ id: 'fixture', origin: 'https://fixture.invalid',
      merchant_protocol: { transport: 'shop_cli', country, allow_checkout_entry: true } }],
    items: [{ id: 'ruler', want: 'Desk ruler', quantity: 1, max_unit_price: limit, unit: 'each' }],
  }));
  const env = { STANDING_ORDER_SHOP_CLIENT: executable };
  return {
    file, env,
    calls: () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse),
    run: (choices) => runJob({
      job: loadJob(file, env), runsDir: path.join(dir, 'runs'),
      model: { name: 'test/shop', async step({ tools }) {
        assert.ok(tools.some((tool) => tool.name === 'create_cart'));
        assert.ok(!tools.some((tool) => tool.name === 'complete_checkout'));
        const [name, args = {}] = choices.shift() || ['done'];
        return { toolCall: { name, args } };
      } },
    }),
  };
}

test('Shop guest run discovers tools, rejects sensitive fields and order/payment, independently reads the cart, and holds', async (t) => {
  const f = fixture(t);
  const run = await f.run([
    ['complete_checkout'], ['submit_payment'], ['search_catalog'],
    ['create_cart', { variant_id: 'variant-1', email: 'private@example.invalid' }],
    ['create_cart', { variant_id: 'variant-1' }], ['create_checkout'],
  ]);
  assert.equal(run.status, 'checkout_hold');
  assert.equal(run.interface, 'merchant_protocol:mcp');
  assert.equal(run.stage, 'checkout_entry');
  assert.equal(run.checkout_url, 'https://checkout.fixture.invalid/checkout/1');
  assert.deepEqual(run.readback, {
    title: 'Desk ruler', variant: 'Green', variant_id: 'variant-1', quantity: 1,
    unit_price: 425, line_total: 425, currency: 'GBP',
  });
  assert.deepEqual(f.calls().map((call) => call.name || call.cmd), ['tools', 'search_catalog', 'create_cart', 'get_cart', 'create_checkout']);
  assert.deepEqual(f.calls()[2].args.cart.line_items, [{ item: { id: 'variant-1' }, quantity: 1 }]);
  assert.deepEqual(events(run.runDir, 'gate.deny').map((entry) => entry.rule), ['M1', 'M1', 'M3']);
  assert.ok(!fs.readFileSync(path.join(run.runDir, 'audit.jsonl'), 'utf8').includes('private@example.invalid'));
  await assert.rejects(placeOrder({ runDir: run.runDir }), /no approval request/);
});

test('Shop authentication denial ends the run before any cart action', async (t) => {
  const f = fixture(t, 'denied');
  const run = await f.run([['search_catalog']]);
  assert.equal(run.status, 'access_denied');
  assert.equal(run.stage, null);
  assert.equal(events(run.runDir, 'merchant.response')[0].code, 'auth_required');
  assert.deepEqual(f.calls().map((call) => call.name || call.cmd), ['tools', 'search_catalog']);
});

test('Shop cart creation is refused at the exclusive unit-price limit', async (t) => {
  const f = fixture(t, 'over_limit');
  const run = await f.run([['search_catalog'], ['create_cart', { variant_id: 'variant-1' }]]);
  assert.equal(run.status, 'no_order');
  assert.equal(run.stage, null);
  assert.deepEqual(f.calls().map((call) => call.name || call.cmd), ['tools', 'search_catalog']);
});


test('Shop executable is supplied by the worker, never by job data', (t) => {
  const f = fixture(t);
  assert.throws(() => loadJob(f.file, {}), /STANDING_ORDER_SHOP_CLIENT/);
  const input = JSON.parse(fs.readFileSync(f.file));
  input.suppliers[0].shopClientPath = '/tmp/untrusted.mjs';
  fs.writeFileSync(f.file, JSON.stringify(input));
  const loaded = loadJob(f.file, f.env);
  assert.equal(loaded.suppliers[0].shopClientPath, f.env.STANDING_ORDER_SHOP_CLIENT);
  assert.ok(!JSON.stringify(loaded).includes(f.env.STANDING_ORDER_SHOP_CLIENT));
  input.suppliers[0].merchant_protocol.client_path = '/tmp/untrusted.mjs';
  fs.writeFileSync(f.file, JSON.stringify(input));
  assert.throws(() => loadJob(f.file, f.env), /client_path is not accepted/);
});

test('Shop guest jobs require explicit currency and reject amounts below its minor unit', (t) => {
  const f = fixture(t, 'ok', { currency: 'JPY', country: 'JP', budget: 1000, limit: 999.5 });
  assert.throws(() => loadJob(f.file, f.env), /minor-unit precision/);
  const input = JSON.parse(fs.readFileSync(f.file));
  input.items[0].max_unit_price = 999;
  delete input.currency;
  fs.writeFileSync(f.file, JSON.stringify(input));
  assert.throws(() => loadJob(f.file, f.env), /supported currency/);
});

const buy = () => [['search_catalog'], ['create_cart', { variant_id: 'variant-1' }], ['create_checkout']];

for (const [currency, country, limit, price, filter] of [
  ['JPY', 'JP', 500, 425, 499],
  ['KWD', 'KW', 0.5, 425, 499],
]) {
  test(`Shop uses ${currency} minor units for filters, budget and independent readback`, async (t) => {
    const f = fixture(t, 'ok', { currency, country, budget: limit, limit, price });
    const run = await f.run(buy());
    assert.equal(run.status, 'checkout_hold');
    assert.equal(run.cart_verified, true);
    assert.equal(run.handoff_available, true);
    assert.equal(run.readback.currency, currency);
    assert.equal(run.readback.unit_price, price);
    const catalog = f.calls()[1].args.catalog;
    assert.deepEqual(catalog.context, { address_country: country, currency });
    assert.deepEqual(catalog.filters.price, { max: filter });
    const summary = fs.readFileSync(path.join(run.runDir, 'summary.md'), 'utf8');
    assert.ok(summary.includes(currency === 'JPY' ? 'JPY 425 each' : 'KWD 0.425 each'));
  });
}

test('Shop refuses a catalog offer priced in a different currency', async (t) => {
  const f = fixture(t, 'offer_currency_mismatch');
  const run = await f.run(buy());
  assert.equal(run.status, 'no_order');
  assert.deepEqual(f.calls().map((call) => call.name || call.cmd), ['tools', 'search_catalog']);
});

test('Shop blocks checkout if independent cart currency differs', async (t) => {
  const f = fixture(t, 'cart_currency_mismatch');
  const run = await f.run(buy());
  assert.equal(run.status, 'blocked');
  assert.equal(run.cart_verified, false);
  assert.equal(run.handoff_available, false);
  assert.deepEqual(f.calls().map((call) => call.name || call.cmd), ['tools', 'search_catalog', 'create_cart', 'get_cart']);
});

for (const outcome of ['missing_handoff', 'unsafe_handoff', 'malformed_handoff']) {
  test(`Shop reports a verified cart and checkout entry with ${outcome}`, async (t) => {
    const f = fixture(t, outcome);
    const run = await f.run(buy());
    assert.equal(run.status, 'cart_verified');
    assert.equal(run.stage, 'checkout_entry');
    assert.equal(run.cart_verified, true);
    assert.equal(run.handoff_available, false);
    assert.equal(run.checkout_url, undefined);
  });
}
