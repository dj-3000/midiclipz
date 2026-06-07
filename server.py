#!/usr/bin/env python3
"""server.py — MIDI CLIPZ origin with a real backend download gate.

Replaces the stock `python3 -m http.server` on the origin. Three jobs:

  1. Serve the static storefront (html/js/css/clips previews) as before.
  2. NEVER serve the paid product (`midi/*.mid`) directly, and NEVER autoindex —
     so the files can't be fetched or enumerated by URL guessing.
  3. Hand out a paid file ONLY via a short-lived, HMAC-signed `/dl` URL that is
     minted by `/api/redeem` after a real purchase is verified server-side
     (Stripe session OR on-chain USDC transfer). Everything fails CLOSED.

Config is entirely via environment (no secrets in the repo):

    DOWNLOAD_SECRET   required. HMAC key for signing /dl URLs. No secret => gate
                      is disabled and the paid files 403 (fail closed, never open).
    DOWNLOAD_TTL      seconds a /dl URL stays valid (default 300).
    PAID_DIR          dir holding the paid .mid files (default "midi").
    PRICES_FILE       json {id: cents} the server trusts for amount checks
                      (default "prices.json"). Generated from the catalog, NOT
                      taken from the client.
    LEDGER_FILE       json dedupe/entitlement ledger (default "_ledger.json").

    STRIPE_SECRET_KEY     enables the Stripe redeem path (verifies the session).
    SOLANA_RPC / BASE_RPC RPC endpoints for on-chain verification.
    RECIPIENT_SOLANA / RECIPIENT_BASE  where payment must have landed.
    USDC_SOLANA_MINT / USDC_BASE_TOKEN the USDC asset on each chain.

Run:  DOWNLOAD_SECRET=... python3 server.py 8000
"""
import os, sys, json, hmac, hashlib, time, base64, threading, tempfile, urllib.request, urllib.error
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

# ----------------------------- config ---------------------------------------
ROOT = os.path.dirname(os.path.abspath(__file__))
SECRET = os.environ.get("DOWNLOAD_SECRET", "").encode()
TTL = int(os.environ.get("DOWNLOAD_TTL", "300"))
PAID_DIR = os.environ.get("PAID_DIR", "midi")
PRICES_FILE = os.environ.get("PRICES_FILE", "prices.json")
LEDGER_FILE = os.environ.get("LEDGER_FILE", "_ledger.json")

STRIPE_KEY = os.environ.get("STRIPE_SECRET_KEY", "")
SOLANA_RPC = os.environ.get("SOLANA_RPC", "https://solana-rpc.publicnode.com")
BASE_RPC = os.environ.get("BASE_RPC", "https://mainnet.base.org")
RECIP_SOL = os.environ.get("RECIPIENT_SOLANA", "6siwM59nsmvnGxYghojEQ5X2xA1vcLKQgMdk4J8uxDBc")
RECIP_BASE = (os.environ.get("RECIPIENT_BASE", "0x5f606Bb08397d84824859a8684153Bb893725D13")).lower()
USDC_SOL = os.environ.get("USDC_SOLANA_MINT", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
USDC_BASE = (os.environ.get("USDC_BASE_TOKEN", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")).lower()
USDC_DECIMALS = 6
# cents -> USDC base units: cents * 10^(decimals-2)
UNITS_PER_CENT = 10 ** (USDC_DECIMALS - 2)

_ledger_lock = threading.Lock()


# ----------------------------- helpers --------------------------------------
def _b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _prices():
    try:
        with open(os.path.join(ROOT, PRICES_FILE)) as f:
            return json.load(f)
    except Exception:
        return {}


def price_cents(track_id):
    """Server-trusted price for a track, or None if the server doesn't sell it."""
    return _prices().get(track_id)


# where each product format lives, in resolution order: a MIDI track's .mid, or a
# sample track's full-quality .wav (the .mp3 in clips/ stays the FREE preview).
PRODUCT_DIRS = [(PAID_DIR, ".mid"), ("clips", ".wav")]


def paid_file(track_id):
    """Absolute path to the paid product (.mid or .wav), or None if invalid/missing."""
    if not track_id or "/" in track_id or "\\" in track_id or track_id.startswith("."):
        return None
    for d, ext in PRODUCT_DIRS:
        p = os.path.normpath(os.path.join(ROOT, d, track_id + ext))
        base = os.path.normpath(os.path.join(ROOT, d)) + os.sep
        if p.startswith(base) and os.path.isfile(p):
            return p
    return None


# ----------------------------- the signed-URL gate --------------------------
class Gate:
    """Mint + verify short-lived HMAC-signed download URLs. Fails closed."""

    def __init__(self, secret, ttl):
        self.secret = secret
        self.ttl = ttl

    def enabled(self):
        return bool(self.secret)

    def _sig(self, track_id, exp):
        msg = ("%s.%d" % (track_id, exp)).encode()
        return _b64u(hmac.new(self.secret, msg, hashlib.sha256).digest())

    def mint(self, track_id, now=None):
        if not self.enabled():
            return None
        now = int(now if now is not None else time.time())
        exp = now + self.ttl
        return "/dl?id=%s&exp=%d&sig=%s" % (track_id, exp, self._sig(track_id, exp))

    def verify(self, track_id, exp, sig, now=None):
        if not self.enabled() or not track_id or not sig:
            return False
        try:
            exp = int(exp)
        except (TypeError, ValueError):
            return False
        now = int(now if now is not None else time.time())
        if exp < now:
            return False
        return hmac.compare_digest(sig, self._sig(track_id, exp))


gate = Gate(SECRET, TTL)


# ----------------------------- ledger (dedupe/entitlement) ------------------
def _load_ledger():
    try:
        with open(os.path.join(ROOT, LEDGER_FILE)) as f:
            d = json.load(f)
    except Exception:
        d = {}
    d.setdefault("crypto", {})   # tx -> remaining USDC units delivered to us
    d.setdefault("stripe", {})   # sid -> remaining credits
    d.setdefault("unlocked", {}) # "proofkey:id" -> 1  (already entitled; re-download is free)
    return d


def _save_ledger(d):
    path = os.path.join(ROOT, LEDGER_FILE)
    fd, tmp = tempfile.mkstemp(dir=ROOT, prefix="._led")
    with os.fdopen(fd, "w") as f:
        json.dump(d, f)
    os.replace(tmp, path)


# ----------------------------- purchase verifiers ---------------------------
# Both return an integer "value delivered" (or None on failure). They make real
# network calls; tests monkeypatch them. They never raise to the caller.
def _rpc(url, payload, timeout=12):
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(),
        headers={"content-type": "application/json", "user-agent": "midiclipz-origin/1"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def verify_base_payment(txhash):
    """USDC units transferred to RECIP_BASE in this Base tx, or None."""
    try:
        r = _rpc(BASE_RPC, {"jsonrpc": "2.0", "id": 1,
                            "method": "eth_getTransactionReceipt", "params": [txhash]})
        rec = r.get("result")
        if not rec or rec.get("status") != "0x1":
            return None
    except Exception:
        return None
    topic0 = _keccak_transfer_topic()  # Transfer(address,address,uint256)
    total = 0
    for log in rec.get("logs", []):
        if (log.get("address", "").lower() == USDC_BASE
                and len(log.get("topics", [])) == 3
                and log["topics"][0].lower() == topic0
                and _addr_from_topic(log["topics"][2]) == RECIP_BASE):
            total += int(log.get("data", "0x0"), 16)
    return total or None


def verify_solana_payment(sig):
    """USDC units credited to RECIP_SOL's USDC account in this Solana tx, or None."""
    try:
        r = _rpc(SOLANA_RPC, {"jsonrpc": "2.0", "id": 1, "method": "getTransaction",
                              "params": [sig, {"encoding": "jsonParsed",
                                               "maxSupportedTransactionVersion": 0}]})
        res = r.get("result")
        if not res or (res.get("meta") or {}).get("err"):
            return None
        meta = res["meta"]
    except Exception:
        return None

    def amt(balances):
        for b in balances or []:
            if (b.get("owner") == RECIP_SOL and b.get("mint") == USDC_SOL):
                return int(b["uiTokenAmount"]["amount"])
        return 0

    delivered = amt(meta.get("postTokenBalances")) - amt(meta.get("preTokenBalances"))
    return delivered if delivered > 0 else None


def verify_stripe_session(sid):
    """Credits purchased in a PAID Stripe Checkout session, or None."""
    if not STRIPE_KEY or not sid:
        return None
    try:
        req = urllib.request.Request(
            "https://api.stripe.com/v1/checkout/sessions/" + urllib.parse.quote(sid, safe=""),
            headers={"authorization": "Bearer " + STRIPE_KEY})
        with urllib.request.urlopen(req, timeout=12) as r:
            s = json.load(r)
    except Exception:
        return None
    if s.get("payment_status") != "paid":
        return None
    cents = s.get("amount_total")
    return _credits_for_cents(cents)


# ----- keccak + abi helpers (stdlib has sha3_256, not keccak — implement keccak) -----
def _keccak_transfer_topic():
    return "0x" + _keccak256(b"Transfer(address,address,uint256)").hex()


def _addr_from_topic(topic):
    return ("0x" + topic[-40:]).lower()


def _credits_for_cents(cents):
    # match the amount to a known credit pack (server-side table, not the client's)
    for credits, usd in _PACKS:
        if usd == cents:
            return credits
    return None


_PACKS = [(5, 99), (12, 199), (35, 499)]  # keep in sync with credits.js CREDIT_PACKS


# minimal keccak-256 (Ethereum), public-domain style implementation
def _keccak256(data):
    RC = [0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
          0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
          0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
          0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
          0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
          0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008]
    ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
           [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
    M = (1 << 64) - 1

    def rol(x, n):
        return ((x << n) | (x >> (64 - n))) & M

    rate = 136  # 1088 bits for keccak-256
    data = bytearray(data)
    data.append(0x01)
    while len(data) % rate != 0:
        data.append(0x00)
    data[-1] ^= 0x80
    S = [[0] * 5 for _ in range(5)]
    for off in range(0, len(data), rate):
        blk = data[off:off + rate]
        for i in range(rate // 8):
            x, y = i % 5, i // 5
            S[x][y] ^= int.from_bytes(blk[i * 8:i * 8 + 8], "little")
        for rnd in range(24):
            C = [S[x][0] ^ S[x][1] ^ S[x][2] ^ S[x][3] ^ S[x][4] for x in range(5)]
            D = [C[(x - 1) % 5] ^ rol(C[(x + 1) % 5], 1) for x in range(5)]
            for x in range(5):
                for y in range(5):
                    S[x][y] ^= D[x]
            B = [[0] * 5 for _ in range(5)]
            for x in range(5):
                for y in range(5):
                    B[y][(2 * x + 3 * y) % 5] = rol(S[x][y], ROT[x][y])
            for x in range(5):
                for y in range(5):
                    S[x][y] = B[x][y] ^ ((~B[(x + 1) % 5][y]) & B[(x + 2) % 5][y]) & M
            S[0][0] ^= RC[rnd]
    out = bytearray()
    for i in range(4):  # 32 bytes
        x, y = i % 5, i // 5
        out += (S[x][y] & M).to_bytes(8, "little")
    return bytes(out[:32])


# ----------------------------- redeem: proof -> signed url ------------------
def redeem(proof):
    """Verify a purchase and mint a /dl URL for proof['id']. None => denied."""
    if not gate.enabled():
        return None
    track_id = (proof or {}).get("id")
    if paid_file(track_id) is None:
        return None
    method = proof.get("method")
    with _ledger_lock:
        led = _load_ledger()
        ok = False
        if method == "crypto":
            ok = _spend_crypto(led, proof.get("chain"), proof.get("tx"), track_id)
        elif method == "stripe":
            ok = _spend_stripe(led, proof.get("sid"), track_id)
        if ok:
            _save_ledger(led)
    return gate.mint(track_id) if ok else None


def _spend_crypto(led, chain, tx, track_id):
    if not tx or chain not in ("base", "solana"):
        return False
    key = "tx:%s:%s" % (tx, track_id)
    if led["unlocked"].get(key):
        return True  # already entitled this id with this tx -> free re-download
    need = price_cents(track_id)
    if need is None:
        return False
    need_units = need * UNITS_PER_CENT
    rem = led["crypto"].get(tx)
    if rem is None:  # first sight of this tx -> verify on-chain
        delivered = verify_base_payment(tx) if chain == "base" else verify_solana_payment(tx)
        if not delivered:
            return False
        rem = delivered
    if rem < need_units:
        return False
    led["crypto"][tx] = rem - need_units
    led["unlocked"][key] = 1
    return True


def _spend_stripe(led, sid, track_id):
    if not sid:
        return False
    key = "sid:%s:%s" % (sid, track_id)
    if led["unlocked"].get(key):
        return True
    rem = led["stripe"].get(sid)
    if rem is None:  # first sight -> verify the session with Stripe
        credits = verify_stripe_session(sid)
        if not credits:
            return False
        rem = credits
    if rem < 1:
        return False
    led["stripe"][sid] = rem - 1
    led["unlocked"][key] = 1
    return True


# ----------------------------- HTTP handler ---------------------------------
class Handler(SimpleHTTPRequestHandler):
    server_version = "midiclipz-origin/1"

    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    # never autoindex (F-MIDI001)
    def list_directory(self, path):
        self.send_error(403, "Directory listing denied")
        return None

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.send_header("x-content-type-options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path.split("?")[0] != "/api/redeem":
            self.send_error(404)
            return
        try:
            n = int(self.headers.get("content-length", 0))
            proof = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            self._json(400, {"error": "bad request"})
            return
        url = redeem(proof)
        if not url:
            self._json(403, {"error": "not entitled"})  # fail closed
            return
        self._json(200, {"url": url})

    def do_GET(self):
        from urllib.parse import urlparse, parse_qs
        u = urlparse(self.path)
        path = u.path

        # the signed download endpoint
        if path == "/dl":
            q = parse_qs(u.query)
            tid = (q.get("id") or [""])[0]
            if not gate.verify(tid, (q.get("exp") or [""])[0], (q.get("sig") or [""])[0]):
                self.send_error(403, "Invalid or expired download link")
                return
            fp = paid_file(tid)
            if not fp:
                self.send_error(404)
                return
            ext = os.path.splitext(fp)[1].lower()  # .mid | .wav
            ctype = "audio/midi" if ext == ".mid" else "audio/wav"
            data = open(fp, "rb").read()
            self.send_response(200)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(data)))
            self.send_header("content-disposition", 'attachment; filename="%s%s"' % (tid, ext))
            self.send_header("cache-control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return

        # the paid products are NEVER served directly (F-MIDI002): the .mid dir, and the
        # full-quality .wav in clips/ (the .mp3 in clips/ stays the free preview).
        rel = path.lstrip("/")
        if rel.startswith(PAID_DIR + "/") or (rel.startswith("clips/") and rel.endswith(".wav")):
            self.send_error(403, "Paid file - use /api/redeem")
            return
        if rel in (os.path.basename(LEDGER_FILE), os.path.basename(PRICES_FILE)) or rel.endswith(".py"):
            self.send_error(403)
            return

        return super().do_GET()

    def end_headers(self):
        # light defense-in-depth headers (F-MIDI006)
        self.send_header("x-content-type-options", "nosniff")
        self.send_header("x-frame-options", "DENY")
        self.send_header("referrer-policy", "no-referrer")
        super().end_headers()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    if not gate.enabled():
        sys.stderr.write(
            "WARNING: DOWNLOAD_SECRET not set — the download gate is DISABLED; "
            "paid files will 403 (fail closed). Set DOWNLOAD_SECRET to enable purchases.\n")
    httpd = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    sys.stderr.write("midiclipz origin on :%d (gate %s)\n"
                     % (port, "ON" if gate.enabled() else "OFF/fail-closed"))
    httpd.serve_forever()


if __name__ == "__main__":
    main()
