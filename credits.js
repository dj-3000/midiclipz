/* credits.js — the CREDITS config. A credit = one free download.
 *
 * Two ways to gift credits:
 *   1) PROMO_CODES — 6-char alphanumeric gift codes the owner mints here and hands
 *      out. Single-use per browser. Add/rotate freely.
 *   2) Wallet sign-on bonus — a visitor connects a Solana wallet and signs a message
 *      (off-chain signMessage, no gas, no cost). One bonus per wallet address.
 *   3) CREDIT_PACKS — buy credits in bulk with one USDC payment on Solana.
 *
 * To mint a code: just add a line. To generate random ones in the console:
 *   [...Array(6)].map(()=>"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random()*31)]).join("")
 */
var CREDIT_CONFIG = {
  walletBonus: 3, // free downloads for signing with a wallet
  signMessage:
    "MIDI CLIPZ — sign for your 3 free-download sign-on bonus. no gas, no cost, just vibes.",
};

/* CREDIT_PACKS — buy credits in bulk with ONE USDC payment on Solana, then spend
 * them on instant downloads (no wallet popup per clip). usd = price in cents.
 * Owner-tunable. A credit = one download of any track. */
var CREDIT_PACKS = [
  { credits: 5, usd: 99 }, // ~20c / credit
  { credits: 12, usd: 199 }, // ~17c / credit
  { credits: 35, usd: 499 }, // ~14c / credit — best value
];

/* CARD_PAY — real card payment for the credit packs via Stripe Payment Links.
 * Stripe hosts the checkout: no backend, no Stripe keys, and no card data ever touch
 * this site. For each CREDIT_PACKS entry, create a Payment Link in your Stripe
 * dashboard at that pack's price and set its success URL to:
 *     https://midi.funstuff.app/?paid=<credits>&sid={CHECKOUT_SESSION_ID}
 * (e.g. ?paid=5&sid=...). Paste the link URLs below, index-matched to CREDIT_PACKS.
 * On return the credits are granted once per Stripe session (same honor-system trust
 * as the rest of the store). A null slot just hides the card option for that pack.
 * Card can't cover an arbitrary cart total client-side (no backend to price/charge it),
 * so it tops up fixed-price credit packs; credits then pay for anything. */
var CARD_PAY = {
  packLinks: [
    "https://buy.stripe.com/bJeaEY8EXdPa3ai7YZ4ko00",
    "https://buy.stripe.com/5kQ3cw5sL3awh181AB4ko01",
    "https://buy.stripe.com/4gMfZi08r6mI7qy0wx4ko02",
  ],
};

var PROMO_CODES = {
  MIDI04: 3, // welcome pack
  DIALUP: 2,
  Y2KZ99: 1,
  HOLO50: 5, // the generous one
};

/* SOLANA_PAY — pay-with-crypto on Solana (USDC SPL transfer to the owner's wallet).
 * The cart total (in cents) is sent as USDC straight to `recipient`. No server,
 * no price feed: cents map 1:1 onto USDC (25c = 0.25 USDC). The USDC mint + decimals
 * and the recipient pubkey were verified on-chain against api.mainnet-beta.solana.com.
 * Solana fits micro-payments (sub-cent fees, sub-second finality).
 * To change where money lands, edit `recipient` (a base58 Solana address).
 * Swap `rpc` for a dedicated endpoint (Helius/QuickNode) for real traffic. */
var SOLANA_PAY = {
  recipient: "6siwM59nsmvnGxYghojEQ5X2xA1vcLKQgMdk4J8uxDBc", // <-- payments land in this wallet's USDC account
  usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // verified: USDC, 6 decimals
  decimals: 6,
  rpc: "https://solana-rpc.publicnode.com", // browser-friendly (CORS, keyless). swap for Helius/QuickNode for real traffic.
  chain: "solana:mainnet", // Wallet Standard chain id
  explorerTx: "https://solscan.io/tx/",
};

/* EVM_PAY — pay-with-USDC on an EVM chain (ERC-20 transfer to the owner's wallet), the
 * sibling of SOLANA_PAY for MetaMask / injected EIP-1193 wallets. Same USD-priced model:
 * cart cents map 1:1 onto USDC (25c = 0.25 USDC), so NO price oracle — we charge the
 * stablecoin, never volatile ETH. Defaults to Base (sub-cent gas, native Circle USDC).
 *   recipient  — where payments land. An EVM address you control; the SAME address works on
 *                any EVM chain, so changing `chainIdHex` below is safe.
 *   token      — the USDC ERC-20 contract ON THAT CHAIN. If you change the chain you MUST
 *                change this to that chain's USDC contract (per https://developers.circle.com).
 *   chainIdHex — the wallet is switched to (and, if missing, asked to add) this chain.
 * Verified: Base native USDC 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (6 dp), chainId 8453. */
var EVM_PAY = {
  recipient: "0x5f606Bb08397d84824859a8684153Bb893725D13", // <-- payments land here (your EVM wallet)
  token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // native USDC on Base, 6 decimals
  decimals: 6,
  chainIdHex: "0x2105", // Base mainnet (8453)
  chainName: "Base",
  // shown to the wallet only if Base isn't added yet (EIP-3085). public, keyless RPC; swap for your own.
  addChain: {
    chainId: "0x2105",
    chainName: "Base",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://mainnet.base.org"],
    blockExplorerUrls: ["https://basescan.org"],
  },
  explorerTx: "https://basescan.org/tx/",
};
