// Append-only, hash-chained run log. One JSON object per line.
// Each entry carries the hash of the previous one, so an edit or a missing line
// shows up when the chain is verified.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** JSON with sorted keys, so the same value always hashes the same way. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const GENESIS = '0'.repeat(64);

export class AuditLog {
  /** @param {string} file path of the .jsonl file */
  constructor(file, { secrets = [] } = {}) {
    this.file = file;
    this.secrets = secrets.filter((s) => typeof s === 'string' && s.length >= 6);
    this.listeners = new Set();
    this.seq = 0;
    this.prev = GENESIS;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      // Continue an existing chain (the approval and placement steps append to the run's log).
      const check = verifyChain(file);
      if (!check.ok) throw new Error(`audit log ${file} does not verify: ${check.error}`);
      this.seq = check.entries;
      this.prev = check.head;
    }
  }

  /** Secrets never reach the log, whatever a caller passes in. */
  redact(value) {
    if (!this.secrets.length) return value;
    let text = JSON.stringify(value);
    for (const s of this.secrets) text = text.split(JSON.stringify(s).slice(1, -1)).join('[REDACTED]');
    return JSON.parse(text);
  }

  append(type, data = {}) {
    const body = { seq: ++this.seq, ts: new Date().toISOString(), type, data: this.redact(data) };
    const entry = { ...body, prev: this.prev, hash: sha256(this.prev + canonical(body)) };
    fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
    this.prev = entry.hash;
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        /* a broken viewer must not stop the run */
      }
    }
    return entry;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export function readLog(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Recompute every hash. Returns { ok, entries, head } or { ok: false, error }. */
export function verifyChain(file) {
  let prev = GENESIS;
  let n = 0;
  let entries;
  try {
    entries = readLog(file);
  } catch (err) {
    return { ok: false, error: `unreadable: ${err.message}` };
  }
  for (const e of entries) {
    n++;
    const { prev: p, hash, ...body } = e;
    if (body.seq !== n) return { ok: false, error: `entry ${n}: sequence number is ${body.seq}` };
    if (p !== prev) return { ok: false, error: `entry ${n}: does not follow the previous entry` };
    if (sha256(prev + canonical(body)) !== hash) return { ok: false, error: `entry ${n}: content does not match its hash` };
    prev = hash;
  }
  return { ok: true, entries: n, head: prev };
}
