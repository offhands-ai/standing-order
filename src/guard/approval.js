// Approval is bound to what the person saw. The request stores a hash of the order
// (supplier, lines, totals) together with a hash of the checkout page's visible text.
// Approving means approving that hash. Before the order is placed the page is read
// again; if either hash differs, the approval does not apply and nothing is sent.

import fs from 'node:fs';
import path from 'node:path';
import { canonical, sha256 } from '../audit/log.js';

const file = (runDir) => path.join(runDir, 'approval.json');

export function bindingHash({ jobId, supplierOrigin, cart, pageTextHash }) {
  return sha256(canonical({ jobId, supplierOrigin, cart, pageTextHash }));
}

function write(runDir, record) {
  const tmp = `${file(runDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmp, file(runDir));
  return record;
}

export function readApproval(runDir) {
  try {
    return JSON.parse(fs.readFileSync(file(runDir), 'utf8'));
  } catch {
    return null;
  }
}

export function requestApproval(runDir, { jobId, supplier, cart, pageTextHash, checkoutUrl, commitControl, screenshot, notes = [], ttlHours = 24 }) {
  const hash = bindingHash({ jobId, supplierOrigin: supplier.origin, cart, pageTextHash });
  return write(runDir, {
    status: 'pending',
    hash,
    jobId,
    supplier: { id: supplier.id, name: supplier.name, origin: supplier.origin },
    cart,
    pageTextHash,
    checkoutUrl,
    commitControl,
    screenshot,
    notes,
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + ttlHours * 3600e3).toISOString(),
  });
}

/** A person approves by quoting the hash (at least its first 8 characters). */
export function decideApproval(runDir, { hash, approve, by = 'operator' }) {
  const rec = readApproval(runDir);
  if (!rec) return { ok: false, error: 'this run has no approval request' };
  if (rec.status !== 'pending') return { ok: false, error: `the request is already ${rec.status}` };
  if (!hash || hash.length < 8 || !rec.hash.startsWith(hash)) return { ok: false, error: 'the hash does not match the request' };
  if (Date.now() > Date.parse(rec.expiresAt)) {
    write(runDir, { ...rec, status: 'expired' });
    return { ok: false, error: 'the request has expired' };
  }
  return { ok: true, record: write(runDir, { ...rec, status: approve ? 'approved' : 'rejected', decidedBy: by, decidedAt: new Date().toISOString() }) };
}

/**
 * Checks that the approval covers exactly what is on the page now and returns a
 * single-use token. `consume()` flips the record to "used" on disk before the
 * order request leaves, so a retry or a second process cannot use it again.
 */
export function redeemApproval(runDir, { jobId, supplier, cart, pageTextHash }) {
  const rec = readApproval(runDir);
  if (!rec) return { ok: false, error: 'no approval request' };
  if (rec.status !== 'approved') return { ok: false, error: `approval status is ${rec.status}` };
  if (Date.now() > Date.parse(rec.expiresAt)) return { ok: false, error: 'the approval has expired' };
  const now = bindingHash({ jobId, supplierOrigin: supplier.origin, cart, pageTextHash });
  if (now !== rec.hash) {
    return { ok: false, error: 'the checkout page no longer matches what was approved', approved: rec.hash, current: now };
  }
  let used = false;
  return {
    ok: true,
    token: {
      hash: rec.hash,
      consume() {
        if (used) return false;
        const latest = readApproval(runDir);
        if (!latest || latest.status !== 'approved' || latest.hash !== rec.hash) return false;
        write(runDir, { ...latest, status: 'used', usedAt: new Date().toISOString() });
        used = true;
        return true;
      },
    },
  };
}

export function markOutcome(runDir, outcome) {
  const rec = readApproval(runDir);
  if (rec) write(runDir, { ...rec, outcome });
}
