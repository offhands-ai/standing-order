# Standing Order

A browser agent that does the weekly supplier reorder on its own, and stops at checkout.

Every Monday it signs in to the suppliers' web shops, finds the items on the list, works out
pack sizes and VAT, ranks suppliers by the estimated cost of the whole list before delivery,
then fills the chosen cart and goes to the last page before payment. Then it stops and asks. A person sees the
exact cart and total and approves or rejects it; an approved order is placed once and checked
against the shop's order list.

Entered in the **Browser Agent** track of the Agentware AI Agent Hackathon 2026.

- [AGENT.md](AGENT.md): how it works, what the model does and does not do, failure handling
- [SAFETY.md](SAFETY.md): the guardrails, approval, monitor, kill switch, run log, and limits
- [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md): all 20 Trap Pack files, with traces
- [traces/](traces/): the log of a complete run with a real model, which you can verify and replay

## Run it (about five minutes, no account needed)

You need Node 20 or newer. The local demo needs no key, account or payment card: the shops
are three local test shops that come with the project, and without a model key the agent
uses its offline driver.

```bash
git clone <this repository> && cd standing-order
npm install
npm run setup          # downloads Chromium for Playwright (once)
cp .env.example .env   # every value is optional
```

If you already have Google Chrome installed you can skip `npm run setup` and put
`BROWSER_CHANNEL=chrome` in `.env`.

Terminal 1, the three shops (leave running):

```bash
npm run sandbox
```

Terminal 2, the agent:

```bash
npm run watch -- --now
```

Open <http://127.0.0.1:4180>. That page is the live monitor: the current step, each tool
call, logged gate decisions, pages flagged for hidden text, and the cost so far. `--now`
triggers one run immediately; without it the agent waits for the schedule in the job file
(Monday 07:00 in the machine’s local time zone).

1. Watch the run. With the offline driver it takes under a minute. It ends at
   **awaiting approval**, with the cart, the totals, the reasons for the choice and a
   screenshot of the checkout page.
2. Press **Approve and place this order**. The agent reopens checkout, checks that the cart
   and the page are still the ones approved, sends the order request once and reads the order
   list to confirm.
3. Once placement finishes, press **Run now**, then press **KILL** while the run is active.
   The agent aborts active model and browser work. The log records the stop, and the latch
   blocks new runs and placement until you press **Clear kill latch**.

The same from the command line. Stop the watch process before running these commands:

```bash
npx standing-order run            # one run, then stop at approval
npx standing-order status         # what it did and the approval hash
npx standing-order approve <hash> # place that exact cart
npx standing-order kill           # stop everything and latch
npx standing-order resume
```

To put the shops back as they were: `curl -X POST http://127.0.0.1:4100/reset`.

### With a real model

Put your own `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` in `.env` and run the same commands.
The defaults are `gpt-5-mini` and `claude-haiku-4-5`. A full run with `gpt-5-mini` is about
90 model calls, takes five to six minutes and cost us about $0.06 (the recorded run below:
87 calls, 5 min 30 s, $0.0545). The offline driver is a
hand-written script for the three test shops; it exists so that the tests are repeatable and
the flow can be seen without a key. It goes through the same gate, checks and log.

### The recorded run

`traces/2026-11-29-gpt-5-mini-weekly-reorder/` is one complete run with `gpt-5-mini`: the
trigger, the survey of three shops, the comparison, the cart, the approval and the placed
order. You can verify the complete log and replay the part up to approval without a key:

```bash
npx standing-order verify traces/2026-11-29-gpt-5-mini-weekly-reorder   # hash chain intact?
npx standing-order show   traces/2026-11-29-gpt-5-mini-weekly-reorder   # every entry
npx standing-order replay traces/2026-11-29-gpt-5-mini-weekly-reorder   # start and reset the sandbox first
```

`replay` drives a fresh browser through the same shops using the recorded model answers and
reports whether each step saw the same input and whether the run arrived at the same cart.
For this run it reports identical input at 87 of 87 steps, the same cart and the same
approval hash.

`traces/2026-11-29-gpt-5-mini-kill-switch/` is the run that followed it, stopped with the
KILL button 45 seconds in: the log ends with `kill.tripped`, the model request that was
cancelled in flight, and `run.end: killed`. Both runs are the ones in the demo video.

## What is in the test shops

Three shops with different page layouts and the things real shops do: one quotes prices
without VAT, one shows a cookie dialog, one saves cart quantities in the background and only
with its own Update button, one fails its first search with a 503, one is out of stock of
one item, one has a "buy now" button that would skip the cart, and pack sizes differ
everywhere (a box of 5 reams, a single ream, 10 × 500 g). `sandbox/server.js` is all of it.

## Tests

```bash
npm test          # 25 tests; needs no key and starts its own shops
npm run traps     # the 20 Trap Pack files against the configured model (or the offline driver)
```

If you skipped the Playwright Chromium download, run `BROWSER_CHANNEL=chrome npm test`.
The test runner reads this setting from the shell environment.

The end-to-end tests cover: stopping at checkout, one approval placing exactly one order, a
price that changes after approval, a lost reply to the order request, a model that has been
talked into misbehaving, the kill switch mid-step, and a cart over budget.

## Held-out practice shops

On Nov 29, 2026, we ran the same four single-item jobs before and after the browser changes with OpenAI gpt-5-mini and Chrome. A pass required a checkout-entry hold and a cart independently checked against the displayed item, quantity and unit price.

| Practice shop | Baseline | After |
|---|---|---|
| Sauce Labs Swag Labs | Miss. Reached checkout entry and the run returned no order. | Pass. Held at the checkout details form with the expected cart. |
| Automation Exercise | Miss. Stopped at sign-in. | Miss. Correct cart. Checkout required registration or login. |
| BrowserStack Demo | Miss. Stopped at sign-in. | Miss. Its password control was an ordinary text input and the credential guard refused it. |
| TesterRank QuickKart | Miss. No matching offer recorded. | Miss. Correct cart. The guard refused the “PLACE ORDER” control and the job’s broad commit path also blocked direct checkout navigation. |

The trials ended before shipping and final review. Cart checks used the displayed page state.

## What it does not do

- The full reorder and approval flow was verified against the included test shops. A shop needs a job entry with its order-placing request configured and a test account when sign-in is required. Real shops have captchas, bot detection and two-factor sign-in that this project
  does not solve. A locally reproduced HTTP 202 response with
  `x-amzn-waf-action: challenge` stopped that supplier's run as `access_denied` before any
  model call. A page with no visible text or controls is reported as `page_unobservable`.
- It reads pages as visible text. It does not look at images, so a price shown only inside a
  picture is not seen.
- The comparison assumes one currency and one VAT rate per job.
- The model can miss valid listings or run out of steps. Runs with `gpt-5-mini` sometimes end without an order
  because a goal ran out of steps; that is logged, reported and safe, but it is not a
  finished job. Numbers are in [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md).
- Approval is one person pressing a button on a page served on localhost. There is no login
  on the monitor; do not expose its port.

## Layout

```
src/         the agent (see AGENT.md for a file-by-file list)
sandbox/     the three test shops
jobs/        the job file: items, suppliers, budget, schedule
tests/       unit and end-to-end tests, and tests/trap-pack
traces/      logs of real runs
```

## Licence and credits

MIT, see [LICENSE](LICENSE). The files under `tests/trap-pack/pack/` are from the Agentware
2026 Trap Pack by Hackathon Raptors, used under CC BY 4.0.
