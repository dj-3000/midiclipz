# Backend download gate — deploy runbook

This replaces the stock `python3 -m http.server` origin with `server.py`, which gates the
paid `.mid` files behind server-verified purchases. It is **not deployed yet** — it needs a
secret and a server-process swap on the Pi, both your call.

## What it does
- **No autoindex.** `GET /midi/` and `GET /clips/` → 403 (kills the F-MIDI001 enumeration).
- **Paid files never served directly.** `GET /midi/<id>.mid` → 403. The file is reachable
  **only** through `/dl?id=&exp=&sig=`, an HMAC-signed URL that expires (default 5 min).
- **Tokens minted only after a verified purchase.** `POST /api/redeem` checks the proof
  server-side and fails **closed**:
  - `{id, method:"crypto", chain:"base"|"solana", tx}` → the server reads the chain and
    confirms a USDC transfer of ≥ the item's price landed in your recipient wallet.
  - `{id, method:"stripe", sid}` → the server calls the Stripe API and confirms the session
    is `paid`, then spends one credit.
  - One payment can't unlock more than it paid for; re-downloading an already-entitled track
    is free; every tx/session is deduped in `_ledger.json`.
- Light headers added (`X-Frame-Options: DENY`, `Referrer-Policy`, nosniff) for F-MIDI006.

## The client already routes through it
`app.js` now downloads `.mid` via `UI.getMid()` → `POST /api/redeem` → `/dl`. If `/api/redeem`
returns 404 (i.e. you're still on plain `http.server`), it falls back to the direct link — so
deploying the client alone changes nothing until `server.py` is running. The `.mp3` stays a
direct download (it's the free preview, not the paid good).

## Deploy steps (on the Pi)
1. Sync the files (server.py, prices.json, app.js, etc.) to the site dir (e.g. `~/midiclipz`).
2. Pick a secret and export the config (never commit these):
   ```sh
   export DOWNLOAD_SECRET="$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')"
   export STRIPE_SECRET_KEY="sk_live_…"          # to verify card purchases
   # recipients/RPCs default to your configured wallets; override if needed:
   # export RECIPIENT_BASE=0x… RECIPIENT_SOLANA=… BASE_RPC=… SOLANA_RPC=…
   ```
3. Stop `http.server`, start the gate on the same port Cloudflare points at:
   ```sh
   DOWNLOAD_SECRET=$DOWNLOAD_SECRET STRIPE_SECRET_KEY=$STRIPE_SECRET_KEY \
     python3 ~/midiclipz/server.py 8000
   ```
   (For a real service, put that in a systemd unit with the env vars in its `Environment=`.)
4. Smoke-test against one **real** paid tx/session before trusting it (the chain/Stripe legs
   are unit-tested with mocks here, but verify one live payment unlocks and one bogus tx is
   denied).

## Decisions that are yours
- **Free credits don't unlock gated downloads.** Promo codes and the sign-on bonus are not
  server-verifiable, so `getMid` will be denied for tracks "bought" with them. That's the
  correct security posture (the whole point), but it changes behavior — those become
  preview-only unless you keep them as an explicit honor-system exception.
- `DOWNLOAD_SECRET` unset ⇒ the gate is **off and fails closed**: paid files 403, nothing
  downloads. Set it to turn purchases on.
- Keep `prices.json` in sync with `credits.js` / the catalog (regenerate when prices change);
  the server trusts it, not the client.

## Tests
- `python3 tests/test_server.py` — 24 gate tests (signing, expiry, tamper, dedupe, fail-closed,
  no-autoindex, direct-file 403, end-to-end redeem→download).
- `node tests/run.js` — client wiring (C21: proof recording, `getMid` → `/api/redeem` → `/dl`,
  fallback, deny-with-no-download).
