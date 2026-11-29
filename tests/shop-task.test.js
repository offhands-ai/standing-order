import test from 'node:test';
import assert from 'node:assert/strict';
import { shopTask } from '../src/shop-task.js';
import { publicSupplier } from '../src/job.js';
import { SHOPS } from '../sandbox/shops.js';
import { decide } from '../src/guard/policy.js';

const task = (...pairs) => shopTask(pairs.map(([name, value]) => ({ name, value })));

test('ad-hoc shopping keeps constraints and the test account scoped to their entries', () => {
  const job = task(
    ['site', 'https://first.example/shop'],
    ['test-user', 'published-user'], ['test-password', 'published-password'],
    ['site', 'https://second.example/'],
    ['item', 'Apples'], ['qty', '3'], ['unit', 'bag'], ['max-price', '5'],
    ['item', 'Oranges'], ['budget', '30'], ['currency', 'usd'],
  );
  const [first, second] = job.suppliers;
  assert.equal(job.stop_only, true);
  assert.equal(job.currency, 'USD');
  assert.equal(first.start_url, 'https://first.example/shop');
  assert.equal(first.credentials.password, 'published-password');
  assert.equal(second.credentials.password, '');
  assert.doesNotMatch(JSON.stringify(job), /published-/);
  assert.deepEqual(job.items.map(({ quantity, unit, max_unit_price }) => [quantity, unit, max_unit_price]), [
    [3, 'bag', 5], [1, 'each', undefined],
  ]);
});

test('unknown storefronts have no write access through the ad-hoc gate', () => {
  const job = task(['site', 'https://shop.example/'], ['item', 'Apples'], ['budget', '30']);
  const ctx = { supplier: publicSupplier(job.suppliers[0]) };
  const request = { kind: 'request', url: 'https://shop.example/api/unknown' };
  assert.equal(decide({ ...request, method: 'GET' }, ctx).allow, true);
  assert.equal(decide({ ...request, method: 'POST' }, ctx).rule, 'R4');
  assert.equal(decide({ kind: 'click', element: { name: 'Place order' } }, ctx).rule, 'C3');
});


test('an ad-hoc task for a built-in shop keeps its local test account', () => {
  const job = task(['site', `http://127.0.0.1:${SHOPS.northgate.port}/`], ['item', 'Apples'], ['budget', '30']);
  assert.ok(job.suppliers[0].credentials.username);
  assert.ok(job.suppliers[0].credentials.password);
});
