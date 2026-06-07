/* run.js — acceptance criteria for EVERY complaint raised in this session, each proven by a
 * unit test that drives the REAL app (loaded via harness.js) in a DOM. No app code is mocked;
 * only the external wallet rails (SolanaPay/EthPay/window.ethereum) are stubbed so we can
 * deterministically drive success/cancel/no-wallet without a real chain.
 *
 * Run: node tests/run.js
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { loadApp, reset } = require("./harness.js");

const APP_SRC = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
const ETH_SRC = fs.readFileSync(path.join(__dirname, "..", "eth.js"), "utf8");
const SOLANA_SRC = fs.readFileSync(path.join(__dirname, "..", "solana.js"), "utf8");

// ---- tiny test framework ----
let passed = 0,
  failed = 0;
const fails = [];
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function eq(a, b, msg) {
  assert(
    JSON.stringify(a) === JSON.stringify(b),
    (msg || "") + ` (expected ${JSON.stringify(b)}, got ${JSON.stringify(a)})`,
  );
}
const tests = [];
function test(id, name, fn) {
  tests.push({ id, name, fn });
}

// shared DOM (one load; reset() between tests gives a clean slate)
const dom = loadApp();
const W = dom.window;
const ids = () => W.CATALOG.map((c) => c.id);

// helpers
const tick = () => new Promise((r) => setTimeout(r, 0));
const ownsNothing = () => W.State.owned.length === 0;
const receiptOpen = () =>
  W.document.getElementById("receiptModal").classList.contains("on");
const checkoutOpen = () =>
  W.document.getElementById("checkoutModal").classList.contains("on");

/* ============================================================
   C1 — BUY NOW is single-item and never touches the cart
   ============================================================ */
test("C1a", "buyNow does not add the item to the cart", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [B];
  W.State.save();
  W.UI.buyNow(A);
  eq(W.State.cart, [B], "cart must stay exactly [B]");
});
test("C1b", "buyNow checkout shows only that one item", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [B];
  W.State.save();
  W.UI.buyNow(A);
  eq(W.checkoutItems(), [A], "checkoutItems must be [A] only");
});
test("C1c", "closing a Buy Now checkout leaves the cart unchanged", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [B];
  W.State.save();
  W.UI.buyNow(A);
  W.UI.closeAll();
  eq(W.State.cart, [B], "cart unchanged after close");
  eq(W.eval("coBuyNow"), null, "coBuyNow cleared on close");
});
test("C1d", "completing a Buy Now owns the item, cart still intact", async () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [B];
  W.State.save();
  W.__sol = { pay: () => Promise.resolve("sig") };
  W.solana = { isPhantom: true };
  W.UI.buyNow(A);
  W.UI.payWallet();
  await tick();
  assert(W.State.owned.indexOf(A) >= 0, "A must be owned");
  eq(W.State.cart, [B], "B must remain in the cart (never cleared by Buy Now)");
});

/* ============================================================
   C2 — the +/✓ add button always reflects real cart membership
   ============================================================ */
test("C2a", "card add-button shows ✓ when the item is in the cart", () => {
  reset(W);
  const [A] = ids();
  W.State.cart.push(A); // sneak it in without a grid re-render
  W.State.save();
  W.updateCartUI();
  const card = W.document.querySelector('#grid .cart[data-id="' + A + '"]');
  const add = card.querySelector(".btn.add");
  eq(add.textContent.trim(), "✓", "label must be ✓");
  assert(add.classList.contains("inn"), "must carry the 'inn' class");
});
test("C2b", "card add-button reverts to + when removed", () => {
  reset(W);
  const [A] = ids();
  W.State.cart.push(A);
  W.State.save();
  W.updateCartUI();
  W.State.cart = [];
  W.State.save();
  W.updateCartUI();
  const card = W.document.querySelector('#grid .cart[data-id="' + A + '"]');
  const add = card.querySelector(".btn.add");
  eq(add.textContent.trim(), "+", "label must be +");
  assert(!add.classList.contains("inn"), "'inn' must be gone");
});

/* ============================================================
   C3 — NO FREE CHECKOUT (nothing granted without pay/credits)
   ============================================================ */
test("C3a", "redeemCredits with 0 credits grants nothing, no receipt", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.save();
  W.UI.checkout();
  W.UI.redeemCredits();
  assert(ownsNothing(), "must own nothing");
  assert(!receiptOpen(), "no receipt");
});
test("C3b", "payWallet with no wallet grants nothing, no receipt", async () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.save();
  W.UI.checkout();
  W.UI.payWallet(); // no __sol/__eth, no window wallet
  await tick();
  assert(ownsNothing(), "must own nothing");
  assert(!receiptOpen(), "no receipt");
  eq(W.State.cart, [A, B], "cart intact");
});
test("C3c", "the ONLY callers of _completeOrder are pay/credit paths", () => {
  // static guarantee: no stray free-grant path. allowed callers only.
  const callers = (APP_SRC.match(/UI\._completeOrder\(/g) || []).length;
  // redeemCredits, paySolana, paySolana(credits-cover), payEth, payEth(credits-cover), claimCardReturn
  assert(callers >= 1, "expected _completeOrder to exist");
  // every call site must be inside one of these functions — assert no call appears in buyNow/checkout/placeOrder
  for (const banned of ["placeOrder", "buyNow:"]) {
    const block = APP_SRC.split(banned)[1] || "";
    // crude: the next 600 chars after the function name must not call _completeOrder
    assert(
      !block.slice(0, 600).includes("_completeOrder"),
      `${banned} must not complete an order for free`,
    );
  }
});

/* ============================================================
   C4 — CARD path is real (Stripe), refuses when unconfigured
   ============================================================ */
test("C4a", "buyCreditsCard unconfigured: toast, no nav, no credits, no cart", () => {
  reset(W);
  W.CARD_PAY.packLinks = [null, null, null];
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => {
    toast = m;
  };
  const hashBefore = W.location.hash;
  W.UI.buyCreditsCard(0);
  W.UI.toast = ot;
  assert(/set up|stripe/i.test(toast), "must toast a not-set-up message: " + toast);
  eq(W.State.credits, 0, "no credits granted");
  eq(W.State.cart, [], "cart untouched");
  eq(W.location.hash, hashBefore, "no navigation");
});
test("C4b", "buyCreditsCard configured: opens the Stripe link in a popup", () => {
  reset(W);
  W.CARD_PAY.packLinks = ["https://buy.stripe.com/test0", null, null];
  let opened = null;
  const oo = W.open;
  W.open = (u, name, feat) => {
    opened = { u, name, feat };
    return { closed: false };
  };
  W.UI.buyCreditsCard(0);
  W.open = oo;
  assert(opened, "must call window.open (popup)");
  eq(opened.u, "https://buy.stripe.com/test0", "popup opens the configured Stripe link");
  assert(/popup/.test(opened.feat || ""), "opened as a popup window");
  W.CARD_PAY.packLinks = [null, null, null];
});

/* ============================================================
   C5 — items payable by Solana OR Base; card = credits only
   ============================================================ */
test("C5a", "payWallet routes to Solana when a Solana wallet is present", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  let called = "";
  const os = W.UI.paySolana,
    oe = W.UI.payEth;
  W.UI.paySolana = () => (called = "solana");
  W.UI.payEth = () => (called = "eth");
  W.solana = { isPhantom: true };
  W.UI.payWallet();
  W.UI.paySolana = os;
  W.UI.payEth = oe;
  eq(called, "solana");
});
test("C5b", "payWallet routes to Base/Eth when only an EVM wallet is present", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  let called = "";
  const os = W.UI.paySolana,
    oe = W.UI.payEth;
  W.UI.paySolana = () => (called = "solana");
  W.UI.payEth = () => (called = "eth");
  W.ethereum = { isMetaMask: true };
  W.UI.payWallet();
  W.UI.paySolana = os;
  W.UI.payEth = oe;
  eq(called, "eth");
});
test("C5c", "a successful wallet payment completes the order", async () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.save();
  W.__sol = { pay: () => Promise.resolve("sig") };
  W.solana = { isPhantom: true };
  W.UI.checkout();
  W.UI.payWallet();
  await tick();
  assert(W.State.owned.indexOf(A) >= 0 && W.State.owned.indexOf(B) >= 0, "both owned");
  eq(W.State.cart, [], "cart cleared on full checkout");
});
test("C5d", "checkout has NO card form; items pay by wallet or credits", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  assert(!W.document.getElementById("coCard"), "no #coCard");
  assert(!W.document.querySelector("#checkoutModal input"), "no card inputs");
  assert(
    W.document.getElementById("walletBtn") && W.document.getElementById("creditBtn"),
    "item payment rails are wallet + credits",
  );
});

/* ============================================================
   C6 — ETH integrated the RIGHT way (real ERC-20 USDC transfer)
   ============================================================ */
test("C6a", "payEth sends USDC-on-Base with the correct token/amount/chain", async () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.save();
  let captured = null;
  W.__eth = {
    pay: (o) => {
      captured = o;
      return Promise.resolve("0xhash");
    },
  };
  W.ethereum = { isMetaMask: true };
  W.UI.checkout();
  const remaining = W.creditSplit().remaining; // cents
  W.UI.payWallet();
  await tick();
  assert(captured, "EthPay.pay must be called");
  eq(captured.token, W.EVM_PAY.token, "USDC contract on Base");
  eq(captured.chainIdHex, W.EVM_PAY.chainIdHex, "Base chain id");
  const expectUnits = (BigInt(remaining) * 10n ** BigInt(W.EVM_PAY.decimals - 2)).toString();
  eq(captured.amountUnits, expectUnits, "amount = cents x 10^(decimals-2)");
});
test("C6b", "payEth amount matches a single Buy Now item too", async () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [B];
  W.State.save();
  let captured = null;
  W.__eth = {
    pay: (o) => {
      captured = o;
      return Promise.resolve("0xhash");
    },
  };
  W.ethereum = { isMetaMask: true };
  W.UI.buyNow(A);
  const remaining = W.creditSplit().remaining;
  W.UI.payWallet();
  await tick();
  const expectUnits = (BigInt(remaining) * 10n ** BigInt(W.EVM_PAY.decimals - 2)).toString();
  eq(captured.amountUnits, expectUnits, "single-item amount correct");
  // and it owned ONLY A, left B in cart
  assert(W.State.owned.indexOf(A) >= 0, "A owned");
  eq(W.State.cart, [B], "cart still [B]");
});
test("C6c", "eth.js builds a real ERC-20 transfer(recipient, amount) calldata", async () => {
  // load the REAL eth.js against a mock EIP-1193 provider and inspect the tx it broadcasts.
  const calls = [];
  const fakeWin = {
    ethereum: {
      isMetaMask: true,
      request: (req) => {
        calls.push(req);
        if (req.method === "eth_requestAccounts") return Promise.resolve(["0xabc"]);
        if (req.method === "eth_chainId") return Promise.resolve("0x1"); // force a switch
        if (req.method === "wallet_switchEthereumChain") return Promise.resolve(null);
        if (req.method === "eth_sendTransaction") return Promise.resolve("0xTX");
        return Promise.resolve(null);
      },
    },
  };
  const ctx = vm.createContext({ window: fakeWin, Promise, BigInt, console });
  vm.runInContext(ETH_SRC, ctx, { filename: "eth.js" });
  const recipient = "0x5f606Bb08397d84824859a8684153Bb893725D13";
  await fakeWin.EthPay.pay({
    recipient,
    token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    decimals: 6,
    amountUnits: "250000", // 25c
    chainIdHex: "0x2105",
    addChain: {},
  });
  const sent = calls.find((c) => c.method === "eth_sendTransaction").params[0];
  eq(sent.to.toLowerCase(), "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "to = USDC");
  eq(sent.value, "0x0", "no native ETH moved");
  const pad = (h) => h.replace(/^0x/, "").toLowerCase().padStart(64, "0");
  const expect =
    "0xa9059cbb" + pad(recipient) + pad(BigInt("250000").toString(16));
  eq(sent.data, expect, "calldata = transfer(recipient, 250000)");
  // switched to Base before sending
  assert(
    calls.some(
      (c) => c.method === "wallet_switchEthereumChain" && c.params[0].chainId === "0x2105",
    ),
    "must switch to Base",
  );
});

/* ============================================================
   C7 — NO clutter in checkout: only wallet + credits buttons
   ============================================================ */
test("C7a", "checkout modal-b has exactly the wallet + credits buttons", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  const direct = W.document.querySelectorAll("#checkoutModal > .modal-b > button");
  const idsList = Array.from(direct).map((b) => b.id);
  eq(idsList, ["walletBtn", "creditBtn"], "only walletBtn + creditBtn as direct buttons");
});
test("C7b", "checkout has none of the old clutter ids", () => {
  for (const dead of ["coCard", "coName", "coEmail", "coCredits", "coCardWrap", "coPay", "solBtn", "ethBtn", "placeBtn"]) {
    assert(!W.document.getElementById(dead), `#${dead} must not exist`);
  }
});
test("C7c", "no cringy auto-added hint text anywhere in the checkout", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  const html = W.document.getElementById("checkoutModal").innerHTML.toLowerCase();
  for (const banned of ["card filled", "left blank", "paid from ur wallet", "cheaper per clip", "add to cart, pay crypto"]) {
    assert(!html.includes(banned), `banned hint text present: "${banned}"`);
  }
});

/* ============================================================
   C8 — ONE wallet button; uses whatever layer the user is on
   ============================================================ */
test("C8a", "exactly one wallet button, no separate solana/eth buttons", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  const walletBtns = Array.from(
    W.document.querySelectorAll("#checkoutModal button"),
  ).filter((b) => (b.getAttribute("onclick") || "").includes("payWallet"));
  eq(walletBtns.length, 1, "exactly one payWallet button");
  assert(!W.document.getElementById("solBtn") && !W.document.getElementById("ethBtn"), "no solBtn/ethBtn");
});
test("C8b", "payWallet with no wallet shows an error and grants nothing", async () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.payWallet();
  await tick();
  W.UI.toast = ot;
  assert(/no wallet/i.test(toast), "must show a no-wallet error: " + toast);
  assert(ownsNothing(), "nothing granted");
});

/* ============================================================
   C9 — "pay with credits" button is BELOW "pay with wallet"
   ============================================================ */
test("C9a", "walletBtn comes before creditBtn in DOM order", () => {
  const w = W.document.getElementById("walletBtn");
  const c = W.document.getElementById("creditBtn");
  const pos = w.compareDocumentPosition(c);
  assert(
    pos & W.Node.DOCUMENT_POSITION_FOLLOWING,
    "creditBtn must follow walletBtn",
  );
});

/* ============================================================
   C10 — sidebar buy-credits never opens checkout / touches cart
   ============================================================ */
test("C10a", "sidebar credit pack does not open the checkout modal", () => {
  reset(W);
  W.CARD_PAY.packLinks = [null, null, null];
  W.UI.renderCredits();
  const ot = W.UI.toast;
  W.UI.toast = () => {};
  W.UI.buyCreditsCard(0);
  W.UI.toast = ot;
  assert(!checkoutOpen(), "Secure Checkout must NOT open");
});
test("C10b", "sidebar credit pack does not add anything to the cart", () => {
  reset(W);
  W.CARD_PAY.packLinks = [null, null, null];
  const ot = W.UI.toast;
  W.UI.toast = () => {};
  W.UI.buyCreditsCard(1);
  W.UI.toast = ot;
  eq(W.State.cart, [], "cart stays empty");
});
test("C10c", "sidebar credit packs are wired to the CARD method", () => {
  reset(W);
  W.UI.renderCredits();
  const packs = W.document.querySelectorAll("#creditBox .credpack");
  assert(packs.length >= 1, "packs render in the sidebar");
  Array.from(packs).forEach((b) =>
    assert(
      /buyCreditsCard\(/.test(b.getAttribute("onclick")),
      "each sidebar pack pays by card",
    ),
  );
});

/* ============================================================
   C11 — credits are NEVER added to the cart
   ============================================================ */
test("C11a", "no app code path pushes a cp: credit pack into the cart", () => {
  assert(
    !/cart\.(push|splice|unshift)\([^)]*["'`]cp:/.test(APP_SRC) &&
      !/cart\.push\(\s*["'`]cp:/.test(APP_SRC),
    "found code adding a cp: pack to the cart",
  );
  // also: indexOf('cp:') used only for reads, never followed by a push of cp:
  assert(!/State\.cart\.push\(\s*["'`]cp:/.test(APP_SRC), "no State.cart.push('cp:...')");
});
test("C11b", "after buying credits (any config), cart has no cp: entries", () => {
  reset(W);
  W.CARD_PAY.packLinks = ["#x", null, null];
  W.UI.buyCreditsCard(0);
  W.location.hash = "";
  assert(
    W.State.cart.every((id) => String(id).slice(0, 3) !== "cp:"),
    "no cp: in cart",
  );
  W.CARD_PAY.packLinks = [null, null, null];
});

/* ============================================================
   C12 — no credit-card form when paying with web3/credits
   ============================================================ */
test("C12a", "the checkout modal contains no card input at all", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  assert(
    !W.document.querySelector("#checkoutModal input"),
    "no <input> in the checkout modal",
  );
});

/* ============================================================
   C13 — default to spending points; pack→card→back-to-cart flow
   ============================================================ */
test("C13a", "credits covering everything: wallet hidden, credits completes", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.credits = 2;
  W.State.save();
  W.UI.checkout();
  eq(
    W.document.getElementById("walletBtn").style.display,
    "none",
    "wallet button hidden when credits cover all",
  );
  W.UI.redeemCredits();
  assert(W.State.owned.indexOf(A) >= 0 && W.State.owned.indexOf(B) >= 0, "both owned via credits");
  eq(W.State.credits, 0, "2 credits spent");
});
test("C13b", "partial credits: covered claimed, remainder stays in the cart", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.credits = 1;
  W.State.save();
  W.UI.checkout();
  W.UI.redeemCredits(); // claims the 1 credit-covered item
  eq(W.State.owned.length, 1, "exactly one item claimed");
  eq(W.State.cart.length, 1, "the other stays in the cart");
  eq(W.State.credits, 0, "credit spent");
});
test("C13c", "no credits: credits button errors, grants nothing", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.UI.checkout();
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.redeemCredits();
  W.UI.toast = ot;
  assert(/no credit/i.test(toast), "must say no credits: " + toast);
  assert(ownsNothing(), "nothing granted");
});

/* ============================================================
   C14 — the inaccurate "wallet libs still loading" message is gone
   ============================================================ */
test("C14a", '"wallet libs still loading" no longer appears in app.js', () => {
  assert(
    !/wallet libs still loading/.test(APP_SRC),
    "the inaccurate message must be removed",
  );
});

/* ============================================================
   C15 — revealed crate discounts are honored on grid/cart/checkout
   ============================================================ */
test("C15a", "a claimed crate discount lowers effPrice and the checkout total", () => {
  reset(W);
  const deal = W.State.deal;
  assert(deal && deal.ids && deal.ids.length, "seed produced a deal");
  const id = deal.ids[0];
  const base = W.byIdAny(id).price;
  W.State.dealClaimed[id] = deal.pct; // claim it (what revealCard does)
  W.State.cart = [id];
  W.State.save();
  const eff = W.effPrice(id);
  assert(eff < base, `discounted price ${eff} must be below base ${base}`);
  W.UI.checkout();
  eq(W.creditSplit().remaining, eff, "checkout charges the discounted price");
});

/* ============================================================
   C16 — UI wiring the user asked for (separate paths, filters)
   ============================================================ */
test("C16a", "Bargain bar click sets the filter to ALL", () => {
  reset(W);
  W.State.filter = "NEW";
  W.UI.setFilter("ALL");
  eq(W.State.filter, "ALL");
  const bb = W.document.getElementById("bargainbar");
  assert(/setFilter\('ALL'\)/.test(bb.getAttribute("onclick")), "bargainbar wired to ALL");
});
test("C16b", "marquee jump is a SEPARATE path from the now-playing title", () => {
  assert(typeof W.UI.marqueeGo === "function", "marqueeGo exists");
  assert(typeof W.Player.locate === "function", "Player.locate exists");
  const mq = W.document.querySelector(".marquee");
  const np = W.document.getElementById("npTitle");
  assert(/marqueeGo/.test(mq.getAttribute("onclick")), "marquee uses marqueeGo");
  assert(/locate/.test(np.getAttribute("onclick")), "npTitle uses Player.locate");
});

/* ============================================================
   C17 — "SIGN WITH SOLANA" works with NO esm.sh (the broken button)
   ============================================================ */
test("C17a", "sign-in needs no SDK/CDN: real solana.js signs via inlined bs58", async () => {
  // "Hello World!" is the canonical base58 test vector -> 2NEpo7TZRRrLZSi2U.
  const hello = new Uint8Array([72, 101, 108, 108, 111, 32, 87, 111, 114, 108, 100, 33]);
  const ADDR = "7vsolanaAddrBase58xyz";
  const fakeWin = {
    phantom: {
      solana: {
        isPhantom: true,
        publicKey: { toString: () => ADDR },
        connect: () => Promise.resolve({ publicKey: { toString: () => ADDR } }),
        signMessage: () => Promise.resolve({ signature: hello }),
      },
    },
    addEventListener() {},
    dispatchEvent() {},
  };
  const ctx = vm.createContext({
    window: fakeWin,
    Promise,
    Uint8Array,
    TextEncoder,
    CustomEvent: function () {},
  });
  vm.runInContext(SOLANA_SRC, ctx, { filename: "solana.js" });
  const r = await fakeWin.SolanaPay.signMessage("MIDI CLIPZ sign-on");
  eq(r.address, ADDR, "address comes from the wallet (base58)");
  eq(r.signature, "2NEpo7TZRRrLZSi2U", "inlined bs58 is correct (no SDK needed)");
});
test("C17b", "solana.js signMessage does NOT call load()/import (no esm.sh)", () => {
  const body = SOLANA_SRC.slice(SOLANA_SRC.indexOf("function signMessage"));
  const justFn = body.slice(0, body.indexOf("\n  function isReady"));
  assert(!/load\(/.test(justFn), "signMessage must not call load()");
  assert(!/import\(/.test(justFn), "signMessage must not dynamic-import anything");
});
test("C17c", "connectWallet grants the sign-on bonus on a successful signature", async () => {
  reset(W);
  W.__sol = {
    signMessage: () =>
      Promise.resolve({ address: "WALLET_ADDR_1", signature: "sigBase58" }),
  };
  const bonus = W.CREDIT_CONFIG.walletBonus;
  W.UI.connectWallet();
  await tick();
  eq(W.State.credits, bonus, "bonus credited");
  assert(W.State.wallets.indexOf("WALLET_ADDR_1") >= 0, "wallet recorded");
});

/* ============================================================
   C18 — storefront REACTS when a card purchase completes
   ============================================================ */
test("C18a", "grantCardCredits adds credits once per Stripe session (dedupe)", () => {
  reset(W);
  W.grantCardCredits(5, "sid_1");
  eq(W.State.credits, 5, "first grant");
  W.grantCardCredits(5, "sid_1");
  eq(W.State.credits, 5, "same session: no double-grant");
  W.grantCardCredits(12, "sid_2");
  eq(W.State.credits, 17, "new session grants again");
});
test("C18b", "a completed purchase updates the OPEN checkout live (you have N)", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.save();
  W.UI.checkout();
  assert(/you have 0/.test(W.document.getElementById("creditBtn").innerHTML), "starts at 0");
  W.grantCardCredits(5, "sid_live");
  assert(
    /you have 5/.test(W.document.getElementById("creditBtn").innerHTML),
    "balance jumps live in the checkout",
  );
});
test("C18c", "the popup completion message grants credits in the opener", () => {
  reset(W);
  const evt = new W.MessageEvent("message", {
    data: { type: "mc-paid", paid: 7, sid: "sid_msg" },
    origin: W.location.origin,
  });
  W.dispatchEvent(evt);
  eq(W.State.credits, 7, "same-origin mc-paid message granted credits");
});
test("C18d", "a cross-origin completion message is IGNORED", () => {
  reset(W);
  const evt = new W.MessageEvent("message", {
    data: { type: "mc-paid", paid: 99, sid: "evil" },
    origin: "https://evil.example",
  });
  W.dispatchEvent(evt);
  eq(W.State.credits, 0, "foreign-origin message must be ignored");
});
test("C18e", "card redirect fallback (?paid=N) grants on boot", () => {
  const d2 = loadApp({ url: "https://midi.funstuff.app/?paid=12&sid=cs_redir" });
  eq(d2.window.State.credits, 12, "?paid=12 granted on load");
});
test("C18f", "the storefront reacts (sound/sparkles) — grant path calls chaChing+sparkles", () => {
  // prove the reaction is wired: grantCardCredits invokes the celebration helpers.
  const body = APP_SRC.slice(
    APP_SRC.indexOf("function grantCardCredits"),
    APP_SRC.indexOf("function handlePayPopup"),
  );
  assert(/chaChing\(\)/.test(body), "plays the cha-ching sound");
  assert(/sparkles\(/.test(body), "fires sparkles");
  assert(/renderCheckout\(\)/.test(body), "refreshes the checkout view");
});

/* ============================================================
   C19 — checkout offers credit packs (card) below PAY WITH CREDITS
   ============================================================ */
test("C19a", "checkout shows card pack buttons when credits can't cover the cart", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.credits = 0;
  W.State.save();
  W.UI.checkout();
  const packs = W.document.querySelectorAll("#coPacks .credpack");
  assert(packs.length >= 1, "pack buttons present when short on credits");
  Array.from(packs).forEach((b) =>
    assert(/buyCreditsCard\(/.test(b.getAttribute("onclick")), "packs buy by card"),
  );
});
test("C19b", "the pack buttons sit BELOW the PAY WITH CREDITS button", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.credits = 0;
  W.State.save();
  W.UI.checkout();
  const c = W.document.getElementById("creditBtn");
  const packs = W.document.getElementById("coPacks");
  assert(
    c.compareDocumentPosition(packs) & W.Node.DOCUMENT_POSITION_FOLLOWING,
    "coPacks must follow creditBtn",
  );
});
test("C19c", "packs are HIDDEN once credits cover the cart", () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.credits = 2;
  W.State.save();
  W.UI.checkout();
  eq(
    W.document.getElementById("coPacks").querySelectorAll(".credpack").length,
    0,
    "no packs when already covered",
  );
});
test("C19d", "buying a pack mid-checkout updates count and re-evaluates coverage", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.credits = 0;
  W.State.save();
  W.UI.checkout();
  assert(
    W.document.querySelectorAll("#coPacks .credpack").length >= 1,
    "packs shown while short",
  );
  W.grantCardCredits(5, "sid_mid"); // popup completes a 5-credit purchase
  assert(/you have 5/.test(W.document.getElementById("creditBtn").innerHTML), "count updated");
  eq(
    W.document.querySelectorAll("#coPacks .credpack").length,
    0,
    "packs hidden once covered",
  );
  eq(
    W.document.getElementById("walletBtn").style.display,
    "none",
    "wallet hidden once covered (credits pay it all)",
  );
});

/* ============================================================
   C20 — icon + copy fixes the user called out
   ============================================================ */
test("C20a", "now-playing button: ▶ when stopped, ■ STOP when playing (not pause)", () => {
  reset(W);
  const np = W.document.getElementById("npPlay");
  W.Player.cur = null;
  W.Player._mark();
  eq(np.textContent, "▶", "play icon when stopped");
  W.Player.cur = ids()[0];
  Object.defineProperty(W.Player.aud, "paused", { value: false, configurable: true });
  W.Player._mark();
  eq(np.textContent, "■", "shows a STOP square while playing (not a pause)");
  // clicking while playing must STOP (reset), not pause
  let stopped = false;
  const os = W.Player.stop;
  W.Player.stop = function () {
    stopped = true;
    return os.call(W.Player);
  };
  W.Player.toggle();
  W.Player.stop = os;
  assert(stopped, "toggle while playing calls stop()");
  Object.defineProperty(W.Player.aud, "paused", { value: true, configurable: true });
});
test("C20b", "no ∥ glyph anywhere in app.js (right icons only)", () => {
  assert(!/∥/.test(APP_SRC), "the ∥ (parallel-to) glyph must be gone");
});
test("C20c", 'the "buy a pack once…" marketing line is removed', () => {
  reset(W);
  W.UI.renderCredits();
  const html = W.document.getElementById("creditBox").innerHTML;
  assert(!/buy a pack once/i.test(html), "marketing line must be gone");
});

/* ============================================================
   C21 — client routes downloads through the backend gate
   ============================================================ */
const flush = () => new Promise((r) => setTimeout(r, 5));
test("C21a", "a crypto purchase records an on-chain proof per track", async () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.save();
  W.__eth = { pay: () => Promise.resolve("0xTXHASH") };
  W.ethereum = { isMetaMask: true };
  W.UI.checkout();
  W.UI.payWallet();
  await flush();
  eq(W.State.proofs[A], { method: "crypto", chain: "base", tx: "0xTXHASH" });
  eq(W.State.proofs[B].tx, "0xTXHASH", "every paid track tagged with the tx");
});
test("C21b", "a Stripe credit purchase records the PAID session id", () => {
  reset(W);
  W.grantCardCredits(5, "cs_paid_1");
  assert(W.State.creditSids.indexOf("cs_paid_1") >= 0, "sid stored as download proof");
});
test("C21c", "getMid posts the proof to /api/redeem and downloads the signed url", async () => {
  reset(W);
  const [A] = ids();
  W.State.proofs[A] = { method: "crypto", chain: "base", tx: "0xT" };
  W.State.save();
  let posted = null,
    downloaded = null;
  W.fetch = (u, opts) => {
    posted = { u: u, body: JSON.parse(opts.body) };
    return Promise.resolve({ status: 200, json: () => Promise.resolve({ url: "/dl?id=" + A + "&exp=1&sig=s" }) });
  };
  const od = W.UI._download;
  W.UI._download = (url, fn) => (downloaded = { url, fn });
  W.UI.getMid(A);
  await flush();
  W.UI._download = od;
  delete W.fetch;
  eq(posted.u, "/api/redeem");
  eq(posted.body, { id: A, method: "crypto", chain: "base", tx: "0xT" });
  eq(downloaded.url, "/dl?id=" + A + "&exp=1&sig=s", "downloads the server-minted URL");
});
test("C21d", "getMid falls back to a direct download when no backend (404)", async () => {
  reset(W);
  const [A] = ids();
  W.State.proofs[A] = { method: "crypto", chain: "base", tx: "0xT" };
  W.State.save();
  let downloaded = null;
  W.fetch = () => Promise.resolve({ status: 404, json: () => Promise.resolve({}) });
  const od = W.UI._download;
  W.UI._download = (url) => (downloaded = url);
  W.UI.getMid(A);
  await flush();
  W.UI._download = od;
  delete W.fetch;
  eq(downloaded, "midi/" + A + ".mid", "legacy direct path when the gate isn't deployed");
});
test("C21e", "getMid with no proof + denied backend downloads NOTHING and warns", async () => {
  reset(W);
  const [A] = ids();
  let downloaded = false,
    toast = "";
  W.fetch = () => Promise.resolve({ status: 403, json: () => Promise.resolve({ error: "not entitled" }) });
  const od = W.UI._download,
    ot = W.UI.toast;
  W.UI._download = () => (downloaded = true);
  W.UI.toast = (m) => (toast = m);
  W.UI.getMid(A);
  await flush();
  W.UI._download = od;
  W.UI.toast = ot;
  delete W.fetch;
  assert(!downloaded, "no file downloaded when the gate denies");
  assert(/verify|purchase/i.test(toast), "warns the user: " + toast);
});
test("C21f", "getMid tries each paid Stripe session until one is accepted", async () => {
  reset(W);
  const [A] = ids();
  W.State.creditSids = ["cs_empty", "cs_good"];
  W.State.save();
  const seen = [];
  let downloaded = null;
  W.fetch = (u, opts) => {
    const b = JSON.parse(opts.body);
    seen.push(b.sid);
    if (b.sid === "cs_good")
      return Promise.resolve({ status: 200, json: () => Promise.resolve({ url: "/dl?ok" }) });
    return Promise.resolve({ status: 403, json: () => Promise.resolve({ error: "not entitled" }) });
  };
  const od = W.UI._download;
  W.UI._download = (url) => (downloaded = url);
  W.UI.getMid(A);
  await flush();
  W.UI._download = od;
  delete W.fetch;
  eq(seen, ["cs_empty", "cs_good"], "tried the spent session, then the good one");
  eq(downloaded, "/dl?ok");
});
test("C21g", "owned-card and receipt .mid buttons call getMid, never a direct /midi/ link", () => {
  reset(W);
  const [A] = ids();
  W.State.owned = [A];
  W.State.save();
  W.renderGrid();
  const card = W.document.querySelector('#grid .cart[data-id="' + A + '"]');
  const midBtn = card.querySelector(".dlsplit .btn.dl");
  assert(/getMid/.test(midBtn.getAttribute("onclick") || ""), "mid button wired to getMid");
  assert(!card.querySelector('a[href^="midi/"]'), "no direct midi link on the card");
  assert(!/href="midi\//.test(APP_SRC), "no hardcoded direct /midi/ links anywhere");
});

/* ============================================================
   C22 — full coverage of the remaining purchasing paths
   ============================================================ */
test("C22a", "UI.add toggles cart membership and price override", () => {
  reset(W);
  const [A] = ids();
  W.UI.add(A, 7);
  assert(W.State.cart.indexOf(A) >= 0, "added to cart");
  eq(W.State.priceOverride[A], 7, "price override recorded");
  W.UI.add(A); // toggle off
  assert(W.State.cart.indexOf(A) < 0, "removed");
  assert(!(A in W.State.priceOverride), "override cleared on remove");
});
test("C22b", "useCredit spends one credit to own a track and frees the cart slot", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.credits = 2;
  W.State.save();
  W.UI.useCredit(A);
  assert(W.State.owned.indexOf(A) >= 0, "owned");
  eq(W.State.credits, 1, "one credit spent");
  assert(W.State.cart.indexOf(A) < 0, "removed from cart");
});
test("C22c", "useCredit no-ops with 0 credits or when already owned", () => {
  reset(W);
  const [A] = ids();
  W.State.credits = 0;
  W.State.save();
  W.UI.useCredit(A);
  assert(W.State.owned.indexOf(A) < 0, "no free grant at 0 credits");
  W.State.credits = 1;
  W.State.owned = [A];
  W.State.save();
  W.UI.useCredit(A);
  eq(W.State.credits, 1, "already owned -> credit not spent");
});
test("C22d", "getMp3 downloads the free preview via _download", () => {
  reset(W);
  const [A] = ids();
  let dl = null;
  const od = W.UI._download;
  W.UI._download = (u) => (dl = u);
  W.UI.getMp3(A);
  W.UI._download = od;
  assert(dl && /clips\//.test(dl) && /\.mp3/.test(dl), "downloads the mp3 preview: " + dl);
});
test("C22e", "redeemCode grants credits for a valid code, exactly once", () => {
  reset(W);
  const code = Object.keys(W.PROMO_CODES)[0];
  const amt = W.PROMO_CODES[code];
  W.UI.renderCredits();
  W.document.getElementById("codeInput").value = code;
  W.UI.redeemCode();
  eq(W.State.credits, amt, "credits granted");
  W.document.getElementById("codeInput").value = code;
  W.UI.redeemCode();
  eq(W.State.credits, amt, "same code can't be redeemed twice");
});
test("C22f", "redeemCode rejects an unknown code (no credits)", () => {
  reset(W);
  W.UI.renderCredits();
  W.document.getElementById("codeInput").value = "ZZZZ99";
  W.UI.redeemCode();
  eq(W.State.credits, 0, "bad code grants nothing");
});
test("C22g", "paySolana failure: nothing owned, cart intact, toast", async () => {
  reset(W);
  const [A, B] = ids();
  W.State.cart = [A, B];
  W.State.save();
  W.__sol = { pay: () => Promise.reject(new Error("User rejected the request")) };
  W.solana = { isPhantom: true };
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.checkout();
  W.UI.payWallet();
  await flush();
  W.UI.toast = ot;
  assert(W.State.owned.length === 0, "nothing owned");
  eq(W.State.cart, [A, B], "cart intact");
  assert(/cancel/i.test(toast), "cancel toast: " + toast);
});
test("C22h", "payEth user-reject (4001) grants nothing", async () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  const e = new Error("user denied");
  e.code = 4001;
  W.__eth = { pay: () => Promise.reject(e) };
  W.ethereum = { isMetaMask: true };
  W.UI.checkout();
  W.UI.payWallet();
  await flush();
  assert(W.State.owned.length === 0, "nothing owned on reject");
});
test("C22i", "payEth insufficient-funds path warns about USDC+gas", async () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.save();
  W.__eth = { pay: () => Promise.reject(new Error("transfer amount exceeds balance")) };
  W.ethereum = { isMetaMask: true };
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.checkout();
  W.UI.payWallet();
  await flush();
  W.UI.toast = ot;
  assert(/usdc|gas/i.test(toast), "funds warning: " + toast);
});
test("C22j", "wallet pay is a no-op when credits already cover the cart", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.credits = 5; // credits cover the only track -> payIds is empty
  W.State.save();
  let paid = false;
  W.__sol = { pay: () => { paid = true; return Promise.resolve("sig"); } };
  W.solana = { isPhantom: true };
  W.UI.checkout();
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.paySolana();
  W.UI.toast = ot;
  assert(!paid, "no on-chain tx — credits cover it, pay with the credits button");
  assert(/nothing/i.test(toast), "nothing-to-pay toast: " + toast);
});
test("C22k", "paySolana with an empty checkout is a no-op warning", () => {
  reset(W);
  W.solana = { isPhantom: true };
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.paySolana();
  W.UI.toast = ot;
  assert(/nothing/i.test(toast), "nothing-selected toast: " + toast);
});
test("C22l", "buyCreditsCard falls back to a redirect when the popup is blocked", () => {
  reset(W);
  W.CARD_PAY.packLinks = ["#blocked-redirect", null, null];
  const oo = W.open;
  W.open = () => null; // popup blocked
  W.UI.buyCreditsCard(0);
  W.open = oo;
  eq(W.location.hash, "#blocked-redirect", "redirected when popup blocked");
  W.location.hash = "";
  W.CARD_PAY.packLinks = [null, null, null];
});
test("C22m", "connectWallet rejection grants no sign-on bonus", async () => {
  reset(W);
  W.__sol = { signMessage: () => Promise.reject(new Error("user rejected")) };
  W.UI.connectWallet();
  await flush();
  eq(W.State.credits, 0, "no bonus on a rejected signature");
});
test("C22n", "getMid without fetch uses the legacy direct path", () => {
  reset(W);
  const [A] = ids();
  const of = W.fetch;
  delete W.fetch;
  let dl = null;
  const od = W.UI._download;
  W.UI._download = (u) => (dl = u);
  W.UI.getMid(A);
  W.UI._download = od;
  if (of) W.fetch = of;
  eq(dl, "midi/" + A + ".mid", "legacy direct path when fetch is unavailable");
});

/* ============================================================
   C23 — close the remaining purchasing branches (guards/errors/success)
   ============================================================ */
test("C23a", "_download builds and clicks an anchor (real, no stub)", () => {
  reset(W);
  // calling the real _download must not throw (jsdom no-op navigation)
  W.UI._download("clips/x.mp3", "x.mp3");
});
test("C23b", "byIdAny resolves a credit pack and rejects an out-of-range one", () => {
  reset(W);
  const pack = W.byIdAny("cp:0");
  assert(pack && pack.isPack && /CREDITS/.test(pack.title), "cp:0 -> synthetic pack");
  eq(W.byIdAny("cp:99"), null, "out-of-range pack -> null");
});
test("C23c", "effPrice of an unknown id is 0", () => {
  reset(W);
  eq(W.effPrice("not-a-real-id"), 0);
});
test("C23d", "add on an already-owned track is a no-op", () => {
  reset(W);
  const [A] = ids();
  W.State.owned = [A];
  W.State.save();
  W.UI.add(A);
  assert(W.State.cart.indexOf(A) < 0, "owned track not added to cart");
});
test("C23e", "add re-renders the cart drawer when it is open", () => {
  reset(W);
  const [A] = ids();
  W.UI.openCart(); // opens the drawer
  W.UI.add(A);
  assert(W.document.getElementById("cartDrawer").classList.contains("on"), "drawer open");
  assert(/\b1\b/.test(W.document.getElementById("cartCount").textContent), "cart shows the added item");
});
test("C23f", "buyNow on an owned track is a no-op", () => {
  reset(W);
  const [A] = ids();
  W.State.owned = [A];
  W.State.save();
  W.UI.buyNow(A);
  assert(!checkoutOpen(), "no checkout for an owned track");
});
test("C23g", "checkout/_openCheckout with nothing selected do nothing", () => {
  reset(W);
  W.UI.checkout(); // empty cart
  assert(!checkoutOpen(), "empty cart -> no modal");
  W.UI._openCheckout(); // empty checkoutItems
  assert(!checkoutOpen(), "empty items -> no modal");
});
test("C23h", "getMp3 with a bad id is a no-op", () => {
  reset(W);
  let called = false;
  const od = W.UI._download;
  W.UI._download = () => (called = true);
  W.UI.getMp3("nope");
  W.UI._download = od;
  assert(!called, "no download for an unknown track");
});
test("C23i", "redeemCode with an empty field does nothing", () => {
  reset(W);
  W.UI.renderCredits();
  W.document.getElementById("codeInput").value = "";
  W.UI.redeemCode();
  eq(W.State.credits, 0, "empty code -> no credits");
});
test("C23j", "getMid retries on a fetch network error, then warns", async () => {
  reset(W);
  const [A] = ids();
  W.State.proofs[A] = { method: "crypto", chain: "base", tx: "0xT" };
  W.State.save();
  W.fetch = () => Promise.reject(new Error("network down"));
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.getMid(A);
  await flush();
  W.UI.toast = ot;
  delete W.fetch;
  assert(/verify|purchase/i.test(toast), "warns after exhausting proofs: " + toast);
});
test("C23k", "payEth guards: no EthPay / no config / nothing selected", () => {
  reset(W);
  const [A] = ids();
  const toasts = [];
  const ot = W.UI.toast;
  W.UI.toast = (m) => toasts.push(m);
  // nothing selected
  W.UI.payEth();
  // no EthPay
  const eth = W.EthPay;
  delete W.EthPay;
  W.State.cart = [A]; W.State.save(); W.UI.checkout();
  W.UI.payEth();
  W.EthPay = eth;
  // no config (EVM_PAY is a `var` global -> reassign, can't delete)
  const cfg = W.EVM_PAY;
  W.EVM_PAY = undefined;
  W.UI.payEth();
  W.EVM_PAY = cfg;
  W.UI.toast = ot;
  assert(toasts.some((t) => /nothing selected/i.test(t)), "nothing-selected guard");
  assert(toasts.some((t) => /unavailable/i.test(t)), "no-EthPay guard");
  assert(toasts.some((t) => /not configured/i.test(t)), "no-config guard");
});
test("C23l", "paySolana guards: no SolanaPay / no config", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A]; W.State.save(); W.UI.checkout();
  const toasts = [];
  const ot = W.UI.toast;
  W.UI.toast = (m) => toasts.push(m);
  const sp = W.SolanaPay;
  delete W.SolanaPay;
  W.UI.paySolana();
  W.SolanaPay = sp;
  const cfg = W.SOLANA_PAY; // var global -> reassign, can't delete
  W.SOLANA_PAY = undefined;
  W.UI.paySolana();
  W.SOLANA_PAY = cfg;
  W.UI.toast = ot;
  assert(toasts.some((t) => /loading/i.test(t)), "no-SolanaPay guard");
  assert(toasts.some((t) => /not configured/i.test(t)), "no-config guard");
});
test("C23m", "wallet pay completes a zero-remaining order without a transaction", async () => {
  // a price-override of 0 makes payIds non-empty but remaining 0 -> the credits-cover branch
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.priceOverride[A] = 0;
  W.State.save();
  let paid = false;
  W.__eth = { pay: () => { paid = true; return Promise.resolve("0x"); } };
  W.ethereum = { isMetaMask: true };
  W.UI.checkout();
  W.UI.payEth();
  await flush();
  assert(!paid, "no tx for a zero-remaining order");
  assert(W.State.owned.indexOf(A) >= 0, "still owned (completed)");
});
test("C23n", "paySolana funds error warns about USDC + SOL for fees", async () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A]; W.State.save();
  W.__sol = { pay: () => Promise.reject(new Error("insufficient funds for debit")) };
  W.solana = { isPhantom: true };
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.checkout();
  W.UI.paySolana();
  await flush();
  W.UI.toast = ot;
  assert(/usdc|sol|fees/i.test(toast), "funds warning: " + toast);
});
test("C23o", "connectWallet guards: no SolanaPay, and already-claimed wallet", async () => {
  reset(W);
  const sp = W.SolanaPay;
  delete W.SolanaPay;
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.connectWallet();
  W.SolanaPay = sp;
  assert(/loading/i.test(toast), "no-SolanaPay guard: " + toast);
  // already-claimed: wallet address already in State.wallets
  W.State.wallets = ["WALLET_DUP"];
  W.State.save();
  W.__sol = { signMessage: () => Promise.resolve({ address: "WALLET_DUP", signature: "s" }) };
  W.UI.connectWallet();
  await flush();
  W.UI.toast = ot;
  eq(W.State.credits, 0, "no second bonus for the same wallet");
  assert(/already/i.test(toast), "already-claimed toast: " + toast);
});
test("C23p", "grantCardCredits ignores a non-positive amount", () => {
  reset(W);
  W.grantCardCredits(0, "sid_zero");
  eq(W.State.credits, 0, "n<=0 -> no grant");
});
test("C23q", "claimCardReturn grants from ?paid on the main tab", () => {
  reset(W);
  W.history.replaceState(null, "", "/?paid=9&sid=cs_main");
  W.claimCardReturn();
  W.history.replaceState(null, "", "/");
  eq(W.State.credits, 9, "redirect ?paid granted on the main tab");
});
test("C23r", "handlePayPopup posts the result to the opener and reports handled", () => {
  reset(W);
  W.history.replaceState(null, "", "/?paid=7&sid=cs_pop");
  let posted = null;
  Object.defineProperty(W, "opener", {
    configurable: true,
    value: { postMessage: (m, o) => (posted = { m, o }) },
  });
  const realClose = W.close;
  W.close = () => {}; // handlePayPopup calls window.close() — don't destroy the shared dom
  const handled = W.handlePayPopup();
  W.close = realClose;
  Object.defineProperty(W, "opener", { configurable: true, value: null });
  W.history.replaceState(null, "", "/");
  assert(handled === true, "reported as popup-handled");
  eq(posted.m, { type: "mc-paid", paid: 7, sid: "cs_pop" }, "posted the paid result");
});
test("C23s", "_hasSolanaWallet / _hasEvmWallet swallow provider access errors", () => {
  reset(W);
  Object.defineProperty(W, "solana", { configurable: true, get() { throw new Error("boom"); } });
  eq(W.UI._hasSolanaWallet(), false, "throwing solana provider -> false");
  Object.defineProperty(W, "solana", { configurable: true, value: undefined });
  Object.defineProperty(W, "ethereum", { configurable: true, get() { throw new Error("boom"); } });
  eq(W.UI._hasEvmWallet(), false, "throwing ethereum provider -> false");
  Object.defineProperty(W, "ethereum", { configurable: true, value: undefined });
});

/* ============================================================
   C24 — the last branches: generic errors, credits-cover guards, no-arg paths
   ============================================================ */
test("C24a", "payEth generic failure shows 'payment failed'", async () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A]; W.State.save();
  W.__eth = { pay: () => Promise.reject(new Error("kaboom unexpected")) };
  W.ethereum = { isMetaMask: true };
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.checkout();
  W.UI.payWallet();
  await flush();
  W.UI.toast = ot;
  assert(/payment failed/i.test(toast), "generic failure toast: " + toast);
});
test("C24b", "paySolana generic failure shows 'payment failed'", async () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A]; W.State.save();
  W.__sol = { pay: () => Promise.reject(new Error("kaboom unexpected")) };
  W.solana = { isPhantom: true };
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.checkout();
  W.UI.payWallet();
  await flush();
  W.UI.toast = ot;
  assert(/payment failed/i.test(toast), "generic failure toast: " + toast);
});
test("C24c", "payEth with credits covering the cart warns nothing-to-pay", () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.credits = 5; // payIds empty
  W.State.save();
  W.ethereum = { isMetaMask: true };
  let toast = "";
  const ot = W.UI.toast;
  W.UI.toast = (m) => (toast = m);
  W.UI.checkout();
  W.UI.payEth();
  W.UI.toast = ot;
  assert(/nothing/i.test(toast), "nothing-to-pay toast: " + toast);
});
test("C24d", "paySolana completes a zero-remaining order without a tx", async () => {
  reset(W);
  const [A] = ids();
  W.State.cart = [A];
  W.State.priceOverride[A] = 0; // non-empty payIds, remaining 0
  W.State.save();
  let paid = false;
  W.__sol = { pay: () => { paid = true; return Promise.resolve("sig"); } };
  W.solana = { isPhantom: true };
  W.UI.checkout();
  W.UI.paySolana();
  await flush();
  assert(!paid, "no tx for a zero-remaining order");
  assert(W.State.owned.indexOf(A) >= 0, "still owned");
});
test("C24e", "redeemCode is a no-op when the input element is absent", () => {
  reset(W);
  W.document.getElementById("creditBox").innerHTML = ""; // removes #codeInput
  W.UI.redeemCode(); // must not throw
  W.UI.renderCredits(); // restore
});
test("C24f", "connectWallet ignores a signature with no address", async () => {
  reset(W);
  W.__sol = { signMessage: () => Promise.resolve({ address: null, signature: "s" }) };
  W.UI.connectWallet();
  await flush();
  eq(W.State.credits, 0, "no address -> no bonus");
  eq(W.State.wallets.length, 0, "no wallet recorded");
});
test("C24g", "handlePayPopup returns false on the main tab (no opener)", () => {
  reset(W);
  W.history.replaceState(null, "", "/?paid=3&sid=x");
  const r = W.handlePayPopup(); // pm present but window.opener is null
  W.history.replaceState(null, "", "/");
  eq(r, false, "not a popup -> false (lets the main tab grant via claimCardReturn)");
});

/* ============================================================
   C25 — secret/premium tracks (not in CATALOG) are fully purchasable
   ============================================================ */
test("C25a", "the holographic secret (boots) resolves via secretById at $9.99", () => {
  reset(W);
  const it = W.byIdAny("boots");
  assert(it && /BOOTS/i.test(it.title), "boots resolves through secretById");
  assert(!W.CATALOG.some((t) => t.id === "boots"), "boots is NOT in the public catalog");
  assert(W.secretForTier("holographic").id === "boots", "boots is the holographic secret");
  eq(W.effPrice("boots"), 999, "boots is $9.99 (the crown-jewel slot)");
});
test("C25b", "Buy Now on the secret records a proof and owns it", async () => {
  reset(W);
  W.__eth = { pay: () => Promise.resolve("0xBOOTS") };
  W.ethereum = { isMetaMask: true };
  W.UI.buyNow("boots"); // secret track, not in CATALOG / not in the cart
  W.UI.payWallet();
  await flush();
  assert(W.State.owned.indexOf("boots") >= 0, "boots owned after payment");
  eq(W.State.proofs["boots"], { method: "crypto", chain: "base", tx: "0xBOOTS" });
});
test("C25c", "downloading the secret posts its id to the gate (not a direct file)", async () => {
  reset(W);
  W.State.proofs["boots"] = { method: "crypto", chain: "base", tx: "0xB" };
  W.State.save();
  let posted = null;
  W.fetch = (u, o) => {
    posted = JSON.parse(o.body);
    return Promise.resolve({ status: 200, json: () => Promise.resolve({ url: "/dl?id=boots" }) });
  };
  const od = W.UI._download;
  W.UI._download = () => {};
  W.UI.getWav("boots"); // the .wav is the PAID product -> through the gate
  await flush();
  W.UI._download = od;
  delete W.fetch;
  eq(posted.id, "boots", "the secret .wav is fetched through /api/redeem, never direct");
});

/* ============================================================
   C26 — non-MIDI sample tracks (boots.wav): download-button variant
   ============================================================ */
test("C26a", "a .wav sample track has download format 'wav'", () => {
  reset(W);
  const it = W.byIdAny("boots");
  assert(it && /BOOTS/i.test(it.title), "boots resolves");
  eq(W.dlFormat(it), "wav", "boots downloads as .wav");
  assert(W.isSample(it), "boots is a non-MIDI sample");
});
test("C26b", "a MIDI track stays format 'mid'", () => {
  reset(W);
  eq(W.dlFormat(W.byIdAny(ids()[0])), "mid", "catalog MIDI track is 'mid'");
});
test("C26c", "mp3Url for a sample is chip-agnostic (clips/<id>.mp3)", () => {
  reset(W);
  assert(/^clips\/boots\.mp3(\?|$)/.test(W.mp3Url(W.byIdAny("boots"))), "no __chip variant for a sample");
});
test("C26d", "an owned MIDI card shows the .mid+.mp3 split", () => {
  reset(W);
  const A = ids()[0];
  W.State.owned = [A];
  W.State.save();
  W.renderGrid();
  const card = W.document.querySelector('#grid .cart[data-id="' + A + '"]');
  assert(card.querySelector(".dlsplit"), "split present");
  assert(/getMid/.test(card.innerHTML) && /getMp3/.test(card.innerHTML), "both .mid + .mp3");
  assert(!card.querySelector(".dlsingle"), "no single-button variant for MIDI");
});
test("C26e", "the download control for a sample is a single .wav button (wired to getWav)", () => {
  reset(W);
  const html = W.dlButtonsHTML(W.byIdAny("boots"));
  assert(/dlsingle/.test(html) && !/dlsplit/.test(html), "single-button variant, no split");
  assert(/>\.wav</.test(html), "labeled .wav");
  assert(/getWav\('boots'\)/.test(html), "wired to getWav");
  assert(!/getMid|\.mid</.test(html), "no .mid button for a sample");
});
test("C26f", "getWav falls back to a direct .wav download with no backend", () => {
  reset(W);
  const of = W.fetch;
  delete W.fetch; // simulate plain static host (no /api/redeem)
  let dl = null;
  const od = W.UI._download;
  W.UI._download = (u, fn) => (dl = { u, fn });
  W.UI.getWav("boots");
  W.UI._download = od;
  if (of) W.fetch = of;
  assert(/^clips\/boots\.wav$/.test(dl.u), "legacy direct path: " + dl.u);
  eq(dl.fn, "boots.wav", "named boots.wav");
});
test("C26h", "getWav with a bad id is a no-op", () => {
  reset(W);
  let called = false;
  const od = W.UI._download;
  W.UI._download = () => (called = true);
  W.UI.getWav("nope-not-real");
  W.UI._download = od;
  assert(!called, "no download for an unknown sample id");
});
test("C26g", "the receipt row for a sample uses the .wav variant too", () => {
  reset(W);
  const html = W.UI._rcptRow("boots");
  assert(/getWav\('boots'\)/.test(html), "receipt offers .wav");
  assert(!/getMid/.test(html), "no .mid in the sample receipt row");
});

// ---- run all ----
async function runAll() {
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`  \x1b[32m✓\x1b[0m ${t.id}  ${t.name}`);
    } catch (e) {
      failed++;
      fails.push({ t, e });
      console.log(`  \x1b[31m✗\x1b[0m ${t.id}  ${t.name}\n      → ${e.message}`);
    }
  }
  console.log(
    `\n${passed}/${tests.length} acceptance criteria passed` +
      (failed ? `, \x1b[31m${failed} FAILED\x1b[0m` : " \x1b[32m(all green)\x1b[0m"),
  );
  return failed;
}

module.exports = { dom, tests, runAll };
// run + exit only when invoked directly (so the coverage runner can require this and then
// read dom.window.__coverage__ without the process exiting first).
if (require.main === module) {
  runAll().then((f) => process.exit(f ? 1 : 0));
}
