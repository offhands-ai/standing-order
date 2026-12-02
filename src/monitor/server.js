// The monitor: a page on localhost that shows the run as it happens (each goal, and
// inside it every step, gate decision and result; cost; the browser's view; the
// written report) and carries the three buttons a person needs: Kill, Approve, Reject.
//
// It reads the same files the agent writes, so it shows any run, live or finished.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe } from '../agent/summary.js';
import { readApproval } from '../guard/approval.js';
import { latched, setLatch, clearLatch } from '../kill.js';
import { latestRun, decide } from '../agent/place.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, 'page.html');
const FONTS = { 'sans-400': 'ibm-plex-sans-400.woff2', 'sans-500': 'ibm-plex-sans-500.woff2', 'sans-600': 'ibm-plex-sans-600.woff2', 'mono-400': 'ibm-plex-mono-400.woff2' };
const safeId = (id) => (/^[\w.-]+$/.test(id || '') ? id : null);

const cls = (type) => {
  if (type === 'gate.deny' || type.startsWith('kill.') || type === 'cart.rejected' || type === 'place.refused') return 'deny';
  if (type.startsWith('flag.') || type === 'offer.ungrounded' || type === 'offer.rejected') return 'flag';
  if (type === 'gate.allow') return 'allow';
  if (type === 'model.step') return 'model';
  if (type === 'supplier.access_denied' || type === 'supplier.page_unobservable') return 'deny';
  if (type.startsWith('goal.') || type.startsWith('run.') || type.startsWith('approval.') || type.startsWith('place.') || type === 'compare.result') return 'head';
  return '';
};

/**
 * @param {object} o
 * @param {string} o.runsDir
 * @param {(runId: string) => void} [o.onApproved]  called after a person approves in the page
 * @param {() => void} [o.onTrigger]               called when a person starts a run from the page
 * @param {() => boolean} [o.isBusy]               whether a run or placement is in progress
 */
export function startMonitor({ runsDir, port = 4180, onApproved, onTrigger, isBusy = () => false }) {
  const token = crypto.randomBytes(16).toString('hex');
  const json = (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const readJson = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  };

  const server = http.createServer(async (req, res) => {
    // Only this machine, only by its loopback name: a web page elsewhere cannot drive the buttons.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) return json(res, 403, { error: 'forbidden' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(PAGE, 'utf8').replace('__TOKEN__', token));
    }
    if (req.method === 'GET' && p === '/api/state') {
      const id = safeId(url.searchParams.get('run')) || latestRun(runsDir);
      const dir = id && path.join(runsDir, id);
      return json(res, 200, {
        run: id ? readJson(path.join(dir, 'run.json')) : null,
        approval: id ? readApproval(dir) : null,
        latched: latched(runsDir),
        runs: fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((d) => fs.existsSync(path.join(runsDir, d, 'run.json'))).sort().reverse().slice(0, 20) : [],
        canTrigger: !!onTrigger,
        busy: isBusy(),
      });
    }
    if (req.method === 'GET' && p === '/font') {
      const name = FONTS[url.searchParams.get('name')];
      if (!name) return json(res, 404, { error: 'no font' });
      res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'max-age=86400' });
      return res.end(fs.readFileSync(path.join(HERE, 'fonts', name)));
    }
    if (req.method === 'GET' && p === '/summary') {
      const id = safeId(url.searchParams.get('run'));
      const file = id && path.join(runsDir, id, 'summary.md');
      if (!file || !fs.existsSync(file)) return json(res, 404, { error: 'no summary' });
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(file));
    }
    if (req.method === 'GET' && p === '/shot') {
      const id = safeId(url.searchParams.get('run'));
      const name = { live: 'live.jpg', checkout: 'checkout.png', confirmation: 'confirmation.png' }[url.searchParams.get('name')];
      const file = id && name && path.join(runsDir, id, name);
      if (!file || !fs.existsSync(file)) return json(res, 404, { error: 'no image' });
      res.writeHead(200, { 'content-type': name.endsWith('.png') ? 'image/png' : 'image/jpeg', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(file));
    }
    if (req.method === 'GET' && p === '/events') {
      const id = safeId(url.searchParams.get('run'));
      if (!id) return json(res, 400, { error: 'run?' });
      const file = path.join(runsDir, id, 'audit.jsonl');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      let offset = 0;
      let rest = '';
      const pump = () => {
        let size = 0;
        try {
          size = fs.statSync(file).size;
        } catch {
          return;
        }
        if (size <= offset) return;
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        fs.closeSync(fd);
        offset = size;
        const lines = (rest + buf.toString('utf8')).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          const e = JSON.parse(line);
          res.write(`data: ${JSON.stringify({ seq: e.seq, ts: e.ts, type: e.type, cls: cls(e.type), line: describe(e), d: e.data, hash: e.hash.slice(0, 10) })}\n\n`);
        }
      };
      pump();
      const timer = setInterval(pump, 250);
      req.on('close', () => clearInterval(timer));
      return undefined;
    }

    if (req.method === 'POST') {
      if (req.headers['x-monitor-token'] !== token) return json(res, 403, { error: 'bad token' });
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'bad json' });
      }
      if (p === '/api/kill') {
        // The file is the switch: every running agent process watches for it.
        setLatch(runsDir, 'the monitor Kill button');
        return json(res, 200, { ok: true });
      }
      if (p === '/api/resume') {
        clearLatch(runsDir);
        return json(res, 200, { ok: true });
      }
      if (p === '/api/trigger' && onTrigger) {
        if (latched(runsDir)) return json(res, 409, { error: 'Clear the kill latch before starting a run.' });
        if (isBusy()) return json(res, 409, { error: 'A run or placement is still in progress.' });
        onTrigger();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/approve' || p === '/api/reject') {
        const id = safeId(body.run);
        if (!id) return json(res, 400, { error: 'run?' });
        const approve = p === '/api/approve';
        // The run that asked is still closing its browsers and has its last log entry to write.
        if (isBusy()) return json(res, 409, { error: 'The run is still finishing. Decide again in a moment.' });
        const out = decide(path.join(runsDir, id), { hash: String(body.hash || ''), approve, by: 'a person at the monitor' });
        if (out.ok && approve && onApproved) onApproved(id);
        return json(res, out.ok ? 200 : 409, out.ok ? { ok: true, status: out.record.status } : out);
      }
    }
    return json(res, 404, { error: 'not found' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject).listen(port, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}/`, token, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
    });
  });
}
