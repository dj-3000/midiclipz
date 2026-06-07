/* solana.js — pay-with-USDC on Solana (SPL transfer to the owner's wallet).
 *
 * Loaded as a <script type="module">. The heavy SDK (@solana/web3.js + spl-token)
 * is lazy-loaded from an ESM CDN on the FIRST payment, so it costs nothing at page
 * load. Exposes window.SolanaPay.pay(opts) -> signature.
 *
 * Wallet support: the Solana Wallet Standard first, falling back to an injected provider
 * No build step, no bundler.
 *
 * opts = { recipient, usdcMint, decimals, amountUnits, rpc, chain }
 */
(function () {
  var WEB3 = "https://esm.sh/@solana/web3.js@1";
  var SPL = "https://esm.sh/@solana/spl-token@0.4?deps=@solana/web3.js@1";
  var BS58 = "https://esm.sh/bs58@5";
  var WSTD = "https://esm.sh/@wallet-standard/app@1";

  var _libs = null;
  function load() {
    if (_libs) return Promise.resolve(_libs);
    return Promise.all([import(WEB3), import(SPL), import(BS58)]).then(
      function (m) {
        _libs = { web3: m[0], spl: m[1], bs58: (m[2] && m[2].default) || m[2] };
        return _libs;
      },
    );
  }

  // base58 encode — inlined so sign-in/return never depends on a CDN (the esm.sh import was
  // what broke "SIGN WITH SOLANA" when esm.sh was unreachable).
  function bs58encode(bytes) {
    bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    var digits = [0];
    for (var i = 0; i < bytes.length; i++) {
      var carry = bytes[i];
      for (var j = 0; j < digits.length; j++) {
        carry += digits[j] << 8;
        digits[j] = carry % 58;
        carry = (carry / 58) | 0;
      }
      while (carry) {
        digits.push(carry % 58);
        carry = (carry / 58) | 0;
      }
    }
    var str = "";
    for (var k = 0; k < bytes.length && bytes[k] === 0; k++) str += "1";
    for (var q = digits.length - 1; q >= 0; q--) str += A[digits[q]];
    return str;
  }

  // Wallet Standard discovery, inlined (no @wallet-standard/app from a CDN). Implements the
  // app side of the handshake: announce app-ready and collect wallets that register.
  function standardWallets() {
    var found = [];
    function add() {
      for (var i = 0; i < arguments.length; i++) {
        var w = arguments[i];
        if (w && found.indexOf(w) < 0) found.push(w);
      }
      return function () {};
    }
    var api = {
      version: "1.0.0",
      register: add,
      get: function () {
        return found.slice();
      },
      on: function () {
        return function () {};
      },
    };
    function onRegister(e) {
      if (typeof e.detail === "function") e.detail(api);
    }
    try {
      window.addEventListener("wallet-standard:register-wallet", onRegister);
      window.dispatchEvent(
        new CustomEvent("wallet-standard:app-ready", { detail: api }),
      );
    } catch (e) {}
    return found;
  }

  function getWalletProvider() {
    var inj = injected(); // they set the blockhash + broadcast themselves
    if (inj) return Promise.resolve(inj);
    try {
      // register via the Wallet Standard (no CDN needed)
      var ws = standardWallets();
      for (var i = 0; i < ws.length; i++) {
        var w = ws[i];
        if (
          w.features &&
          w.features["standard:connect"] &&
          (w.features["solana:signAndSendTransaction"] ||
            w.features["solana:signMessage"])
        ) {
          return Promise.resolve({ kind: "standard", w: w });
        }
      }
    } catch (e) {}
    return Promise.resolve(null);
  }
  function injected() {
    var inj =
      (window.phantom && window.phantom.solana) ||
      (window.solana && window.solana.isPhantom ? window.solana : null) ||
      window.solflare ||
      window.solana ||
      null;
    return inj ? { kind: "injected", w: inj } : null;
  }

  // build the unsigned transfer tx — instructions + feePayer only. NO blockhash, NO RPC
  // call (ATA derivation is local). the wallet supplies the blockhash when it broadcasts.
  function buildInstructions(L, payer, opts) {
    var web3 = L.web3,
      spl = L.spl;
    var mint = new web3.PublicKey(opts.usdcMint);
    var recipientOwner = new web3.PublicKey(opts.recipient);
    return Promise.all([
      spl.getAssociatedTokenAddress(mint, payer),
      spl.getAssociatedTokenAddress(mint, recipientOwner),
    ]).then(function (atas) {
      var payerATA = atas[0],
        recipATA = atas[1];
      var tx = new web3.Transaction();
      // idempotent: creates the recipient's USDC account if missing, no-op if it exists.
      tx.add(
        spl.createAssociatedTokenAccountIdempotentInstruction(
          payer,
          recipATA,
          recipientOwner,
          mint,
        ),
      );
      tx.add(
        spl.createTransferCheckedInstruction(
          payerATA,
          mint,
          recipATA,
          payer,
          BigInt(opts.amountUnits),
          opts.decimals,
        ),
      );
      tx.feePayer = payer;
      return { tx: tx, payerATA: payerATA, recipATA: recipATA };
    });
  }

  function pay(opts) {
    var prov, L, payer, account;
    return Promise.all([load(), getWalletProvider()])
      .then(function (r) {
        L = r[0];
        prov = r[1];
        if (!prov) throw new Error("no wallet detected");
        if (prov.kind === "injected") {
          return prov.w.connect().then(function (res) {
            payer = new L.web3.PublicKey(
              (prov.w.publicKey || res.publicKey).toString(),
            );
          });
        }
        return prov.w.features["standard:connect"]
          .connect()
          .then(function (res) {
            account = (res.accounts && res.accounts[0]) || prov.w.accounts[0];
            payer = new L.web3.PublicKey(account.publicKey);
          });
      })
      .then(function () {
        return buildInstructions(L, payer, opts);
      })
      .then(function (built) {
        // fetch a recent blockhash from the configured RPC and set it ourselves, so we never depend
        // on the wallet's own RPC to supply one (that was the intermittent "recent blockhash" error).
        var conn = new L.web3.Connection(opts.rpc, "confirmed");
        return conn.getLatestBlockhash().then(function (bh) {
          built.tx.recentBlockhash = bh.blockhash;
          if (prov.kind === "injected") {
            return prov.w.signAndSendTransaction(built.tx).then(function (out) {
              return (out && out.signature) || out;
            });
          }
          var serialized = built.tx.serialize({
            requireAllSignatures: false,
            verifySignatures: false,
          });
          return prov.w.features["solana:signAndSendTransaction"]
            .signAndSendTransaction({
              account: account,
              transaction: new Uint8Array(serialized),
              chain: opts.chain || "solana:mainnet",
            })
            .then(function (result) {
              var rr = Array.isArray(result) ? result[0] : result;
              return L.bs58.encode(rr.signature);
            });
        });
      });
  }

  // assemble the whole tx with a stand-in payer (no wallet) — for verifying the
  // money path end-to-end without signing. returns addresses + instruction count.
  function _dryRun(payerStr, opts) {
    return load()
      .then(function (L) {
        return buildInstructions(L, new L.web3.PublicKey(payerStr), opts);
      })
      .then(function (b) {
        return {
          instructions: b.tx.instructions.length,
          payerATA: b.payerATA.toBase58(),
          recipATA: b.recipATA.toBase58(),
          feePayer: b.tx.feePayer.toBase58(),
        };
      });
  }

  // sign a UTF-8 message (sign-on bonus). Instant: off-chain signature, no tx, no gas.
  // NOTE: NO esm.sh / SDK load here — only the wallet + inlined bs58, so it works even when
  // the CDN is unreachable (that was the "SIGN WITH SOLANA not working" bug).
  function signMessage(message) {
    var bytes = new TextEncoder().encode(message);
    return getWalletProvider().then(function (prov) {
      if (!prov) throw new Error("no wallet detected");
      if (prov.kind === "injected") {
        return prov.w.connect().then(function (res) {
          var addr = (prov.w.publicKey || res.publicKey).toString(); // already base58
          return prov.w.signMessage(bytes, "utf8").then(function (out) {
            return {
              address: addr,
              signature: bs58encode(out.signature || out),
            };
          });
        });
      }
      return prov.w.features["standard:connect"].connect().then(function (res) {
        var account = (res.accounts && res.accounts[0]) || prov.w.accounts[0];
        var addr = account.address; // Wallet Standard gives base58
        return prov.w.features["solana:signMessage"]
          .signMessage({ account: account, message: bytes })
          .then(function (out) {
            var rr = Array.isArray(out) ? out[0] : out;
            return { address: addr, signature: bs58encode(rr.signature) };
          });
      });
    });
  }

  // is an injected wallet already connected? (no popup) lets the UI choose the fast
  function isReady() {
    try {
      var inj =
        (window.phantom && window.phantom.solana) ||
        (window.solana && window.solana.isPhantom ? window.solana : null) ||
        window.solflare ||
        window.solana;
      return !!(inj && inj.isConnected && inj.publicKey);
    } catch (e) {
      return false;
    }
  }

  window.SolanaPay = {
    pay: pay,
    signMessage: signMessage,
    isReady: isReady,
    _dryRun: _dryRun,
  };
})();
