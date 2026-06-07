/* eth.js — pay-with-USDC on an EVM chain (ERC-20 transfer to the owner's wallet).
 *
 * The EVM sibling of solana.js. Plain <script> (no module, no CDN, no SDK): it talks to the
 * injected wallet over raw EIP-1193 JSON-RPC, so there's nothing to lazy-load and nothing to
 * block. Works with any injected EIP-1193 provider.
 *
 * The flow, the standard way:
 *   1. eth_requestAccounts            -> the payer address (opens/*connects* the wallet)
 *   2. wallet_switchEthereumChain     -> put the wallet on the target chain
 *      (wallet_addEthereumChain on 4902 = the chain isn't in the wallet yet — EIP-3085)
 *   3. eth_sendTransaction { to: USDC, data: transfer(recipient, amount) }  -> tx hash
 *
 * We charge USDC (a stablecoin), so cents map 1:1 onto token units — no price feed, no oracle.
 *
 * window.EthPay.pay(opts) -> Promise<txHash>
 *   opts = { recipient, token, decimals, amountUnits, chainIdHex, addChain }
 */
(function () {
  function pickProvider() {
    var eth = window.ethereum;
    if (!eth) return null;
    if (eth.providers && eth.providers.length) {
      for (var i = 0; i < eth.providers.length; i++) {
        if (eth.providers[i] && eth.providers[i].isMetaMask)
          return eth.providers[i];
      }
      return eth.providers[0];
    }
    return eth;
  }

  // left-pad a hex value (address or uint) to a 32-byte EVM word.
  function pad64(hex) {
    hex = String(hex).replace(/^0x/, "").toLowerCase();
    while (hex.length < 64) hex = "0" + hex;
    return hex;
  }
  // ABI-encode erc20 transfer(address to, uint256 amount). selector = keccak256(sig)[:4].
  function encodeTransfer(to, amountUnits) {
    return "0xa9059cbb" + pad64(to) + pad64(BigInt(amountUnits).toString(16));
  }

  // make sure the wallet is on the target chain; add it first if the wallet doesn't know it.
  function ensureChain(p, opts) {
    return p.request({ method: "eth_chainId" }).then(function (cur) {
      if ((cur || "").toLowerCase() === opts.chainIdHex.toLowerCase()) return;
      return p
        .request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: opts.chainIdHex }],
        })
        .catch(function (e) {
          var code =
            e &&
            (e.code ||
              (e.data && e.data.originalError && e.data.originalError.code));
          if (code === 4902 && opts.addChain) {
            // 4902 = unknown chain -> add it (EIP-3085), which switches to it
            return p.request({
              method: "wallet_addEthereumChain",
              params: [opts.addChain],
            });
          }
          throw e;
        });
    });
  }

  function pay(opts) {
    var p = pickProvider();
    if (!p) return Promise.reject(new Error("no wallet detected"));
    var from;
    return p
      .request({ method: "eth_requestAccounts" })
      .then(function (accs) {
        from = accs && accs[0];
        if (!from) throw new Error("no account");
        return ensureChain(p, opts);
      })
      .then(function () {
        return p.request({
          method: "eth_sendTransaction",
          params: [
            {
              from: from,
              to: opts.token,
              value: "0x0",
              data: encodeTransfer(opts.recipient, opts.amountUnits),
            },
          ],
        }); // resolves to the tx hash
      });
  }

  // is a wallet present + already unlocked/connected? (no popup) — for UI gating.
  function isReady() {
    try {
      var p = pickProvider();
      return !!(
        p &&
        (p.selectedAddress ||
          (typeof p.isConnected === "function" && p.isConnected()))
      );
    } catch (e) {
      return false;
    }
  }

  window.EthPay = { pay: pay, isReady: isReady };
})();
