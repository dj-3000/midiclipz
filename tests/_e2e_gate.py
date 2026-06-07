#!/usr/bin/env python3
"""_e2e_gate.py — test-only launcher for the e2e cross-stack test.

Starts the REAL server.py download gate on an ephemeral port, with the on-chain
verifiers patched to accept a marked tx (so we don't need a live chain). Prints
`PORT=<n>` on stdout, then serves. The verifier patch lives HERE, never in the
production server.py — the backdoor cannot ship.
"""
import os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("DOWNLOAD_SECRET", "e2e-secret")
import server  # noqa: E402

# accept any non-empty tx/sig with plenty of USDC units (real verifiers need a chain)
server.verify_base_payment = lambda tx: 10 ** 9 if tx else None
server.verify_solana_payment = lambda sig: 10 ** 9 if sig else None
server.verify_stripe_session = lambda sid: 35 if sid else None

from http.server import ThreadingHTTPServer  # noqa: E402

httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
print("PORT=%d" % httpd.server_address[1], flush=True)
httpd.serve_forever()
