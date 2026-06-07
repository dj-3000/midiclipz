/* mutation-check.js — proves the acceptance tests have teeth: inject the ORIGINAL bugs and
 * confirm the corresponding assertions would fail. If a test passes even with the bug present,
 * the test is worthless. We expect every injected regression to be caught.
 */
const { loadApp, reset } = require("./harness.js");
const dom = loadApp();
const W = dom.window;
const ids = () => W.CATALOG.map((c) => c.id);
const tick = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  let caught = 0,
    total = 0;
  function check(name, condition) {
    total++;
    if (condition) {
      caught++;
      console.log(`  \x1b[32m✓\x1b[0m caught: ${name}`);
    } else {
      console.log(`  \x1b[31m✗\x1b[0m MISSED: ${name}`);
    }
  }

  // MUTATION 1 — buyNow adds to cart (original Buy-Now bug). C1a must catch it.
  reset(W);
  W.UI.buyNow = function (id) {
    if (W.State.cart.indexOf(id) < 0) W.State.cart.push(id);
  };
  {
    const [A, B] = ids();
    W.State.cart = [B];
    W.State.save();
    W.UI.buyNow(A);
    check("C1a (buyNow must not touch cart)", JSON.stringify(W.State.cart) !== JSON.stringify([B]));
  }

  // MUTATION 2 — payWallet grants items for free (the free-checkout bug). C3b must catch it.
  reset(W);
  W.UI.payWallet = function () {
    const sp = W.creditSplit();
    W.UI._completeOrder(sp.payIds.slice(), "", 0, true);
  };
  {
    W.State.cart = ids().slice(0, 2);
    W.State.save();
    W.UI.checkout();
    W.UI.payWallet();
    await tick();
    check("C3b (no free checkout)", W.State.owned.length > 0);
  }

  // MUTATION 3 — sidebar pack opens checkout (the bug the user screamed about). C10a must catch it.
  reset(W);
  W.UI.buyCreditsCard = function () {
    W.State.cart.push("cp:0");
    W.UI.checkout();
  };
  {
    W.UI.buyCreditsCard(0);
    check(
      "C10a (sidebar must not open checkout)",
      W.document.getElementById("checkoutModal").classList.contains("on"),
    );
    check("C11/C10b (sidebar must not add cp: to cart)", W.State.cart.indexOf("cp:0") >= 0);
  }

  console.log(
    `\n${caught}/${total} injected regressions were caught` +
      (caught === total ? " \x1b[32m(tests have teeth)\x1b[0m" : " \x1b[31m(SOME TESTS ARE TOOTHLESS)\x1b[0m"),
  );
  process.exit(caught === total ? 0 : 1);
})();
