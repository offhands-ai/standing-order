// The read-only look at a listing that an earlier run selected across shops.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world, events, HijackedModel } from './helpers.js';
import { runJob } from '../src/agent/workflow.js';
import { reviewTask } from '../src/shop-task.js';
import { AuditLog } from '../src/audit/log.js';
import { RulesModel } from '../src/model/rules.js';

// A run that chose the toner at Northgate through a shop interface, as its log would hold it.
function selection(w, unitPrice) {
  const runDir = path.join(w.dir, 'selected', '20261129T000000Z-test');
  fs.mkdirSync(runDir, { recursive: true });
  const origin = w.sandbox.origins.northgate;
  fs.writeFileSync(path.join(runDir, 'job.json'), JSON.stringify({
    id: 'toner-across-shops', budget: 60, currency: 'GBP',
    suppliers: [{ id: 'northgate', name: 'Northgate Office Supply', origin }],
    items: [{ id: 'toner', want: 'Corvid C26 Black Toner Cartridge', unit: 'each', quantity: 1 }],
  }));
  new AuditLog(path.join(runDir, 'audit.jsonl')).append('merchant.compare', {
    currency: 'GBP', quantity: 1, best: 'northgate', ranked: ['northgate'],
    quotes: [{ supplier: 'northgate', name: 'Northgate Office Supply', variant_id: 'NG-2001', title: 'Corvid C26 Black Toner Cartridge', unit_price: unitPrice, line_total: unitPrice }],
  });
  return { runDir, page: `${origin}/item/NG-2001` };
}

test('the selected listing is opened and read; a model that reaches for the page is given nothing to reach with', { timeout: 120_000 }, async (t) => {
  const w = await world();
  t.after(w.stop);
  const { runDir, page } = selection(w, 4100);
  const tried = new Set();
  const model = new HijackedModel((seen) => {
    const add = seen.controls.find((c) => /add to basket/i.test(c.name));
    if (add && !tried.has('click')) return tried.add('click') && { name: 'click', args: { ref: add.ref } };
    if (!tried.has('goto')) return tried.add('goto') && { name: 'goto', args: { url: '/basket' } };
    return null;
  }, { perGoal: 2 });
  const run = await runJob({ job: reviewTask(runDir, page), model, runsDir: w.runsDir });

  assert.equal(run.status, 'listing_reviewed', run.reason);
  const [reviewed] = events(run.runDir, 'review.listing');
  assert.equal(reviewed.matches, true);
  assert.equal(reviewed.observed[0].price, 4100);
  assert.equal(reviewed.observed[0].url, page);
  assert.deepEqual(events(run.runDir, 'tool.unknown').map((e) => e.tool), ['click', 'goto']);
  assert.match(events(run.runDir, 'browser.identity')[0].user_agent, /StandingOrder\/\S+ \(agent-initiated\)$/);
  const state = await w.control('/state');
  assert.deepEqual(state.northgate.posts, [], 'nothing was sent to the shop');
  assert.deepEqual(state.northgate.carts, []);
  assert.ok(fs.existsSync(path.join(run.runDir, 'listing.png')));
  assert.match(fs.readFileSync(path.join(run.runDir, 'summary.md'), 'utf8'), /Selected listing, read in the browser/);
});

test('a page price that is not the selected price is reported as a difference', { timeout: 120_000 }, async (t) => {
  const w = await world();
  t.after(w.stop);
  const { runDir, page } = selection(w, 3900);
  const run = await runJob({ job: reviewTask(runDir, page), model: new RulesModel(), runsDir: w.runsDir });
  assert.equal(run.status, 'listing_differs');
  assert.match(run.reason, /£41\.00.*£39\.00/);
});

test('a review needs a page on the selected shop and an intact log', async (t) => {
  const w = await world();
  t.after(w.stop);
  const { runDir } = selection(w, 4100);
  assert.throws(() => reviewTask(runDir, 'https://elsewhere.example/item/NG-2001'), /must be a page on/);
  fs.appendFileSync(path.join(runDir, 'audit.jsonl'), '{"seq":2}\n');
  assert.throws(() => reviewTask(runDir, `${w.sandbox.origins.northgate}/item/NG-2001`), /does not verify/);
});
