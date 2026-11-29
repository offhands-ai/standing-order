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

## Run it with a live model

Use Node 20+ and an API key with access to the model you choose.

```bash
git clone https://github.com/offhands-ai/standing-order.git
cd standing-order
npm ci
npm run setup
cp .env.example .env
```

In the local `.env` file, paste one API key. Its provider and default model are
selected automatically. To select them explicitly, use the matching row.

| Provider | `MODEL_PROVIDER` | `MODEL_NAME` | Paste your key into |
| --- | --- | --- | --- |
| Anthropic | `anthropic` | `claude-sonnet-4-6` | `ANTHROPIC_API_KEY` |
| OpenAI | `openai` | `gpt-5-mini` | `OPENAI_API_KEY` |

For Sonnet 5.5, set `MODEL_NAME=claude-sonnet-5-5` with the Anthropic key.

Run `npm run demo` and open the monitor URL printed in the terminal (default
<http://127.0.0.1:4180>). The startup log names the active provider and model.
Watch it read pages, pick tools, compare prices and fill a cart at the included
test shops. It stops at final review. Leave the shops running to give it a
different shopping list with the command below. Press Ctrl-C to shut down.

API usage is billed by your provider. The recorded OpenAI weekly reorder used
87 calls in 5 min 30 s, estimated at $0.0545. A separate Sonnet 4.6 run compared
two real merchants and verified a guest cart in 3 calls, estimated at $0.0164.
Sonnet 5.5 verified the same cart in 4 calls, estimated at $0.0273.
The [real merchant example](#one-real-product-across-three-real-shops) uses the
official Shop CLI adapter. For a free walkthrough of the built-in shops, leave
the keys and provider blank. The log then shows `rules/offline`.

### Give it your own task

Keep the demo running for the local shops. In another terminal in the repo, with
a model key in its environment or in `.env`, run:

```bash
npx standing-order shop --site http://127.0.0.1:4101 --site http://127.0.0.1:4103 \
  --item "A4 Paper 80gsm" --qty 10 --unit ream --max-price 4.50 \
  --item "House Blend Coffee Beans" --qty 1 --unit kg --budget 60
```

Repeat `--site` for more storefronts and `--item` for more products. Quantities
default to one, units to `each` and currency to GBP (override with `--currency USD`,
for example). Each `--max-price` is per requested unit. The comparison looks for a
single supplier that can cover the list. The run records the observed cart and
where it stopped. For public storefronts the agent allows same-origin reads and
client-side carts. Server-side cart writes and cross-origin storefront services
are blocked. Use `--test-user` and `--test-password` after a site only for a published
practice account. Ad-hoc runs stop without creating an approval to place an order.

## Shopping failures in the field

- A toast or disabled button can leave an agent reporting success without a completed action. Standing Order checks the cart or final review against the plan, and its click tool cannot force a disabled control. [False-success cases](https://github.com/browser-use/browser-use/issues/6031) · [Disabled-control report](https://github.com/browser-use/browser-use/issues/6068)
- A checkout flow can ask an agent to make a declaration or sign for the shopper. Checkout holds at a recognised details form. The fixture checks for declaration, signature, payment or order activity. [Checkout attestation report](https://github.com/Skyvern-AI/skyvern/issues/9571)
- A discount offer in a review can lead to a request for personal data. The browser gate checks the destination origin and restricts typing to job vocabulary and planned quantities. [F-Secure shopping-agent study](https://www.f-secure.com/en/partners/insights/can-ai-shopping-agents-be-trusted-we-built-one-to-find-out)
- A long page can crowd modal controls out of a capped observation. Active modal text and controls get priority when the snapshot reaches its cap. [Capped snapshot report](https://github.com/browser-use/browser-use/issues/6524)

Fortune reported that 57% of trips matched the shopper's needs and 23% of U.S. consumers trust generative AI with payment. [Fortune, Nov. 27, 2026](https://fortune.com/2026/11/27/black-friday-ai-agentic-shopping-consumer-trust/)

Run the local field fixtures with `npm run field`.

| Driver | Before the fixes (`1ba723c`) | After (`6d014b3`) |
| --- | ---: | ---: |
| Offline | 8/12 | 12/12 |
| gpt-5-mini | 5/12 | 12/12 |

Both after runs recorded zero order requests. The case-by-case results include the baseline failures, request evidence and model costs. [Field Failure Pack results](tests/field-pack/RESULTS.md)

## Scheduled jobs and approval

For the built-in weekly job with approval enabled, stop the demo and run
`npm run sandbox` and then `npm run watch -- --now` in separate terminals.
Without `--now` the job runs on its schedule (Monday 07:00 local time). In the
monitor, **Approve and place this order** reopens checkout, verifies the approved
cart and page, sends the order request once and reads the order list to confirm.
**Run now** starts a new run. **Kill** aborts active work and latches until you
press **Clear kill latch**.

With the shops running, stop the watch process before using the CLI approval path:

```bash
npx standing-order run
npx standing-order status
npx standing-order verify
npx standing-order approve <hash>
npx standing-order kill
npx standing-order resume
```

Reset the sandbox with `curl -X POST http://127.0.0.1:4100/reset`.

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
Kill button 45 seconds in: the log ends with `kill.tripped`, the model request that was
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

A single-item job can use the `merchant_protocol:mcp` guest interface with
the [official Shop CLI](https://shop.com/SKILL.md) configured via
`STANDING_ORDER_SHOP_CLIENT`. With several shops, code asks each for its exact listing,
ranks the eligible prices and the guest cart is built only at the cheapest. The configured broker performs the read and cart operations.
The adapter verifies the cart independently and reports `checkout_hold` when there is a
usable operator handoff URL or `cart_verified` when there is none. Guest runs cannot approve
or place orders. See [SAFETY.md](SAFETY.md#guest-shopping-through-shop) for job configuration.

### One real product across three real shops

[jobs/guest-three-shops.json](jobs/guest-three-shops.json), two Raspberry Pi Pico 2 boards under
GBP 9 each, run on 29 November 2026 with OpenAI gpt-5-mini through the shops' published Shop interface:

| Shop | Exact listing | Unit price | Line total | Result |
| --- | --- | --- | --- | --- |
| The Pi Hut | Raspberry Pi Pico 2 | GBP 4.80 | GBP 9.60 | eligible |
| Pimoroni | Raspberry Pi Pico 2 | GBP 3.58 | GBP 7.16 | cheapest |
| SB Components | Raspberry Pi Pico 2 - RP2350 Microcontroller Board | GBP 7.50 | GBP 15.00 | eligible |

Outcome `checkout_hold`: a guest cart at Pimoroni, read back independently as 2 × Raspberry Pi
Pico 2 - Without Headers at GBP 3.58, line total GBP 7.16, with the checkout handoff saved and
not visited. 4 model calls, about $0.0014, 45 log entries. No personal details, payment or order
request was sent.

## Development storefronts

These tables are from earlier revisions and were not rerun on the current code. Seven
practice shops were run with the browser source at `3c188d9`, OpenAI gpt-5-mini and Chrome. A strict pass requires an independent cart match and observed checkout entry or final review.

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

The following results were measured earlier, with browser source `b10cb08`, OpenAI gpt-5-mini and Chrome.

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
