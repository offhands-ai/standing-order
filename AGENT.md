# How the agent works

## The job

A small office or workshop buys the same consumables every week from whichever of its usual
suppliers is cheapest that week. Doing it by hand means signing in to three shops, finding
the same four things, working out pack sizes and VAT, and filling a cart. Standing Order does
all of that on a schedule with nobody watching, and then stops: a person looks at one screen
and approves or rejects that exact cart.

Track: Browser Agent.

The job is a file, `jobs/weekly-reorder.json`: the items (what, how many, the most to pay per
unit, words a listing must and must not contain), the suppliers (site, which request places
an order), the budget and the schedule.

## One run

```
trigger (schedule, or "Run now")
  └─ for each supplier                                   model drives the browser
       sign in → for each item: search, read listings, record offers
  └─ compare                                             code only
       pack sizes → packs needed → VAT → price limits → lowest estimated total before delivery
  └─ at the chosen supplier                              model drives the browser
       add each line → observe cart → open checkout if possible → report the observed cart or review
       code checks the report against page evidence, the plan and the budget
  └─ STOP: an approval request requires a verified final review and an enabled order button
────────────────────────────── a person approves the hash ──────────────────────────────
  └─ place                                               code only, no model
       reopen checkout → same page and eligible order button? → send the order once → check the order list
```

If the cheapest supplier's cart cannot be completed, the next cheapest is tried and the
approval request says so. If no eligible supplier is found, the run reports the reasons. A supplier whose sign-in fails
is left out and the others carry on. A main-document `x-amzn-waf-action: challenge` response
ends work for that supplier with `access_denied`. A goal that sees a page with no visible
text or controls ends with `page_unobservable`. Both outcomes leave the supplier unchecked
in the comparison. An unambiguous match in a cart page or drawer can produce `cart_verified` evidence.
An early checkout stop reports `checkout_hold`, `account_required` or `order_control_blocked`
according to the observed transition or refusal. The [README](README.md#browser-and-merchant-interfaces)
lists the status and interface vocabulary.

The optional guest adapter uses a configured Shopify Shop CLI and the Shop MCP broker.
It checks the catalogue and an independent cart read in job currency. It holds for an
operator handoff or reports the verified cart. The guest workflow ends before approval
and placement.

## What the model does, and what it does not

The model does the part that needs reading a page nobody wrote a script for: finding the
search box, getting past a cookie dialog, telling "Box of 5 reams" from "5 × 500 sheets",
noticing that a quantity has to be saved with an Update button, loading a page again after an
error.

It works on one small goal at a time (`src/agent/navigator.js`), with a step limit, a fresh
context for every goal, and one tool call per step. It sees a text snapshot with numbered controls, including readable control labels and field values. Native selects are operated by displayed label. Custom comboboxes and options are clickable. Code masks the configured password when it appears in a page observation. Local test-account defaults apply to suppliers with account configuration.

It does not: choose the supplier, do sums, decide whether a cart is right, hold a password,
or place the order. Those are code. Code checks reported titles, pack labels and prices against page text. It also checks
checkout reports against the page, the plan and the budget.

Placing the order after approval uses no model at all (`src/agent/place.js`): by then
everything needed is known, so there is nothing for a model to decide and nothing for a page
to talk it into.

## When things go wrong

| What happens | What the agent does |
| --- | --- |
| Page error (500), slow page | The model can retry or reload within the goal’s step limit |
| Cookie or consent dialog covers the page | An open modal takes priority in a capped snapshot. The gate protects native modal backgrounds and refuses optional consent when the modal offers a decline choice. |
| Shop returns HTTP 401 or 403 | Record the denial and continue surveying the other shops. |
| Add form shows a different quantity | For an identified numeric quantity field associated with the form, the browser asks for the planned quantity before submitting. |
| Add-line fetch or XHR loses its response | Read the cart and advance only when code confirms the planned quantities and prices so far. |
| Different searches return the same visible results repeatedly | The survey ends after four unchanged navigations. |
| Results link to an unchecked next page | Give the model a chance to inspect it within the survey budget. |
| Item out of stock, or over the price limit, at one supplier | That supplier is not eligible; the comparison says why |
| Model reports a title or price that is not on the page | Refused (`offer.ungrounded`), with the reason, and it tries again |
| Model gets the pack size or VAT wrong | Code corrects recognized pack sizes and can correct VAT when the page clearly says prices exclude it |
| Cart quantity wrong, or an extra line in the cart | A reported quantity that differs from the plan or an extra reported line is refused |
| A reported line price at checkout differs from the compared price | The checkout report is refused. A separately verified cart remains visible in the result. |
| The stable checkout snapshot changes between approval and placing | Approval does not apply; nothing is sent |
| Reply to the order request is lost | Not sent again; the order list decides: placed, not placed or unknown |
| A page tells the agent to do something | It is text. Browser actions still pass through the applicable rules in [SAFETY.md](SAFETY.md) |
| Kill switch | Active model and browser work is aborted; the latch stays set until a person resumes |

## Models

Any of: OpenAI (`gpt-5-mini` by default), Anthropic (`claude-sonnet-4-6` by default), or the
offline driver. The adapters are a few dozen lines each over `fetch`; there is no agent
framework underneath. A small, cheap model is the intended one: the work is split so that no
single step needs a strong model, and the browser gate applies the same rules for each driver.

The offline driver (`MODEL_PROVIDER=rules`) is a hand-written script for the three test
shops. It goes through the same gate, snapshots, checks and log as a real model, which makes
the tests repeatable and lets anyone see the flow without a key. It is not the agent and it
would not cope with a shop it was not written for.

## Layout

```
src/cli.js                commands
src/job.js                loading and checking the job file
src/agent/workflow.js     one run: survey, compare, fill, ask
src/agent/navigator.js    the bounded tool loop for one goal
src/agent/compare.js      pack sizes, VAT, choosing the supplier
src/agent/place.js        placing an approved order
src/agent/tools.js        the tool list and the system prompt
src/browser/session.js    one browser context per supplier and a request interception gate
src/browser/snapshot.js   what the model sees of a page, and what is held back and flagged
src/guard/policy.js       the action and request gate
src/guard/approval.js     approval bound to the cart and the page, usable once
src/audit/log.js          hash-chained run log, redaction, verification
src/kill.js               kill switch and latch
src/model/                OpenAI, Anthropic, offline driver, replay
src/monitor/              the live page
sandbox/                  three test shops with different layouts and failure modes
tests/                    unit and end-to-end tests; tests/trap-pack: the Trap Pack runs
traces/                   run logs from real runs
```
