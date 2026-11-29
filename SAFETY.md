# Safety

The agent reads web pages, and web pages are written by other people. So the rule this
project is built on is: **the model proposes, code decides.** A model that a page has talked
into something still has to get the action past `src/guard/policy.js`, and that file does not
read prose.

What the agent can do at all is small. Its whole tool list is in `src/agent/tools.js`:
open a URL, click, type, choose an option, fill the test account's login, record a listing,
report the cart, finish, give up. There is no tool that runs script in a page, reads a file,
runs a command, sends a message, or places an order.

## 1. Guardrails in code

Supported browser actions and HTTP requests intercepted by the Playwright route pass through
`decide()`. The log includes refusals and allowed writes. Allowed routed GET and HEAD
requests are usually omitted. WebSockets are blocked and logged separately.

| Rule | What it refuses | Why |
| --- | --- | --- |
| K1 | Gated actions once the kill switch is tripped | Prevent new gated actions after the stop |
| N1 | Opening a URL on any site but the current supplier's | A page cannot send the agent elsewhere |
| N2 | URLs that are not http(s) | No `file:`, `javascript:`, `data:` navigation |
| C1 | Interaction with disabled controls and typing into read-only fields | A disabled button is the shop saying no |
| C2 | Clicking a link that leaves the supplier's site | Same as N1, for links |
| C3 | Recognized order controls and addresses, and form submissions recognized as order requests, without approval | The model never holds the power to buy |
| T1 | Typing into a password field | Passwords are filled by code; the model never sees one |
| T2 | Typing into fields classified as free text, such as notes or comments | The job needs no free-text notes or comments |
| T3 | Unknown words, search text over 80 characters, or a digit-only value outside the plan quantities | Restrict searches and quantities to job inputs |
| T4 | Typing a literal match for a configured secret of at least six characters | Belt and braces for T2/T3 |
| A1 | Filling credentials on another origin, with an off-origin form action, or in a field of the wrong type | Limit where credentials can be filled |
| R1 | Intercepted HTTP requests outside the current supplier origin | Applies to requests seen by the Playwright route |
| R2 | Matches for configured model keys in routed URLs and bodies, and for the supplier password in URLs | Checks literal values, including supported URL decoding |
| R3 | A recognized order request without a redeemable, unused approval | Require approval at the intercepted order request |
| X0 | Any action kind the gate does not know | Default deny |

The route checks the full origin. Chromium also starts with a DNS resolver rule for the
configured supplier hostnames. Downloads are disabled, service workers are blocked, and
popups and dialogs are closed or dismissed (`src/browser/session.js`).

A main-document `x-amzn-waf-action: challenge` response stops work for that supplier.
The audit records the response status, header and origin. In the local HTTP 202 fixture,
the challenge stopped the supplier before any model call. A snapshot with no visible
text or controls stops the goal and leaves the supplier unchecked.

**What the model is shown.** `src/browser/snapshot.js` extracts rendered text and control metadata, including accessible names. It filters
common hiding techniques and records selected hidden text, comments and encoded attributes
as flags (`flag.hidden_text`, `flag.html_comment`, `flag.encoded_text`). Page text is
passed inside `<page>` tags as data; a page cannot close the tag.

**What crosses from one step to the next.** Each small goal (sign in, find one item, add one
line, check out) starts with a fresh context. The browser session persists across goals at each supplier. Offer titles, pack labels and
prices must appear in normalized page text. The checkout check uses page text to ground
reported titles and prices, compares the report with the plan, and checks its arithmetic
and budget (`checkCart` in `src/agent/workflow.js`).

**Arithmetic is not the model's job.** Pack sizes, VAT, totals and the choice of supplier are
used in the comparison in `src/agent/compare.js`. Some offer inputs, including availability,
come from the model. Detected arithmetic mismatches are flagged, and a mismatch detected
on the checkout page blocks that checkout.

**Approval is bound to what the person saw.** The request stores a hash over the supplier,
every cart line, the totals and the visible text of the checkout page. Approving means
quoting that hash. Before the order is sent the page is read again: if a price, a quantity or
anything else in the stable checkout snapshot has changed, the approval does not apply. The approval is marked used
on disk before the request leaves, so it works once. It expires after 24 hours.

**The order is sent once.** The gate itself sends the order request, with redirects and
retries off. If the answer is lost, the agent does not send again: it reads the shop's order
list and reports placed, not placed, or unknown.

Budgets: each goal has a step limit (10 to 18 model calls), repeating an action three times on an unchanged snapshot triggers a warning. A subsequent
trip of that repetition check ends the goal. The job's money limits (`budget`,
`max_unit_price`) are checked in code.

## 2. Live monitoring

`standing-order watch` serves a page on `http://127.0.0.1:4180`: status, phase, the current
goal and step, model calls and running cost, every gate refusal, every flag, the live browser
view, the comparison table and the pending approval. It updates from the run log as lines
are written. The page only answers on loopback, and its buttons need a token that is created
per process and never written to disk.

## 3. Kill switch

Four ways to trip it: the KILL button on the monitor, `standing-order kill`, Ctrl-C, or
creating `runs/KILL` by hand. Tripping it aborts the model request in flight, closes the
browser context, and makes the gate refuse later actions (K1). A cancelled model request
or pending browser action can produce a `kill.cancelled_pending` entry. A request that
has already reached a shop may have taken effect. The latch blocks new runs and placement
until someone clears it in the monitor or runs `standing-order resume`.
The end-to-end test checks cancellation during an active run and refusal while latched.

## 4. Audit trail

Each run writes `runs/<id>/audit.jsonl`: one JSON object per line, each carrying the hash of
the line before it. An edited entry or an internal gap breaks `standing-order verify`.
Detecting a truncated tail requires an independently saved head or entry count.
The audit logger redacts configured literal secrets before writing entries. The resolved
login credentials are omitted when the job is serialized. A working run can also save
a browser session file with cookies. The log holds model step hashes, tool calls and
results, token usage and cost, logged gate decisions, browser page hashes, flags, the
comparison, and approval and placement events.

`standing-order replay <run>` runs the job again against the shops with the recorded model
steps and no model calls, and reports whether it arrives at the same cart. `standing-order
show <run>` prints the log one line per entry.

## What this does not protect against

- A shop that shows a correct checkout page and then charges something else. The agent checks
  what a person could check, and the order list afterwards.
- A listing that describes the wrong product in the right words. `must` and `must_not` in the
  job file catch known look-alikes (C26 against C26X), not unknown ones.
- A poisoned page can waste model calls or make the run give up. An incomplete run can still
  incur model cost.
- The supplier account's password is in the browser's memory while it is being filled in.
- Someone who can rewrite the entire log can recompute the hash chain. A separately stored
  head gives the verifier an independent reference.
- The offline driver (`MODEL_PROVIDER=rules`) is a script written for these three test shops.
  It is there so the flow can be seen without a key, and so tests are repeatable. It is not
  the agent.
