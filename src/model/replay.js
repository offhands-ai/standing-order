// Replays a recorded run: returns the tool calls an earlier run's model made, in
// order, read from that run's log. Against the same starting state this reproduces
// the run without calling a model, and shows where (if anywhere) the pages differ.

import { readLog } from '../audit/log.js';

export class ReplayModel {
  constructor(auditFile) {
    const log = readLog(auditFile);
    this.steps = log.filter((e) => e.type === 'model.step').map((e) => e.data);
    this.name = `replay/${log.find((e) => e.type === 'run.start')?.data.model || 'unknown'}`;
    this.secrets = [];
    this.i = 0;
    this.samePrompt = 0;
    this.diverged = [];
  }

  async step({ promptHash, hint }) {
    const rec = this.steps[this.i++];
    if (!rec) return { toolCall: { name: 'give_up', args: { reason: 'the recording has no more steps' } }, text: '', usage: {} };
    if (rec.prompt_hash === promptHash) this.samePrompt++;
    else this.diverged.push({ step: this.i, goal: hint?.kind, recorded: rec.prompt_hash.slice(0, 12), now: promptHash.slice(0, 12) });
    return { toolCall: rec.tool ? { name: rec.tool, args: rec.args || {} } : null, text: rec.said || '', usage: { input: 0, output: 0 } };
  }

  report() {
    return { recorded_steps: this.steps.length, replayed: this.i, identical_inputs: this.samePrompt, diverged: this.diverged.slice(0, 10) };
  }
}
