/* harness.js — load the REAL MIDI CLIPZ app (index.html + the actual data files + app.js)
 * into a jsdom DOM, with controllable wallet/payment stubs, so we can unit-test the real
 * UI/State logic exactly as it runs in the browser. No mocks of app code — only the
 * external wallet rails (SolanaPay / EthPay / window.ethereum / window.solana) are stubbed.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { JSDOM, VirtualConsole } = require("jsdom");
// optional istanbul instrumentation of app.js so we can measure real coverage of code that
// runs inside the jsdom vm context (c8/V8 coverage can't see vm-context scripts).
const INSTRUMENT = !!process.env.COVERAGE;
let _instrumenter = null;
if (INSTRUMENT) {
  const { createInstrumenter } = require("istanbul-lib-instrument");
  _instrumenter = createInstrumenter({ coverageVariable: "__coverage__", produceSourceMap: false });
}
// a fresh VirtualConsole with no listeners swallows jsdom's "Not implemented" notices
// (window.open / navigation) so the test output stays clean — those are expected in headless.
const quietConsole = new VirtualConsole();

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

// the non-module scripts app.js depends on, in index.html load order (solana.js/eth.js are
// modules / network-loaded in the browser — we substitute controllable stubs instead).
const DATA_SCRIPTS = [
  "seed.js",
  "soundfonts.js",
  "secrets.js",
  "credits.js",
  "catalog.js",
  "catalog.extra.js",
];

function loadApp(opts = {}) {
  const html = read("index.html");
  const dom = new JSDOM(html, {
    url: opts.url || "https://midi.funstuff.app/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole: quietConsole,
  });
  const { window } = dom;

  // jsdom has no Web Audio / matchMedia — app code guards blip() in try/catch, but make the
  // constructors absent cleanly so nothing throws unexpectedly.
  window.AudioContext = undefined;
  window.webkitAudioContext = undefined;

  // ---- payment-rail stubs (the ONLY app-external things we control) ----
  // tests set window.__sol / window.__eth to drive resolve/reject + capture the tx args.
  window.SolanaPay = {
    pay: (o) =>
      window.__sol && window.__sol.pay
        ? window.__sol.pay(o)
        : Promise.reject(new Error("no Solana wallet detected")),
    signMessage: (m) =>
      window.__sol && window.__sol.signMessage
        ? window.__sol.signMessage(m)
        : Promise.reject(new Error("no Solana wallet detected")),
    isReady: () => !!(window.__sol && window.__sol.ready),
  };
  window.EthPay = {
    pay: (o) =>
      window.__eth && window.__eth.pay
        ? window.__eth.pay(o)
        : Promise.reject(new Error("no Ethereum wallet detected")),
    isReady: () => !!(window.__eth && window.__eth.ready),
  };

  const ctx = dom.getInternalVMContext();

  // run the real data files, then the real app.js, in the page's global scope.
  // absolute filenames so V8/c8 coverage maps the executed code back to the real files.
  for (const f of DATA_SCRIPTS) {
    vm.runInContext(read(f), ctx, { filename: path.join(ROOT, f) });
  }
  const appPath = path.join(ROOT, "app.js");
  const appSrc = INSTRUMENT ? _instrumenter.instrumentSync(read("app.js"), appPath) : read("app.js");
  vm.runInContext(appSrc, ctx, { filename: appPath });

  // fire the boot the app waits for (it registered a DOMContentLoaded handler).
  const evt = new window.Event("DOMContentLoaded", { bubbles: true });
  window.document.dispatchEvent(evt);

  return dom;
}

// reset everything to a known clean slate between tests (same window, fresh State).
function reset(window) {
  window.localStorage.clear();
  const S = window.State;
  S.cart = [];
  S.owned = [];
  S.credits = 0;
  S.redeemed = [];
  S.priceOverride = {};
  S.dealClaimed = {};
  S.filter = "ALL";
  S.proofs = {};
  S.creditSids = [];
  S.wallets = [];
  S.save();
  // transient checkout state
  window.eval("coRemoved={};coBuyNow=null;");
  // clear injected wallets
  delete window.__sol;
  delete window.__eth;
  try { delete window.solana; } catch (e) { window.solana = undefined; }
  try { delete window.phantom; } catch (e) { window.phantom = undefined; }
  try { delete window.solflare; } catch (e) { window.solflare = undefined; }
  try { delete window.ethereum; } catch (e) { window.ethereum = undefined; }
  // close any open modals + re-render
  window.UI.closeAll();
  window.renderGrid();
  window.updateCartUI();
  window.UI.renderCredits();
}

// istanbul coverage object accumulated by the instrumented app.js in this dom (or null).
function coverageOf(dom) {
  try {
    return dom.window.__coverage__ || null;
  } catch (e) {
    return null;
  }
}

module.exports = { loadApp, reset, coverageOf, INSTRUMENT };
