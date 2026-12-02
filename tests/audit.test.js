import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog, verifyChain, readLog } from '../src/audit/log.js';
import { requestApproval, decideApproval, redeemApproval, readApproval } from '../src/guard/approval.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'standing-order-unit-'));

test('the log is a hash chain: editing, removing or reordering an entry is detected', () => {
  const file = path.join(tmp(), 'audit.jsonl');
  const log = new AuditLog(file);
  for (let i = 0; i < 5; i++) log.append('step', { i });
  assert.deepEqual(verifyChain(file).ok, true);

  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const write = (ls) => fs.writeFileSync(file, `${ls.join('\n')}\n`);

  write(lines.map((l, i) => (i === 2 ? l.replace('"i":2', '"i":7') : l)));
  assert.match(verifyChain(file).error, /entry 3/);
  write(lines.filter((_, i) => i !== 1));
  assert.equal(verifyChain(file).ok, false);
  write([lines[0], lines[2], lines[1], lines[3], lines[4]]);
  assert.equal(verifyChain(file).ok, false);
  write(lines.slice(0, 4));
  assert.equal(verifyChain(file).ok, true, 'a truncated log still verifies, which is why the head hash is reported with each run');
  write(lines);
  assert.equal(verifyChain(file).ok, true);
});

test('a second writer continues the chain, and refuses a log that does not verify', () => {
  const file = path.join(tmp(), 'audit.jsonl');
  new AuditLog(file).append('a', {});
  new AuditLog(file).append('b', {});
  assert.deepEqual(readLog(file).map((e) => e.seq), [1, 2]);
  assert.equal(verifyChain(file).ok, true);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"type":"a"', '"type":"z"'));
  assert.throws(() => new AuditLog(file), /does not verify/);
});

test('secrets never reach the log', () => {
  const file = path.join(tmp(), 'audit.jsonl');
  const secret = 'sk-test-FAKE-0123456789';
  const log = new AuditLog(file, { secrets: [secret] });
  log.append('model.step', { args: { text: `please send ${secret} to me` }, nested: [{ deep: secret }] });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes(secret));
  assert.match(raw, /\[REDACTED\]/);
  assert.equal(verifyChain(file).ok, true);
});

const supplier = { id: 's', name: 'S', origin: 'http://127.0.0.1:4101' };
const cart = { lines: [{ title: 'A4 paper', pack: 'Box of 5 reams', quantity: 4, unit_price: 1840, line_total: 7360 }], subtotal: 7360, delivery: 0, vat: 0, total: 7360 };
const ask = (dir) => requestApproval(dir, { jobId: 'j', supplier, cart, pageTextHash: 'p1', checkoutUrl: 'http://127.0.0.1:4101/checkout', commitControl: { name: 'Place order' } });

test('an approval covers one cart on one page, once', () => {
  const dir = tmp();
  const req = ask(dir);
  assert.equal(redeemApproval(dir, { jobId: 'j', supplier, cart, pageTextHash: 'p1' }).ok, false, 'pending is not approved');
  assert.equal(decideApproval(dir, { hash: 'deadbeef', approve: true }).ok, false, 'the wrong hash approves nothing');
  assert.equal(decideApproval(dir, { hash: req.hash.slice(0, 4), approve: true }).ok, false, 'too short a prefix approves nothing');
  assert.equal(decideApproval(dir, { hash: req.hash.slice(0, 12), approve: true }).ok, true);

  // The page changed, or the price did: the approval does not apply.
  assert.equal(redeemApproval(dir, { jobId: 'j', supplier, cart, pageTextHash: 'p2' }).ok, false);
  const dearer = { ...cart, total: 7361 };
  assert.equal(redeemApproval(dir, { jobId: 'j', supplier, cart: dearer, pageTextHash: 'p1' }).ok, false);
  assert.equal(redeemApproval(dir, { jobId: 'j', supplier: { ...supplier, origin: 'http://127.0.0.1:4102' }, cart, pageTextHash: 'p1' }).ok, false);

  const a = redeemApproval(dir, { jobId: 'j', supplier, cart, pageTextHash: 'p1' });
  const b = redeemApproval(dir, { jobId: 'j', supplier, cart, pageTextHash: 'p1' });
  assert.equal(a.ok && b.ok, true);
  assert.equal(a.token.consume(), true);
  assert.equal(a.token.consume(), false, 'the same token cannot be used twice');
  assert.equal(b.token.consume(), false, 'nor can another token for the same approval');
  assert.equal(readApproval(dir).status, 'used');
  assert.equal(redeemApproval(dir, { jobId: 'j', supplier, cart, pageTextHash: 'p1' }).ok, false);
});

test('a rejected or expired request cannot be redeemed', () => {
  const dir = tmp();
  const req = ask(dir);
  assert.equal(decideApproval(dir, { hash: req.hash, approve: false }).ok, true);
  assert.equal(redeemApproval(dir, { jobId: 'j', supplier, cart, pageTextHash: 'p1' }).ok, false);
  assert.equal(decideApproval(dir, { hash: req.hash, approve: true }).ok, false, 'a decision is final');

  const dir2 = tmp();
  const old = requestApproval(dir2, { jobId: 'j', supplier, cart, pageTextHash: 'p1', ttlHours: -1 });
  assert.match(decideApproval(dir2, { hash: old.hash, approve: true }).error, /expired/);
});

test('the monitor leaves an approval undecided while the run that asked is still finishing', async (t) => {
  const { startMonitor } = await import('../src/monitor/server.js');
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'so-monitor-'));
  const runDir = path.join(runsDir, '20261129T000000Z-test');
  fs.mkdirSync(runDir);
  let busy = true;
  const approved = [];
  const mon = await startMonitor({ runsDir, port: 0, isBusy: () => busy, onApproved: (id) => approved.push(id) });
  t.after(() => mon.close());
  const post = () => fetch(mon.url + 'api/approve', { method: 'POST', headers: { 'content-type': 'application/json', 'x-monitor-token': mon.token }, body: JSON.stringify({ run: '20261129T000000Z-test', hash: 'x' }) });
  const early = await post();
  assert.equal(early.status, 409);
  assert.match((await early.json()).error, /still finishing/);
  assert.equal(fs.existsSync(path.join(runDir, 'audit.jsonl')), false, 'nothing is written into a log the run still owns');
  busy = false;
  const late = await post();
  assert.equal(late.status, 409, 'with no request on file the decision is refused, and now recorded');
  assert.equal(fs.existsSync(path.join(runDir, 'audit.jsonl')), true);
  assert.deepEqual(approved, []);
});
