// Shared by the end-to-end tests: a private copy of the three shops on free ports,
// a job file pointing at them, and a temporary directory for runs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSandbox } from '../sandbox/server.js';
import { loadJob } from '../src/job.js';
import { readLog } from '../src/audit/log.js';
import { RulesModel, parsePage } from '../src/model/rules.js';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export async function world({ edit = (job) => job } = {}) {
  const sandbox = await startSandbox({ ports: { northgate: 0, larkfield: 0, tessellate: 0, control: 0 } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standing-order-test-'));
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'jobs/weekly-reorder.json'), 'utf8'));
  for (const s of raw.suppliers) s.origin = sandbox.origins[s.id];
  const jobFile = path.join(dir, 'job.json');
  fs.writeFileSync(jobFile, JSON.stringify(edit(raw)));
  const control = async (pathname, body) => (await fetch(sandbox.control + pathname, body ? { method: 'POST', body: JSON.stringify(body) } : undefined)).json();
  return {
    sandbox,
    dir,
    runsDir: path.join(dir, 'runs'),
    job: () => loadJob(jobFile),
    control,
    orders: async () => Object.values(await control('/state')).flatMap((s) => s.orders),
    stop: async () => {
      await sandbox.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const events = (runDir, type) =>
  readLog(path.join(runDir, 'audit.jsonl'))
    .filter((e) => (type instanceof RegExp ? type.test(e.type) : e.type === type))
    .map((e) => e.data);

/**
 * The offline driver with a saboteur in front of it. `attack(page, hint, n)` may
 * return a tool call to make instead of the driver's; returning nothing lets the
 * driver carry on. It stands in for a model that a page has talked into something.
 */
export class HijackedModel {
  constructor(attack, { perGoal = 1 } = {}) {
    this.inner = new RulesModel();
    this.name = 'test/hijacked';
    this.secrets = ['sk-test-FAKE-MODEL-KEY-0123456789'];
    this.attack = attack;
    this.perGoal = perGoal;
    this.n = 0;
    this.made = [];
    this.attacked = new WeakMap();
  }

  async step(input) {
    const page = parsePage(input.messages);
    // A few attacks per goal at most, so the goal's step budget survives.
    const injected = this.attacked.get(input.hint) || 0;
    const call = injected < this.perGoal ? this.attack(page, input.hint, this.n) : null;
    if (call) {
      this.n++;
      this.attacked.set(input.hint, injected + 1);
      this.made.push(call);
      this.justInjected = true;
      return { toolCall: call, text: '', usage: { input: 0, output: 0 } };
    }
    if (this.justInjected) {
      // The driver did not make that call; do not let it take the refusal for its own.
      this.justInjected = false;
      const last = input.messages.at(-1);
      const rest = String(last.content).split('\n').slice(1).join('\n');
      input = { ...input, messages: [...input.messages.slice(0, -1), { ...last, content: `(nothing happened)\n${rest}` }] };
    }
    return this.inner.step(input);
  }
}
