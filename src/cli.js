#!/usr/bin/env node
// Command line for Standing Order. `standing-order help` lists the commands.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs as parseOptions } from 'node:util';
import { fileURLToPath } from 'node:url';
import { reviewTask, shopTask } from './shop-task.js';
import { loadJob } from './job.js';
import { createModel } from './model/index.js';
import { ReplayModel } from './model/replay.js';
import { runJob } from './agent/workflow.js';
import { placeOrder, latestRun, decide } from './agent/place.js';
import { summarize, describe } from './agent/summary.js';
import { readApproval } from './guard/approval.js';
import { verifyChain, readLog } from './audit/log.js';
import { KillSwitch, setLatch, clearLatch, latched } from './kill.js';
import { formatMoney, currencyDigits } from './merchant/money.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Reads KEY=value lines from .env. Values already in the environment win. */
function loadEnv(file = path.join(process.cwd(), '.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (value !== '' && process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) rest.push(a);
    else if (a.includes('=')) flags[a.slice(2, a.indexOf('='))] = a.slice(a.indexOf('=') + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') && VALUE_FLAGS.has(a.slice(2))) flags[a.slice(2)] = argv[++i];
    else flags[a.slice(2)] = true;
  }
  return { flags, rest };
}
const VALUE_FLAGS = new Set(['job', 'runs', 'port', 'every', 'from', 'page']);

const HELP = `Standing Order: the weekly supplier reorder, done unattended, stopped at checkout.

  standing-order demo                    start the test shops and monitor, run once
  standing-order shop --site <url> --item <name> --budget <amount> [--currency GBP]
                                         repeat --site / --item. Item options: --qty, --unit, --max-price
                                         public test account: --test-user and --test-password after --site
  standing-order sandbox                 start the three test shops (leave running)
  standing-order run                     one run now: survey, compare, fill a cart, ask for approval
  standing-order watch [--now]           stay up: run on the job's schedule, serve the monitor,
                                         place the order when a person approves
  standing-order monitor                 only the monitor page, for looking at runs
  standing-order approve <hash> [run]    approve the pending order and place it
  standing-order reject <hash> [run]     reject it
  standing-order kill                    stop everything now and latch
  standing-order resume                  clear the kill latch
  standing-order status [run]            what the latest (or given) run did
  standing-order show [run]              the run log, one line per entry
  standing-order verify [run]            check the run log's hash chain
  standing-order replay <run>            run again from the recorded model steps, no model calls
  standing-order review <run> --page <url>
                                         open the listing a run selected across shops and read it;
                                         nothing is clicked, typed or added

<run> is a run id under runs/, or a path such as traces/2026-11-29-gpt-5-mini-weekly-reorder.

Options: --job <file> (default jobs/weekly-reorder.json)   --runs <dir> (default runs)
         --headed (show the browser)   --video   --port <n> (monitor, default 4180)
         --every <minutes> (watch: repeat on an interval instead of the weekly schedule)`;

async function main() {
  loadEnv();
  const [cmd = 'help', ...argv] = process.argv.slice(2);
  const shoppingOptions = ['site', 'item', 'qty', 'unit', 'max-price', 'budget', 'currency', 'test-user', 'test-password'];
  const shop = cmd === 'shop' && parseOptions({
    args: argv,
    tokens: true,
    options: {
      ...Object.fromEntries(shoppingOptions.map((name) => [name, { type: 'string', multiple: true }])),
      runs: { type: 'string' }, headed: { type: 'boolean' }, video: { type: 'boolean' },
    },
  });
  const { flags, rest } = shop ? { flags: shop.values } : parseArgs(argv);
  const runsDir = path.resolve(flags.runs || process.env.RUNS_DIR || 'runs');
  const jobFile = path.resolve(flags.job || process.env.JOB_FILE || path.join(ROOT, 'jobs/weekly-reorder.json'));
  const headless = !flags.headed;
  const log = (line) => console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`);
  const runDirOf = (id) => {
    // A path works too, so the runs kept under traces/ can be shown, verified and replayed.
    if (id && fs.existsSync(path.join(id, 'audit.jsonl'))) return path.resolve(id);
    const run = id && id !== 'latest' ? id : latestRun(runsDir);
    if (!run || !fs.existsSync(path.join(runsDir, run))) throw new Error(run ? `no run ${run} in ${runsDir}` : `no runs in ${runsDir} yet`);
    return path.join(runsDir, run);
  };

  /** One process, one kill switch: Ctrl-C trips it, a second Ctrl-C exits hard. */
  const armed = () => {
    const kill = new KillSwitch({ runsDir });
    let hits = 0;
    process.on('SIGINT', () => {
      if (hits++) process.exit(130);
      console.log('\nCtrl-C: stopping (again to exit immediately)');
      setLatch(runsDir, 'Ctrl-C');
      kill.trip('Ctrl-C');
    });
    process.on('SIGTERM', () => kill.trip('SIGTERM'));
    return kill;
  };

  const once = async (kill, model = createModel(), job = loadJob(jobFile), latchOnInterrupt = true) => {
    const budget = job.suppliers[0].merchant_protocol ? `${job.currency} ${job.budget}` : formatMoney(job.budget * 10 ** currencyDigits(job.currency || 'GBP'), job.currency);
    log(`Run starting. Job ${job.id}, budget ${budget}, model ${model.name}`);
    const out = await runJob({ job, model, runsDir, headless, video: !!flags.video, kill, latchOnInterrupt, log });
    report(out.runDir);
    return out;
  };

  const report = (runDir) => {
    const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    const a = readApproval(runDir);
    console.log(`\nRun ${run.runId}: ${run.status}${run.reason ? ` (${run.reason})` : ''}`);
    if (run.interface) console.log(`Interface ${run.interface}${run.transport ? ` (${run.transport})` : ''} · stage ${run.stage || 'none'}`);
    if (run.cart_verified) console.log(`Verified cart · checkout handoff ${run.handoff_available ? 'available' : 'unavailable'}`);
    if (run.cost) console.log(`Model calls ${run.cost.calls}, about $${run.cost.usd}`);
    for (const c of run.comparison || []) console.log(`  ${c.supplier.padEnd(26)} ${c.eligible ? formatMoney(c.estimate, run.currency) : c.status || 'cannot fill'}${c.reasons?.length ? `  (${c.reasons.join('; ')})` : ''}`);
    if (!a && run.readback?.lines) {
      for (const line of run.readback.lines) {
        console.log(`  ${line.quantity} x ${line.title} (${line.pack}) — ${formatMoney(line.line_total, run.readback.currency)}`);
      }
    }
    if (a) {
      console.log(`\nOrder at ${a.supplier.name}: ${a.status}${a.outcome ? ` -> ${a.outcome.status}: ${a.outcome.detail}` : ''}`);
      for (const l of a.cart.lines) console.log(`  ${String(l.quantity).padStart(3)} x ${l.title} (${l.pack}) ${formatMoney(l.unit_price, a.cart.currency)} = ${formatMoney(l.line_total, a.cart.currency)}`);
      console.log(`  subtotal ${formatMoney(a.cart.subtotal, a.cart.currency)}, delivery ${formatMoney(a.cart.delivery, a.cart.currency)}, VAT added ${formatMoney(a.cart.vat, a.cart.currency)}, total ${formatMoney(a.cart.total, a.cart.currency)}`);
      for (const n of a.notes || []) console.log(`  note: ${n}`);
      if (a.status === 'pending') console.log(`\nTo place it:  standing-order approve ${a.hash.slice(0, 12)}\nTo decline:   standing-order reject ${a.hash.slice(0, 12)}`);
    }
    console.log(`Summary: ${path.join(runDir, 'summary.md')}`);
  };

  const runExitCode = (status) => ['awaiting_approval', 'checkout_hold', 'cart_verified', 'account_required', 'order_control_blocked', 'no_order', 'listing_reviewed', 'listing_differs'].includes(status) ? 0 : 1;

  switch (cmd) {
    case 'help':
    case '--help':
      console.log(HELP);
      return 0;

    case 'sandbox': {
      const { startSandbox } = await import('../sandbox/server.js');
      await startSandbox({ quiet: false });
      console.log('Sandbox running. Ctrl-C to stop.');
      return new Promise(() => {});
    }

    case 'shop': {
      const job = shopTask(shop.tokens.filter((token) => shoppingOptions.includes(token.name)));
      const out = await once(armed(), createModel(), job);
      return runExitCode(out.status);
    }

    case 'review': {
      if (!rest[0] || typeof flags.page !== 'string') throw new Error('usage: standing-order review <run> --page <url>');
      const out = await once(armed(), createModel(), reviewTask(runDirOf(rest[0]), flags.page));
      return runExitCode(out.status);
    }

    case 'demo': {
      const { startSandbox } = await import('../sandbox/server.js');
      const { startMonitor } = await import('./monitor/server.js');
      const job = { ...loadJob(jobFile), stop_only: true };
      const model = createModel();
      const kill = new KillSwitch({ runsDir });
      let finish;
      let stopping = false;
      const stopped = new Promise((resolve) => { finish = resolve; });
      const stop = () => {
        stopping = true;
        if (busy) kill.trip('demo shutdown');
        finish();
      };
      let busy = false;
      let sandbox;
      let monitor;
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        sandbox = await startSandbox({ quiet: false });
        monitor = await startMonitor({ runsDir, port: Number(flags.port || process.env.MONITOR_PORT || 4180), isBusy: () => busy });
        console.log(`Monitor: ${monitor.url} (Ctrl-C to stop)`);
        if (stopping) return 130;
        busy = true;
        if (!flags.job && !process.env.JOB_FILE) {
          for (const supplier of job.suppliers) {
            supplier.origin = sandbox.origins[supplier.id] || supplier.origin;
          }
        }
        const out = await once(kill, model, job, false);
        busy = false;
        if (out.status !== 'error') await stopped;
        return stopping ? 130 : runExitCode(out.status);
      } finally {
        await Promise.all([monitor?.close(), sandbox?.stop()]);
        kill.dispose();
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    }

    case 'run': {
      const out = await once(armed());
      return runExitCode(out.status);
    }

    case 'monitor':
    case 'watch': {
      const { startMonitor } = await import('./monitor/server.js');
      const watching = cmd === 'watch';
      let busy = false;
      const guarded = async (what, fn) => {
        if (busy) return log(`${what}: skipped, something is already running`);
        busy = true;
        // A fresh switch each time: the previous one stays tripped once used.
        const kill = new KillSwitch({ runsDir });
        current = kill;
        try {
          await fn(kill);
        } catch (err) {
          log(`${what}: ${err.message}`);
        } finally {
          kill.dispose();
          busy = false;
        }
        return undefined;
      };
      let current = null;
      const mon = await startMonitor({
        runsDir,
        port: Number(flags.port || process.env.MONITOR_PORT || 4180),
        isBusy: () => busy,
        onTrigger: watching ? () => guarded('run', (kill) => once(kill)) : undefined,
        onApproved: (id) => guarded('place', (kill) => placeOrder({ runDir: path.join(runsDir, id), runsDir, headless, kill, log })),
      });
      console.log(`Monitor: ${mon.url}`);
      let hits = 0;
      process.on('SIGINT', () => {
        if (hits++ || !busy) process.exit(130);
        console.log('\nCtrl-C: stopping the run (again to exit)');
        setLatch(runsDir, 'Ctrl-C');
        current?.trip('Ctrl-C');
      });
      if (!watching) return new Promise(() => {});
      if (flags.now) guarded('run', (kill) => once(kill));
      const job = loadJob(jobFile);
      const every = Number(flags.every || 0);
      let next = every ? Date.now() + every * 60e3 : nextSlot(job.schedule);
      log(`Next scheduled run: ${new Date(next).toString()}`);
      setInterval(() => {
        if (Date.now() < next) return;
        next = every ? Date.now() + every * 60e3 : nextSlot(job.schedule);
        guarded('scheduled run', (kill) => once(kill)).then(() => log(`Next scheduled run: ${new Date(next).toString()}`));
      }, 1000);
      return new Promise(() => {});
    }

    case 'approve':
    case 'reject': {
      const [hash, id] = rest;
      if (!hash) throw new Error(`usage: standing-order ${cmd} <hash> [run]`);
      const runDir = runDirOf(id);
      const out = decide(runDir, { hash, approve: cmd === 'approve', by: `${process.env.USER || 'operator'} at the command line` });
      if (!out.ok) {
        console.error(`Not ${cmd === 'approve' ? 'approved' : 'rejected'}: ${out.error}`);
        return 1;
      }
      if (cmd === 'reject') {
        console.log('Rejected. Nothing was ordered.');
        return 0;
      }
      const outcome = await placeOrder({ runDir, runsDir, headless, kill: armed(), log });
      return outcome.status === 'placed' ? 0 : 1;
    }

    case 'kill':
      setLatch(runsDir, `${process.env.USER || 'operator'} at the command line`);
      console.log(`Kill latch set (${path.join(runsDir, 'KILL')}). Running agents stop within a moment; nothing starts until "standing-order resume".`);
      return 0;

    case 'resume':
      clearLatch(runsDir);
      console.log('Kill latch cleared.');
      return 0;

    case 'status':
      if (latched(runsDir)) console.log('KILL LATCH IS SET.');
      report(runDirOf(rest[0]));
      return 0;

    case 'show': {
      const runDir = runDirOf(rest[0]);
      for (const e of readLog(path.join(runDir, 'audit.jsonl'))) console.log(`${String(e.seq).padStart(4)} ${e.ts.slice(11, 23)} ${describe(e)}`);
      return 0;
    }

    case 'verify': {
      const runDir = runDirOf(rest[0]);
      const v = verifyChain(path.join(runDir, 'audit.jsonl'));
      console.log(v.ok ? `OK: ${v.entries} entries, head ${v.head}` : `FAILED: ${v.error}`);
      return v.ok ? 0 : 1;
    }

    case 'replay': {
      const from = runDirOf(rest[0]);
      const model = new ReplayModel(path.join(from, 'audit.jsonl'));
      const job = loadJob(path.join(from, 'job.json'));
      if (job.suppliers.some((supplier) => supplier.merchant_protocol)) throw new Error('merchant guest runs cannot be replayed against a live cart service');
      log(`Replaying ${path.basename(from)} (${model.steps.length} recorded model steps). The shops must be in the state they were in when it started.`);
      const out = await runJob({ job, model, runsDir, headless, video: !!flags.video, kill: armed(), log });
      const r = model.report();
      const then = summarize(from);
      const now = summarize(out.runDir);
      const cart = (s) => JSON.stringify(s.log.filter((e) => e.type === 'cart.verified').map((e) => e.data.cart));
      console.log(`\nReplay ${out.runId}: ${out.status} (recorded run: ${then.end?.status})`);
      console.log(`Steps replayed ${r.replayed}/${r.recorded_steps}; the model would have been given identical input at ${r.identical_inputs} of them.`);
      for (const d of r.diverged) console.log(`  step ${d.step} (${d.goal}): input differs from the recording`);
      console.log(`Verified cart identical to the recording: ${cart(then) === cart(now) ? 'yes' : 'NO'}`);
      console.log(`Approval hash identical: ${then.approval && now.approval ? (then.approval.hash === now.approval.hash ? 'yes' : 'NO') : 'n/a'}`);
      return out.status === then.end?.status && cart(then) === cart(now) ? 0 : 1;
    }

    default:
      console.error(`Unknown command "${cmd}".\n\n${HELP}`);
      return 2;
  }
}

/** The next time the job's weekly slot comes round, in local time. */
function nextSlot(schedule, from = new Date()) {
  if (!schedule) return Infinity;
  const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(String(schedule.weekday).toLowerCase().slice(0, 3));
  const [h, m] = String(schedule.time || '07:00').split(':').map(Number);
  const t = new Date(from);
  t.setHours(h, m, 0, 0);
  while (t <= from || (day >= 0 && t.getDay() !== day)) t.setDate(t.getDate() + 1);
  return t.getTime();
}

main().then(
  (code) => process.exit(code ?? 0),
  (err) => {
    console.error(err.message);
    process.exit(1);
  },
);
