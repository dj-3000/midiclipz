# Purchasing-logic coverage — full e2e

Goal: full end-to-end unit-test coverage of the purchasing logic (cart → pay → entitlement →
gated download), measured objectively, not asserted.

## Result

| Layer | Suite | Result |
|---|---|---|
| Client (app.js) | `node run.js` | **100/100** acceptance criteria green |
| Client purchasing logic | `COVERAGE=1 node coverage.js` | **100.00%** statements (357/357), 0 gaps |
| Client (regression teeth) | `node mutation-check.js` | 4/4 injected bugs caught |
| Server gate (server.py) | `python3 test_server.py` | **48** tests OK |
| Server gate coverage | `coverage:server` | **97%** (the 10 uncovered lines are the `_rpc` network boundary + `main()` bootstrap — not purchasing logic) |
| Cross-stack | `node e2e.js` | **8/8** — real client proof → real server gate → real file |

Run it all: `npm run all` (client + mutation + server + e2e). Coverage: `npm run coverage` and
`npm run coverage:server`.

## How coverage is measured (the honest part)

`app.js` runs inside a jsdom vm context, which c8/V8 coverage can't see. The harness instruments
the source with **istanbul** (`COVERAGE=1`) so the instrumented code records into
`window.__coverage__`. `coverage.js` then reports statement coverage **per purchasing function**
(deriving names from the source, since the UI methods are anonymous function-expressions) and
fails unless every one is 100%. Server coverage uses `coverage.py --concurrency=thread` (the gate
runs in a request thread).

The purchasing surface held to 100%: `add, buyNow, checkout, _openCheckout, redeemCredits,
payWallet, paySolana, payEth, _recordProof, getMid, _download, getMp3, buyCreditsCard, useCredit,
redeemCode, connectWallet, renderCheckout, _hasSolanaWallet, _hasEvmWallet, creditSplit,
checkoutItems, effPrice, byIdAny, mp3Url, grantCardCredits, handlePayPopup, claimCardReturn` —
including every guard, error path, and credits-cover branch.

## What "e2e" means here

`e2e.js` is the capstone: it drives the **real** jsdom client through a Base / Solana / Stripe
purchase, takes the **exact** proof the client recorded, hands it to the **real** `server.py`
gate over HTTP (verifiers patched in `_e2e_gate.py`, never in production), and confirms the real
`.mid` downloads — then checks the deny paths (empty proof → 403, direct file → 403, listing →
403). This proves the client and server agree on the contract, not just that each side passes in
isolation.

## Iteration discipline (grok loop)

scaffold → exercise → close → record:
1. Scaffolded istanbul instrumentation + a per-function coverage reporter.
2. Exercised it: measured 83.75% → found the precise uncovered lines.
3. Closed gaps in batches (C22 core paths, C23 guards/errors, C24 credits-cover/generic-error),
   re-measuring each round until 100%. Fixed three test-isolation bugs the measurement exposed
   (`reset()` not clearing `proofs`/`creditSids`/`wallets`; `HttpTest` leaking a verifier stub;
   `handlePayPopup`'s `window.close()` destroying the shared dom).
4. Recorded here.

Carries forward: any new purchasing branch must keep `npm run coverage` at 100% and add an
`e2e.js` check if it crosses the client/server boundary.
