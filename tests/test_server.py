#!/usr/bin/env python3
"""test_server.py — deterministic tests for the backend download gate (server.py).

The purchase verifiers (Stripe API / on-chain RPC) are monkeypatched so the tests
run offline and prove the GATE logic: signing, expiry, tamper-resistance, dedupe,
fail-closed denial, no-autoindex, and that paid files are never served directly.

Run:  DOWNLOAD_SECRET=test python3 tests/test_server.py
"""
import os, sys, json, time, tempfile, threading, unittest, urllib.request, urllib.error
from http.server import ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("DOWNLOAD_SECRET", "unit-test-secret")
os.environ.setdefault("DOWNLOAD_TTL", "300")
import server  # noqa: E402

# a real paid track id from the server-trusted price table
with open(os.path.join(ROOT, "prices.json")) as f:
    PRICES = json.load(f)
TID = next(iter(PRICES))
PRICE_CENTS = PRICES[TID]
PRICE_UNITS = PRICE_CENTS * server.UNITS_PER_CENT


def fresh_ledger():
    fd, p = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    os.remove(p)
    server.LEDGER_FILE = p
    return p


class GateTest(unittest.TestCase):
    def test_sign_verify_roundtrip(self):
        url = server.gate.mint(TID, now=1000)
        self.assertIn("/dl?id=%s" % TID, url)
        from urllib.parse import parse_qs, urlparse
        q = parse_qs(urlparse(url).query)
        self.assertTrue(server.gate.verify(TID, q["exp"][0], q["sig"][0], now=1000))

    def test_expired_link_rejected(self):
        url = server.gate.mint(TID, now=1000)
        from urllib.parse import parse_qs, urlparse
        q = parse_qs(urlparse(url).query)
        self.assertFalse(server.gate.verify(TID, q["exp"][0], q["sig"][0], now=10_000))

    def test_tampered_id_rejected(self):
        url = server.gate.mint(TID, now=1000)
        from urllib.parse import parse_qs, urlparse
        q = parse_qs(urlparse(url).query)
        self.assertFalse(server.gate.verify("aurora", q["exp"][0], q["sig"][0], now=1000))

    def test_tampered_sig_rejected(self):
        url = server.gate.mint(TID, now=1000)
        from urllib.parse import parse_qs, urlparse
        q = parse_qs(urlparse(url).query)
        self.assertFalse(server.gate.verify(TID, q["exp"][0], "AAAA" + q["sig"][0][4:], now=1000))

    def test_extended_exp_rejected(self):
        # bumping exp without a fresh sig must fail (sig binds the exp)
        url = server.gate.mint(TID, now=1000)
        from urllib.parse import parse_qs, urlparse
        q = parse_qs(urlparse(url).query)
        self.assertFalse(server.gate.verify(TID, str(int(q["exp"][0]) + 99999), q["sig"][0], now=1000))

    def test_disabled_gate_mints_nothing(self):
        g = server.Gate(b"", 300)
        self.assertIsNone(g.mint(TID))
        self.assertFalse(g.verify(TID, str(int(time.time()) + 300), "x"))

    def test_verify_bad_exp_type(self):
        self.assertFalse(server.gate.verify(TID, "not-a-number", "x"))

    def test_paid_file_rejects_traversal_and_junk(self):
        self.assertIsNone(server.paid_file("../server"))
        self.assertIsNone(server.paid_file("a/b"))
        self.assertIsNone(server.paid_file(".hidden"))
        self.assertIsNone(server.paid_file("nope-not-a-track"))


class RedeemTest(unittest.TestCase):
    def setUp(self):
        fresh_ledger()
        self._sol = server.verify_solana_payment
        self._base = server.verify_base_payment
        self._stripe = server.verify_stripe_session

    def tearDown(self):
        server.verify_solana_payment = self._sol
        server.verify_base_payment = self._base
        server.verify_stripe_session = self._stripe
        if os.path.exists(server.LEDGER_FILE):
            os.remove(server.LEDGER_FILE)

    def test_unknown_id_denied(self):
        self.assertIsNone(server.redeem({"id": "not-a-real-track", "method": "crypto",
                                         "chain": "base", "tx": "0xabc"}))

    def test_no_method_denied(self):
        self.assertIsNone(server.redeem({"id": TID}))

    def test_crypto_denied_when_chain_says_no(self):
        server.verify_base_payment = lambda tx: None  # tx didn't pay
        self.assertIsNone(server.redeem({"id": TID, "method": "crypto", "chain": "base", "tx": "0xno"}))

    def test_crypto_denied_when_underpaid(self):
        server.verify_base_payment = lambda tx: PRICE_UNITS - 1  # paid a hair too little
        self.assertIsNone(server.redeem({"id": TID, "method": "crypto", "chain": "base", "tx": "0xlow"}))

    def test_crypto_success_mints_working_url(self):
        server.verify_base_payment = lambda tx: PRICE_UNITS
        url = server.redeem({"id": TID, "method": "crypto", "chain": "base", "tx": "0xpaid"})
        self.assertIsNotNone(url)
        from urllib.parse import parse_qs, urlparse
        q = parse_qs(urlparse(url).query)
        self.assertTrue(server.gate.verify(TID, q["exp"][0], q["sig"][0]))

    def test_crypto_redownload_is_free_no_double_charge(self):
        calls = {"n": 0}

        def vp(tx):
            calls["n"] += 1
            return PRICE_UNITS  # exactly enough for ONE item

        server.verify_base_payment = vp
        p = {"id": TID, "method": "crypto", "chain": "base", "tx": "0xonce"}
        self.assertIsNotNone(server.redeem(p))       # first unlock: charges
        self.assertIsNotNone(server.redeem(p))       # re-download: already entitled, free
        self.assertEqual(calls["n"], 1, "chain verified once; re-download didn't re-verify/charge")

    def test_one_tx_cannot_unlock_two_items(self):
        # tx delivered exactly one item's price -> a SECOND, different item must be denied
        ids = list(PRICES.keys())
        a, b = ids[0], ids[1]
        server.verify_base_payment = lambda tx: PRICES[a] * server.UNITS_PER_CENT
        self.assertIsNotNone(server.redeem({"id": a, "method": "crypto", "chain": "base", "tx": "0xT"}))
        self.assertIsNone(server.redeem({"id": b, "method": "crypto", "chain": "base", "tx": "0xT"}),
                          "one item's payment must not unlock a different item")

    def test_solana_path(self):
        server.verify_solana_payment = lambda sig: PRICE_UNITS
        self.assertIsNotNone(server.redeem({"id": TID, "method": "crypto", "chain": "solana", "tx": "solsig"}))

    def test_stripe_success_and_decrement(self):
        server.verify_stripe_session = lambda sid: 1  # session bought 1 credit
        ids = list(PRICES.keys())
        a, b = ids[0], ids[1]
        self.assertIsNotNone(server.redeem({"id": a, "method": "stripe", "sid": "cs_1"}))
        # only 1 credit -> a DIFFERENT track is denied (credit spent)
        self.assertIsNone(server.redeem({"id": b, "method": "stripe", "sid": "cs_1"}))
        # but re-downloading the already-claimed one is free
        self.assertIsNotNone(server.redeem({"id": a, "method": "stripe", "sid": "cs_1"}))

    def test_stripe_denied_when_unpaid(self):
        server.verify_stripe_session = lambda sid: None
        self.assertIsNone(server.redeem({"id": TID, "method": "stripe", "sid": "cs_unpaid"}))

    def test_redeem_denied_when_gate_disabled(self):
        g = server.gate
        server.gate = server.Gate(b"", 300)
        try:
            self.assertIsNone(server.redeem({"id": TID, "method": "crypto", "chain": "base", "tx": "0x"}))
        finally:
            server.gate = g

    def test_spend_crypto_bad_chain_denied(self):
        self.assertIsNone(server.redeem({"id": TID, "method": "crypto", "chain": "dogecoin", "tx": "0x"}))

    def test_spend_crypto_unknown_price_denied(self):
        server.verify_base_payment = lambda tx: 10 ** 9
        orig = server._prices
        server._prices = lambda: {}  # the server doesn't sell this id (no price) -> deny
        try:
            self.assertIsNone(server.redeem({"id": TID, "method": "crypto", "chain": "base", "tx": "0xp"}))
        finally:
            server._prices = orig

    def test_spend_stripe_no_sid_denied(self):
        self.assertIsNone(server.redeem({"id": TID, "method": "stripe"}))


class VerifierTest(unittest.TestCase):
    """Exercise the REAL on-chain / Stripe verifiers with the low-level RPC mocked, so the
    keccak topic, log parsing, balance-delta, and session parsing all actually run."""

    def setUp(self):
        self._rpc = server._rpc
        import urllib.request
        self._urlopen = urllib.request.urlopen

    def tearDown(self):
        server._rpc = self._rpc
        import urllib.request
        urllib.request.urlopen = self._urlopen

    def test_keccak_transfer_topic(self):
        self.assertEqual(
            server._keccak_transfer_topic(),
            "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
        )

    def test_credits_for_cents(self):
        self.assertEqual(server._credits_for_cents(99), 5)
        self.assertEqual(server._credits_for_cents(499), 35)
        self.assertIsNone(server._credits_for_cents(1234))

    def test_prices_missing_file_yields_empty(self):
        orig = server.PRICES_FILE
        server.PRICES_FILE = "definitely-not-here.json"
        try:
            self.assertEqual(server._prices(), {})
            self.assertIsNone(server.price_cents("anything"))
        finally:
            server.PRICES_FILE = orig

    def test_base_payment_parses_usdc_transfer_to_us(self):
        topic0 = server._keccak_transfer_topic()
        to_topic = "0x" + "0" * 24 + server.RECIP_BASE[2:]
        receipt = {
            "status": "0x1",
            "logs": [{
                "address": server.USDC_BASE,
                "topics": [topic0, "0x" + "0" * 64, to_topic],
                "data": hex(250000),
            }],
        }
        server._rpc = lambda url, payload, timeout=12: {"result": receipt}
        self.assertEqual(server.verify_base_payment("0xtx"), 250000)

    def test_base_payment_ignores_transfer_to_someone_else(self):
        topic0 = server._keccak_transfer_topic()
        other = "0x" + "0" * 24 + "dead" * 10
        receipt = {"status": "0x1", "logs": [{"address": server.USDC_BASE,
                   "topics": [topic0, "0x" + "0" * 64, other], "data": hex(250000)}]}
        server._rpc = lambda *a, **k: {"result": receipt}
        self.assertIsNone(server.verify_base_payment("0xtx"))

    def test_base_payment_none_on_failed_tx(self):
        server._rpc = lambda *a, **k: {"result": {"status": "0x0", "logs": []}}
        self.assertIsNone(server.verify_base_payment("0xtx"))

    def test_base_payment_none_on_rpc_error(self):
        def boom(*a, **k):
            raise RuntimeError("rpc down")
        server._rpc = boom
        self.assertIsNone(server.verify_base_payment("0xtx"))

    def test_solana_payment_balance_delta(self):
        res = {"meta": {"err": None,
               "preTokenBalances": [{"owner": server.RECIP_SOL, "mint": server.USDC_SOL,
                                     "uiTokenAmount": {"amount": "0"}}],
               "postTokenBalances": [{"owner": server.RECIP_SOL, "mint": server.USDC_SOL,
                                      "uiTokenAmount": {"amount": "250000"}}]}}
        server._rpc = lambda *a, **k: {"result": res}
        self.assertEqual(server.verify_solana_payment("sig"), 250000)

    def test_solana_payment_none_on_tx_error(self):
        server._rpc = lambda *a, **k: {"result": {"meta": {"err": "fail"}}}
        self.assertIsNone(server.verify_solana_payment("sig"))

    def test_solana_payment_none_when_no_credit(self):
        res = {"meta": {"err": None, "preTokenBalances": [], "postTokenBalances": []}}
        server._rpc = lambda *a, **k: {"result": res}
        self.assertIsNone(server.verify_solana_payment("sig"))

    def _mock_stripe(self, payload):
        import io, urllib.request

        class FakeResp(io.BytesIO):
            def __enter__(s):
                return s

            def __exit__(s, *a):
                return False

        urllib.request.urlopen = lambda req, timeout=12: FakeResp(json.dumps(payload).encode())

    def test_stripe_session_paid_maps_to_credits(self):
        server.STRIPE_KEY = "sk_test_x"
        self._mock_stripe({"payment_status": "paid", "amount_total": 99})
        self.assertEqual(server.verify_stripe_session("cs_1"), 5)

    def test_stripe_session_unpaid_is_none(self):
        server.STRIPE_KEY = "sk_test_x"
        self._mock_stripe({"payment_status": "unpaid", "amount_total": 99})
        self.assertIsNone(server.verify_stripe_session("cs_1"))

    def test_stripe_session_none_without_key(self):
        server.STRIPE_KEY = ""
        self.assertIsNone(server.verify_stripe_session("cs_1"))

    def test_solana_none_on_rpc_exception(self):
        def boom(*a, **k):
            raise RuntimeError("rpc down")
        server._rpc = boom
        self.assertIsNone(server.verify_solana_payment("sig"))

    def test_stripe_none_on_exception(self):
        server.STRIPE_KEY = "sk_test_x"
        import urllib.request
        def boom(*a, **k):
            raise RuntimeError("stripe down")
        urllib.request.urlopen = boom
        self.assertIsNone(server.verify_stripe_session("cs_1"))


class HttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fresh_ledger()
        cls._base = server.verify_base_payment
        server.verify_base_payment = lambda tx: 10 ** 9  # plenty for any track incl. aurora ($9.99)
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.port = cls.httpd.server_address[1]
        cls.t = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.t.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        server.verify_base_payment = cls._base  # restore (don't leak the stub to later tests)
        if os.path.exists(server.LEDGER_FILE):
            os.remove(server.LEDGER_FILE)

    def url(self, p):
        return "http://127.0.0.1:%d%s" % (self.port, p)

    def get(self, p):
        try:
            r = urllib.request.urlopen(self.url(p), timeout=5)
            return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def post(self, p, obj):
        req = urllib.request.Request(self.url(p), data=json.dumps(obj).encode(),
                                     headers={"content-type": "application/json"})
        try:
            r = urllib.request.urlopen(req, timeout=5)
            return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            raw = e.read() or b"{}"
            try:
                return e.code, json.loads(raw)
            except Exception:
                return e.code, {}  # non-JSON error page (e.g. 404)

    def test_direct_paid_file_is_403(self):
        code, _ = self.get("/midi/%s.mid" % TID)
        self.assertEqual(code, 403, "paid .mid must never be served directly")

    def test_no_autoindex(self):
        code, _ = self.get("/midi/")
        self.assertEqual(code, 403, "directory listing must be denied")
        code2, _ = self.get("/clips/")
        self.assertEqual(code2, 403)

    def test_ledger_and_prices_not_served(self):
        self.assertEqual(self.get("/" + os.path.basename(server.LEDGER_FILE))[0], 403)
        self.assertEqual(self.get("/prices.json")[0], 403)
        self.assertEqual(self.get("/server.py")[0], 403)

    def test_dl_without_token_403(self):
        self.assertEqual(self.get("/dl?id=%s" % TID)[0], 403)

    def test_dl_with_forged_token_403(self):
        exp = int(time.time()) + 300
        self.assertEqual(self.get("/dl?id=%s&exp=%d&sig=forged" % (TID, exp))[0], 403)

    def test_redeem_then_download_end_to_end(self):
        code, body = self.post("/api/redeem", {"id": TID, "method": "crypto",
                                               "chain": "base", "tx": "0xhttp"})
        self.assertEqual(code, 200)
        self.assertIn("url", body)
        dcode, data = self.get(body["url"])
        self.assertEqual(dcode, 200)
        self.assertEqual(data[:4], b"MThd", "served a real MIDI file")

    def test_redeem_denied_is_403_no_url(self):
        server.verify_base_payment = lambda tx: None
        code, body = self.post("/api/redeem", {"id": TID, "method": "crypto",
                                               "chain": "base", "tx": "0xnope"})
        self.assertEqual(code, 403)
        self.assertNotIn("url", body)
        server.verify_base_payment = lambda tx: 10 ** 9  # restore the class stub (covers any price)

    def test_static_site_still_served(self):
        code, body = self.get("/index.html")
        self.assertEqual(code, 200)
        self.assertIn(b"MIDI", body)

    def test_every_priced_track_has_a_downloadable_file(self):
        # no track the server SELLS may be missing its .mid (incl. the secret/premium tracks)
        missing = [tid for tid in PRICES if server.paid_file(tid) is None]
        self.assertEqual(missing, [], "priced tracks with no file: " + str(missing))

    def test_redeem_serves_the_secret_wav_track(self):
        # boots ($9.99, the holographic "crown jewel") is a .wav secret — prove the gate
        # serves the WAV (not a .mid) end to end, with the right content type.
        self.assertIn("boots", PRICES, "boots must be in the server price table")
        code, body = self.post("/api/redeem", {"id": "boots", "method": "crypto",
                                               "chain": "base", "tx": "0xboots"})
        self.assertEqual(code, 200)
        dcode, data = self.get(body["url"])
        self.assertEqual(dcode, 200)
        self.assertEqual(data[:4], b"RIFF", "boots.wav is a real WAV (RIFF header)")

    def test_paid_wav_not_directly_downloadable_but_mp3_preview_is(self):
        # the full .wav is the paid product (gated); the .mp3 is the free preview (served).
        self.assertEqual(self.get("/clips/boots.wav")[0], 403, "paid .wav must not be direct")
        self.assertEqual(self.get("/clips/boots.mp3")[0], 200, "the .mp3 preview is free")

    def test_post_to_wrong_path_is_404(self):
        self.assertEqual(self.post("/api/other", {})[0], 404)

    def test_post_bad_json_is_400(self):
        req = urllib.request.Request(self.url("/api/redeem"), data=b"{not json",
                                     headers={"content-type": "application/json"})
        try:
            urllib.request.urlopen(req, timeout=5)
            code = 200
        except urllib.error.HTTPError as e:
            code = e.code
        self.assertEqual(code, 400)

    def test_dl_valid_signature_but_missing_file_is_404(self):
        url = server.gate.mint("ghosttrack")  # correctly signed, but no such .mid exists
        self.assertEqual(self.get(url)[0], 404)


if __name__ == "__main__":
    unittest.main(verbosity=2)
