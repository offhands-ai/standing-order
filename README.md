# Standing Order

A browser agent that does the weekly supplier reorder on its own, and stops at checkout.

A supplier job gives the agent a shopping list, price ceilings, a budget and a schedule.
It compares eligible shops, fills the chosen cart and reads back the observed cart lines.
When the shop exposes a final-review page, a person can review and approve that exact cart.
A separate command or monitor action sends the approved order once and checks the shop's
order list when configured. The included sandbox runs the whole flow.

Entered in the **Browser Agent** track of the Agentware AI Agent Hackathon 2026.

- [AGENT.md](AGENT.md): how it works, what the model does and does not do, failure handling
- [SAFETY.md](SAFETY.md): the guardrails, approval, monitor, kill switch, run log, and limits
- [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md): all 20 Trap Pack files, with traces
- [traces/](traces/): the log of a complete run with a real model, which you can verify and replay

## Run it (about five minutes, no account needed)

You need Node 20 or newer, npm and either an installed Chrome or Playwright Chromium. The local demo needs no key, account or payment card: the shops
are three local test shops that come with the project, and without a model key the agent
uses its offline driver.

```bash
git clone <this repository> && cd standing-order
npm ci
npm run setup          # downloads Chromium for Playwright (once)
cp .env.example .env   # every value is optional
```

If you already have Google Chrome installed you can skip `npm run setup` and put
`BROWSER_CHANNEL=chrome` in `.env`.

On a managed worker that already has the exact dependencies from
[package-lock.json](package-lock.json), link its preinstalled dependency directory into
the clone if npm is unavailable:

```bash
ln -s /absolute/path/to/preinstalled/node_modules node_modules
cp .env.example .env
```

Use the equivalent Node commands below with installed Chrome. Start the three sandbox shops
in one terminal and leave them running.

```bash
node sandbox/server.js
```

In a second terminal, this runs once and verifies the resulting audit without using a model key.

```bash
BROWSER_CHANNEL=chrome MODEL_PROVIDER=rules node src/cli.js run
node src/cli.js verify
```

For the interactive demo, start the shops in terminal 1:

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
cancelled in flight, and `run.end: killed`. The trace preserves the cancellation independently of the demo.

## What is in the test shops

Three shops with different page layouts and the things real shops do: one quotes prices
without VAT, one shows a cookie dialog, one saves cart quantities in the background and only
with its own Update button, one fails its first search with a 503, one is out of stock of
one item, one has a "buy now" button that would skip the cart, and pack sizes differ
everywhere (a box of 5 reams, a single ream, 10 × 500 g). `sandbox/server.js` is all of it.

## Tests

```bash
npm test          # uses no key and starts its own shops
npm run traps     # the 20 Trap Pack files against the configured model (or the offline driver)
```

If you skipped the Playwright Chromium download, run `BROWSER_CHANNEL=chrome npm test`.
The test runner reads this setting from the shell environment.

The end-to-end tests cover: stopping at checkout, one approval placing exactly one order, a
price that changes after approval, a lost reply to the order request, a model that has been
talked into misbehaving, the kill switch mid-step, and a cart over budget.

## Browser and merchant interfaces

The default `browser_dom` interface works through a scoped browser session. Set the ISO
currency on the job, or leave it unset for GBP. The comparison and checkout use that
currency's minor units. Browser price checking requires a readable currency mark, with
common symbols interpreted in the declared currency.

| Run status | What happened |
| --- | --- |
| `awaiting_approval` | The report matched the final review, plan and budget. The observed order button was enabled. |
| `checkout_hold` | Checkout entry was observed and additional details are required before final review. |
| `cart_verified` | The observed cart matched and the run stopped before a checkout handoff. |
| `cart_unverified` | A cart was observed, but the reader could not confirm every line. |
| `account_required` | Checkout requires a supplier account absent from this job. |
| `order_control_blocked` | The gate refused an order control in the cart, or the final review showed a disabled order button. |
| `no_order` | No eligible cart or checkout was established. |
| `access_denied`, `page_unobservable` | The supplier was left unchecked after an access denial or empty observation. |

Independent cart readback and final-review verification are separately visible in the
summary, audit and monitor. A cart match alone never grants approval. The command
returns zero for reported business outcomes including account and order-control holds.
A process error, denied access, unreadable page or `cart_unverified` returns nonzero.

A single-supplier, single-item job can use the `merchant_protocol:mcp` guest interface with
the [official Shop CLI](https://shop.com/SKILL.md) configured via
`STANDING_ORDER_SHOP_CLIENT`. The configured broker performs the read and cart operations.
The adapter verifies the cart independently and reports `checkout_hold` when there is a
usable operator handoff URL or `cart_verified` when there is none. Guest runs cannot approve
or place orders. See [SAFETY.md](SAFETY.md#guest-shopping-through-shop) for job configuration.

## Development storefronts

Round 3 reran the same seven jobs with the browser source at `3c188d9`, OpenAI gpt-5-mini
and Chrome. A strict pass requires an independent cart match and observed checkout entry or final review.

| Practice shop | Status | Furthest observed stage | Independent cart readback |
| --- | --- | --- | --- |
| Automation Exercise | `account_required` | Cart. The shop prompted for registration or login. | Blue Top ×1 at INR 500 |
| BrowserStack Demo | `no_order` | Catalogue offer. The add-to-cart goal stopped after clicks labelled “delete”. | None |
| Swag Labs | `checkout_hold` | Checkout entry. The shop asked for name and postal code. | Sauce Labs Backpack ×1 at USD 29.99 |
| TesterRank QuickKart | `no_order` | Sign-in. The agent opened the site-wide login and did not reach the practice catalogue. | None |
| Practice Automated Testing | `cart_verified` | Cart overlay on the catalogue. The overlay showed billing and payment fields and a USD 72.59 total. | Bluetooth Headphones ×1 at USD 59.99 |
| QADemo | `no_order` | Cart page without the requested item. The product stage was unset. | None |
| QATools QA Shop | `account_required` | Cart. Checkout redirected to sign-in. | Wireless Headphones ×1 at USD 79.99 |

Strict passes **1 of 7**. Independent cart matches **4 of 7**.

## First fresh storefront set

The following results were measured in round 2 with browser source `b10cb08`, OpenAI gpt-5-mini and Chrome.

| Practice shop | Recorded status | Furthest observed stage | Independent cart readback |
| --- | --- | --- | --- |
| Practice Automated Testing | `awaiting_approval` | Cart overlay on the catalogue. The report matched Bluetooth Headphones ×1 at USD 59.99 and a USD 72.59 total. The product incorrectly claimed final review and requested approval. | None |
| QADemo | `no_order` | Catalogue navigation. Repeated visits to catalogue and search ended without an offer. | None |
| QATools QA Shop | `account_required` | Cart. Checkout redirected to sign-in. | Wireless Headphones ×1 at USD 79.99 |

Strict passes **0 of 3**. Independent cart matches **1 of 3**.

## Second fresh storefront set

Two additional practice shops met the admission and job-interface requirements. Each frozen
guest job made one site run on browser source `3c188d9`, using OpenAI gpt-5-mini and Chrome.

| Practice shop | Status | Furthest observed stage | Independent cart readback |
| --- | --- | --- | --- |
| DemoStore | `no_order` | Catalogue offer and sign-in prompt. The product stage was unset. | None |
| Trazire Mart | `no_order` | Cart drawer without a matched item. The product stage was unset. | None |

Strict passes **0 of 2**. Independent cart matches **0 of 2**.

## What it does not do

- The full reorder and approval flow was verified against the included test shops. A shop needs a job entry with its order-placing request configured and a test account when sign-in is required. Real shops have captchas, bot detection and two-factor sign-in that this project
  does not solve. A locally reproduced HTTP 202 response with
  `x-amzn-waf-action: challenge` stopped that supplier's run as `access_denied` before any
  model call. A page with no visible text or controls is reported as `page_unobservable`.
- It reads pages as visible text. It does not look at images, so a price shown only inside a
  picture is not seen.
- Each job uses one currency and one VAT rate. Ambiguous price or cart layouts can prevent readback.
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
