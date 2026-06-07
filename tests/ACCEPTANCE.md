# MIDI CLIPZ — Acceptance Criteria for every complaint

Each complaint raised in this session is restated, turned into a concrete acceptance
criterion, and pinned to one or more automated tests in `tests/run.js`. The tests load the
**real** app (`index.html` + the actual data files + `app.js`) in a jsdom DOM and drive the
real `UI`/`State` code — only the external wallet rails are stubbed. `tests/mutation-check.js`
re-injects the original bugs to prove the tests actually fail when the behaviour regresses.

Run:

```
node tests/run.js            # 37/37 acceptance criteria
node tests/mutation-check.js # 4/4 original bugs caught
```

| # | Complaint (your words) | Acceptance criterion | Tests |
|---|---|---|---|
| C1 | "clicking Buy Now adds the item to the cart … this is BUY NOW. For THAT track. Not for all tracks in the cart." | Buy Now is single-item; never writes to `State.cart`; checkout shows only that item; close leaves cart intact; completing owns the item and leaves the cart untouched. | C1a, C1b, C1c, C1d |
| C2 | "its + button was not clicked, it does not show the checkmark and clicking it removes the item" | The grid card's `+`/`✓` button always reflects real cart membership after `updateCartUI()`. | C2a, C2b |
| C3 | "you can STILL check out for free" | No path grants ownership without a real payment or paid-for credits; with no wallet + no credits nothing is owned and no receipt shows; `_completeOrder` is never called from `buyNow`/`placeOrder`. | C3a, C3b, C3c |
| C4 | "just connect the fucking button to Stripe" | Card path redirects to a configured Stripe link; unconfigured → refuses (toast), grants nothing, no navigation, no cart change. | C4a, C4b |
| C5 | "credit packs only … Individual or cart totals can be paid with solana or eth. Make it work for both." | Items pay via wallet (Solana **or** Base USDC) or credits; card is not an item-payment method in checkout. | C5a, C5b, C5c, C5d |
| C6 | "integrate it [ETH] the right way" | `payEth` performs a real ERC-20 `transfer` to the Base USDC contract, `value 0x0`, amount = cents × 10^(decimals−2), correct chain; works for single Buy Now and multi-item cart. | C6a, C6b, C6c |
| C7 | "DO NOT just add 'or buy with credits' … stop adding shit like 'card filled → charged to ur card'" | Checkout `modal-b` contains exactly `walletBtn` + `creditBtn`; no card form, no packs, none of the banned hint strings. | C7a, C7b, C7c |
| C8 | "I do not want multiple web3 buttons. Just use whatever fucking layer the user is on." | Exactly one wallet button; `payWallet` uses Solana if present, else EVM, else a no-wallet error. | C8a, C8b |
| C9 | "Add the buy with credits button below the buy with Wallet button" | `walletBtn` precedes `creditBtn` in DOM order. | C9a |
| C10 | "WHY ARE YOU DISPLAYING THE SECURE CHECKOUT? … Stop re-using the same modal for checkout as with paying for credits" | Sidebar credit-pack click never opens the checkout modal and never touches the cart; packs pay by card. | C10a, C10b, C10c |
| C11 | "it makes no FUCKING SENSE to add credits to the cart … DO NOT ADD IT TO THE FUCKING CART" | No code path pushes `cp:` into `State.cart`; after any buy-credits action the cart has no `cp:` entries. | C11a, C11b |
| C12 | "Why would the user need to see a credit card form IF THEY'RE PAYING WITH WEB3 OR CREDITS" | The checkout modal has no `<input>` / card form at all. | C12a |
| C13 | "Default to spending points, if no points, click a pack, pay with card, GO BACK TO THE CART and click the things to buy them" | Credits covering all → wallet hidden, credits complete; partial → covered claimed, rest stays in cart; no credits → error; sidebar packs buy credits by card. | C13a, C13b, C13c, (C10c) |
| C14 | "I'm also getting 'wallet libs still loading' which is an inaccurate error message" | That string is gone from `app.js`. | C14a |
| C15 | "revealing the secret crate cards, the card grid still shows the normal price" | A claimed crate discount lowers `effPrice` and the checkout total. | C15a |
| C16 | "Bargain Bin Blowout bar click → All Clipz" / "marquee … Don't re-use the code path of the Now Playing link" | Bargain bar sets filter ALL; `marqueeGo` and `Player.locate` are distinct, wired to the marquee and the title respectively. | C16a, C16b |
| C17 | "Why is the Sign in with Solana button NOT FUCKING WORKING NOW" (esm.sh import failed) | Sign-in needs no CDN/SDK: `solana.js` `signMessage` uses an inlined bs58 + native wallet calls, never `load()`/`import()`; the bonus is granted on a valid signature. | C17a, C17b, C17c |
| C18 | "I want the storefront to react when the purchase is complete. It should make a sound and do the thing." | A completed card purchase (Stripe popup → `postMessage`, or `?paid` redirect) grants credits once per session and reacts: cha-ching + sparkles + balance update + live checkout refresh; cross-origin messages ignored. | C18a–C18f |
| C19 | "add buttons to buy packs on checkout for when the user has none below the Buy with Credits option … update the (you have n) … allow the user to purchase" | Below PAY WITH CREDITS, card pack buttons appear when credits can't cover the cart; buying one updates "(you have N)" live and hides the packs/wallet once covered. | C19a, C19b, C19c, C19d |

## Notes on scope
- **Solana SDK load error** ("Failed to fetch dynamically imported module … esm.sh"): an
  environment/CDN issue, not app logic. The fixable part — the sidebar credit button no longer
  routing through the Solana SDK or the checkout modal — is covered by C10/C14. Self-hosting the
  Solana SDK (to drop the esm.sh dependency entirely) is a separate change, not yet done.
- **CSS/asset complaints** (sticky crate header, marquee hover-pause, −5 dB re-render, per-card
  crate animation) are visual and verified in the browser, not in these DOM unit tests; the
  behavioural wiring around them (C16) is tested.
