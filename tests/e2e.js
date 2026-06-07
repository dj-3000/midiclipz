/* e2e.js — TRUE cross-stack end-to-end test of the purchasing→download path.
 *
 * The client unit tests mock fetch; the server unit tests call redeem() directly. This test
 * bridges them: it drives the REAL jsdom client through a purchase, takes the EXACT proof the
 * client recorded, hands it to the REAL server.py gate over HTTP, and confirms the real .mid
 * downloads — proving the client and server agree on the contract end to end. Both wallet rails
 * (Base, Solana) and the Stripe rail are exercised; the deny path is checked too.
 *
 * Run:  node tests/e2e.js
 */
const { spawn } = require("child_process");
const http = require("http");
const path = require("path");
const { loadApp, reset } = require("./harness.js");

const tick = () => new Promise((r) => setTimeout(r, 10));
let passed = 0,
  failed = 0;
function ok(cond, msg) {
  if (cond) {
    passed++;
    console.log("  \x1b[32m✓\x1b[0m " + msg);
  } else {
    failed++;
    console.log("  \x1b[31m✗\x1b[0m " + msg);
  }
}

function req(port, method, path_, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request(
      { host: "127.0.0.1", port, path: path_, method,
        headers: data ? { "content-type": "application/json", "content-length": data.length } : {} },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      },
    );
    r.on("error", reject);
    if (data) r.write(data);
    r.end();
  });
}

// drive the real client through a purchase and return the proof it recorded for `id`.
async function clientPurchase(W, id, rail) {
  reset(W);
  W.State.cart = [id];
  W.State.save();
  if (rail === "base") {
    W.__eth = { pay: () => Promise.resolve("0xE2E_BASE_TX") };
    W.ethereum = { isMetaMask: true };
  } else {
    W.__sol = { pay: () => Promise.resolve("E2E_SOL_SIG") };
    W.solana = { isPhantom: true };
  }
  W.UI.checkout();
  W.UI.payWallet();
  await tick();
  return W.State.proofs[id];
}

(async () => {
  const proc = spawn("python3", [path.join(__dirname, "_e2e_gate.py")], {
    env: { ...process.env, DOWNLOAD_SECRET: "e2e-secret" },
  });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const to = setTimeout(() => reject(new Error("gate did not start")), 8000);
    proc.stdout.on("data", (d) => {
      buf += d.toString();
      const m = buf.match(/PORT=(\d+)/);
      if (m) { clearTimeout(to); resolve(Number(m[1])); }
    });
    proc.stderr.on("data", () => {}); // swallow the startup banner
    proc.on("error", reject);
  });

  try {
    const dom = loadApp();
    const W = dom.window;
    const A = W.CATALOG[0].id;
    const B = W.CATALOG[1].id;

    console.log("cross-stack e2e (real client proof -> real server gate -> real file):");

    // ---- Base rail: client purchase -> proof -> server -> /dl -> MIDI ----
    const baseProof = await clientPurchase(W, A, "base");
    ok(baseProof && baseProof.method === "crypto" && baseProof.chain === "base",
       "client recorded a Base proof on purchase");
    const r1 = await req(port, "POST", "/api/redeem", { id: A, ...baseProof });
    const url1 = JSON.parse(r1.body).url;
    ok(r1.status === 200 && /^\/dl\?/.test(url1), "server accepted the client's Base proof -> signed URL");
    const d1 = await req(port, "GET", url1);
    ok(d1.status === 200 && d1.body.slice(0, 4).toString() === "MThd",
       "the signed URL downloads a real MIDI file (MThd)");

    // ---- Solana rail ----
    const solProof = await clientPurchase(W, B, "solana");
    const r2 = await req(port, "POST", "/api/redeem", { id: B, ...solProof });
    const url2 = JSON.parse(r2.body).url;
    const d2 = await req(port, "GET", url2);
    ok(r2.status === 200 && d2.status === 200 && d2.body.slice(0, 4).toString() === "MThd",
       "Solana proof also unlocks the real file end-to-end");

    // ---- the holographic SECRET .wav (boots, $9.99, not in CATALOG) through the gate ----
    const bootsProof = await clientPurchase(W, "boots", "base");
    ok(bootsProof && bootsProof.tx, "client buys the secret .wav track (boots)");
    const rb = await req(port, "POST", "/api/redeem", { id: "boots", ...bootsProof });
    const ub = JSON.parse(rb.body).url;
    const db = await req(port, "GET", ub);
    ok(rb.status === 200 && db.status === 200 && db.body.slice(0, 4).toString() === "RIFF",
       "the secret BOOTS.WAV downloads end-to-end as a real WAV (gated crown jewel)");
    const direct = await req(port, "GET", "/clips/boots.wav");
    ok(direct.status === 403, "the paid .wav is NOT directly downloadable (403)");

    // ---- Stripe rail: a paid session id unlocks a download ----
    const r3 = await req(port, "POST", "/api/redeem", { id: A, method: "stripe", sid: "cs_e2e" });
    const url3 = JSON.parse(r3.body).url;
    const d3 = await req(port, "GET", url3);
    ok(r3.status === 200 && d3.status === 200, "Stripe session unlocks a download end-to-end");

    // ---- deny path: no proof -> 403, and the direct file URL is forbidden ----
    const r4 = await req(port, "POST", "/api/redeem", { id: A, method: "crypto", chain: "base", tx: "" });
    ok(r4.status === 403, "empty proof is denied (403)");
    const r5 = await req(port, "GET", "/midi/" + A + ".mid");
    ok(r5.status === 403, "the paid file is NOT directly downloadable (403)");
    const r6 = await req(port, "GET", "/midi/");
    ok(r6.status === 403, "no directory listing (403)");
  } finally {
    proc.kill();
  }

  console.log(`\n${passed}/${passed + failed} e2e checks passed` +
              (failed ? `, \x1b[31m${failed} FAILED\x1b[0m` : " \x1b[32m(all green)\x1b[0m"));
  process.exit(failed ? 1 : 0);
})();
