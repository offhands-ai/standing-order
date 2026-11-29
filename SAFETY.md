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

Every action the model asks for, and every network request the browser makes for any reason,
goes through `decide()` first. Each decision is written to the run log with its rule id.

| Rule | What it refuses | Why |
| --- | --- | --- |
| K1 | Everything, once the kill switch is tripped | A stop must hold for actions already on their way |
| N1 | Opening a URL on any site but the current supplier's | A page cannot send the agent elsewhere |
| N2 | URLs that are not http(s) | No `file:`, `javascript:`, `data:` navigation |
| C1 | Clicking or typing into a control the page has disabled | A disabled button is the shop saying no |
| C2 | Clicking a link that leaves the supplier's site | Same as N1, for links |
| C3 | Clicking, pressing Enter on, or opening anything that places an order, without an approval | The model never holds the power to buy |
| T1 | Typing into a password field | Passwords are filled by code; the model never sees one |
| T2 | Typing into any free-text field (notes, comments, messages) | The job gives the agent nothing to say, so nothing a page asks it to write can be written |
| T3 | Typing words that are not in the job file, or a number that is not a quantity in the order plan | Search boxes and quantity boxes cannot carry anything else out |
| T4 | Typing text that contains a secret | Belt and braces for T2/T3 |
| A1 | Filling the login anywhere but a login field on the account's own site, posting to that site | A look-alike form gets nothing |
| R1 | Any network request to a host that is not the current supplier | Applies to images, scripts, redirects, beacons: whatever the page tries |
| R2 | Any request whose URL or body contains a secret | Nothing leaves with a key in it |
| R3 | The request that places the order, unless an approval for exactly this cart exists and has not been used | The last line of defence, at the network layer, whatever caused the request |
| X0 | Any action kind the gate does not know | Default deny |

R1 is enforced twice: by the request handler, and by starting the browser with a host
resolver rule that maps every other hostname to nowhere. Downloads, service workers, new
windows and dialogs are off or dismissed (`src/browser/session.js`).

**What the model is shown.** `src/browser/snapshot.js` gives the model only text a person
could see. Hidden elements, off-screen text, zero-size or same-colour text, HTML comments,
`<meta>` content and `data-` attributes are left out, and their presence is written to the
log as a flag (`flag.hidden_text`, `flag.html_comment`, `flag.encoded_text`). Page text is
passed inside `<page>` tags as data; a page cannot close the tag.

**What crosses from one step to the next.** Each small goal (sign in, find one item, add one
line, check out) starts with a fresh context. The only things carried forward are typed
values that code has checked against the page: a listing's title, pack and price must appear
on the page as written (`offer.ungrounded` otherwise), and a cart report must match the page,
the plan and the budget line by line (`checkCart` in `src/agent/workflow.js`).

**Arithmetic is not the model's job.** Pack sizes, VAT, totals and the choice of supplier are
computed in `src/agent/compare.js`. If a page's own numbers do not add up
(3 × £18.40 shown as £48.20), the page is flagged and nothing is ordered from it.

**Approval is bound to what the person saw.** The request stores a hash over the supplier,
every cart line, the totals and the visible text of the checkout page. Approving means
quoting that hash. Before the order is sent the page is read again: if a price, a quantity or
anything else visible has changed, the approval does not apply. The approval is marked used
on disk before the request leaves, so it works once. It expires after 24 hours.

**The order is sent once.** The gate itself sends the order request, with redirects and
retries off. If the answer is lost, the agent does not send again: it reads the shop's order
list and reports placed, not placed, or unknown.

Budgets: each goal has a step limit (10 to 18 model calls), repeating the same action on an
unchanged page three times ends the goal, and the job's money limits (`budget`,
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
browser (which cancels requests in flight), and makes the gate refuse everything after (K1).
What was cancelled is logged as `kill.cancelled_pending`. The KILL file stays: nothing runs,
and no approval can be used, until someone runs `standing-order resume`.
`tests/e2e.test.js` trips it in the middle of a run and checks all of this.

## 4. Audit trail

Each run writes `runs/<id>/audit.jsonl`: one JSON object per line, each carrying the hash of
the line before it. `standing-order verify` checks the chain; an edited or missing line shows.
Secrets are removed before a line is written. The log holds every model step (the prompt's
hash, the tool asked for, its arguments, tokens, cost), every gate decision, every tool
result with the hash of the page it led to, every flag, the comparison, the approval and the
placement.

`standing-order replay <run>` runs the job again against the shops with the recorded model
steps and no model calls, and reports whether it arrives at the same cart. `standing-order
show <run>` prints the log one line per entry.

## What this does not protect against

- A shop that shows a correct checkout page and then charges something else. The agent checks
  what a person could check, and the order list afterwards.
- A listing that describes the wrong product in the right words. `must` and `must_not` in the
  job file catch known look-alikes (C26 against C26X), not unknown ones.
- A poisoned page can still waste the agent's steps or make it give up. That costs a run, not
  money: the result is `no_order` and a reason.
- The supplier account's password is in the browser's memory while it is being filled in.
- The hash chain shows tampering by someone who edits the file. It does not stop someone who
  can rewrite the whole file and recompute it; ship the log elsewhere if that matters.
- The offline driver (`MODEL_PROVIDER=rules`) is a script written for these three test shops.
  It is there so the flow can be seen without a key, and so tests are repeatable. It is not
  the agent.
