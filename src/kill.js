// The kill switch. One trip stops the run: the model request in flight is aborted,
// the browser context is closed (which cancels in-flight navigations and requests),
// and every later action is refused by the gate.
//
// It can be tripped four ways: Ctrl-C, `standing-order kill`, the button on the
// monitor page, or by creating the KILL file by hand.

import fs from 'node:fs';
import path from 'node:path';

export const killFile = (runsDir) => path.join(runsDir, 'KILL');

export class KillSwitch {
  constructor({ runsDir, pollMs = 100 } = {}) {
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.tripped = null;
    this.handlers = [];
    this.file = runsDir ? killFile(runsDir) : null;
    if (this.file) {
      this.timer = setInterval(() => {
        if (!this.tripped && fs.existsSync(this.file)) {
          let by = 'kill file';
          try {
            by = fs.readFileSync(this.file, 'utf8').trim() || by;
          } catch {
            /* the file's presence is enough */
          }
          this.trip(by);
        }
      }, pollMs);
      this.timer.unref();
    }
  }

  /** Register cleanup that must run the moment the switch trips. */
  onTrip(fn) {
    this.handlers.push(fn);
  }

  trip(by = 'unknown') {
    if (this.tripped) return;
    this.tripped = { by, at: new Date().toISOString() };
    this.controller.abort(new KilledError(by));
    for (const fn of this.handlers) {
      try {
        Promise.resolve(fn(this.tripped)).catch(() => {});
      } catch {
        /* keep stopping the rest */
      }
    }
  }

  throwIfTripped() {
    if (this.tripped) throw new KilledError(this.tripped.by);
  }

  dispose() {
    clearInterval(this.timer);
  }
}

export class KilledError extends Error {
  constructor(by) {
    super(`killed by ${by}`);
    this.name = 'KilledError';
    this.by = by;
  }
}

/** The latch survives the process: no new run starts while it is set. */
export function setLatch(runsDir, by) {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(killFile(runsDir), `${by}\n`);
}
export function clearLatch(runsDir) {
  fs.rmSync(killFile(runsDir), { force: true });
}
export function latched(runsDir) {
  return fs.existsSync(killFile(runsDir));
}
