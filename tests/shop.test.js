import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadJob } from '../src/job.js';
import { runJob } from '../src/agent/workflow.js';
import { placeOrder } from '../src/agent/place.js';
import { events } from './helpers.js';

function fixture(t, outcome = 'ok') {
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
    const line = { quantity: 1, item: { id: 'variant-1', title: 'Desk ruler', price: 425 },
      totals: [{ type: 'total', amount: 425 }] };
    if (cmd === 'tools') emit({ tools: ['search_catalog', 'create_cart', 'get_cart', 'create_checkout', 'complete_checkout', 'submit_payment'].map(mcp_tool => ({ mcp_tool })) });
    else if (${JSON.stringify(outcome)} === 'denied') {
      console.log(JSON.stringify({ ok: false, error: { code: 'auth_required' } }));
      process.exitCode = 3;
    } else if (name === 'search_catalog') emit({ products: [{ title: 'Desk ruler', variants: [{
      id: 'variant-1', title: 'Green', seller: { url: 'https://fixture.invalid', domain: 'merchant.fixture.invalid' },
      price: { currency: 'GBP', amount: ${outcome === 'over_limit' ? 1000 : 425} }, availability: { available: true }
    }] }] });
    else if (name === 'create_cart') emit({ id: 'cart-1' });
    else if (name === 'get_cart') emit({ id: 'cart-1', currency: 'GBP', line_items: [line] });
    else if (name === 'create_checkout') emit({ id: 'checkout-1', continue_url: 'https://checkout.fixture.invalid/checkout/1' });
    else process.exitCode = 99;
  `);
  const file = path.join(dir, 'job.json');
  fs.writeFileSync(file, JSON.stringify({
    id: 'guest-fixture', budget: 10,
    suppliers: [{ id: 'fixture', origin: 'https://fixture.invalid',
      merchant_protocol: { transport: 'shop_cli', client_path: executable, country: 'GB', allow_checkout_entry: true } }],
    items: [{ id: 'ruler', want: 'Desk ruler', quantity: 1, max_unit_price: 10, unit: 'each' }],
  }));
  return {
    calls: () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse),
    run: (choices) => runJob({
      job: loadJob(file), runsDir: path.join(dir, 'runs'),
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
