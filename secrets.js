/* secrets.js — the RARES config. Swap tracks / tiers / odds on the fly, right here.
 *
 * Secret tracks are NOT in the public CATALOG. They're found via the MYSTERY CRATE,
 * unlocked by the rarity baked into your seed (see seed.js). They cost a premium —
 * so even if a clever soul games the token to roll a holographic, the house wins. :)
 *
 * RARITY_TABLE: rarest first; cumulative roll in Seed.deriveRarity. The leftover
 * probability (~76%) is "no rare this seed". Tune freely.
 */
var RARITY_TABLE = [
  { tier: "holographic", p: 0.006 },
  { tier: "diamond",     p: 0.020 },
  { tier: "gold",        p: 0.060 },
  { tier: "silver",      p: 0.150 },
];

/* DEAL_TABLE — when a seed has NO rare, the crate is never empty: it drops a
   2-3 track deal pack at a discount. The discount % is "random" but DETERMINISTIC
   (a pure function of the seed) and OWNER-SET here, exactly like the rarity tiers.
   Cumulative p sums to 1.0 so every dud crate still pays out a discount. */
var DEAL_TABLE = [
  { pct: 50, p: 0.06 },   // jackpot coupon
  { pct: 33, p: 0.16 },
  { pct: 25, p: 0.30 },
  { pct: 15, p: 0.48 },
];

var RARITY = {
  silver:      { name: "SILVER",      cls: "r-silver",  odds: "~15%",  rank: 1, tag: "a tidy lil rare" },
  gold:        { name: "GOLD",        cls: "r-gold",    odds: "~6%",   rank: 2, tag: "shiny!" },
  diamond:     { name: "DIAMOND",     cls: "r-diamond", odds: "~2%",   rank: 3, tag: "seriously rare" },
  holographic: { name: "HOLOGRAPHIC", cls: "r-holo",    odds: "~0.6%", rank: 4, tag: "SUPER RARE — chase it" },
};

/* Produced by THE STUDIO (Totaka-spirit lounge set). title/bpm/key/dur get
   finalized from the gate; one secret per tier for now (add more, picked seeded). */
var SECRETS = [
  { id: "gelato",    tier: "silver",      price: 99,  tone: "teal",    title: "GELATO STAND", bpm: 100, key: "F maj",    dur: 34, blurb: "a scoop of marimba sunshine bouncing up to a melty C6 cherry. swing it, lounge it, lick the spoon." },
  { id: "moonjelly", tier: "gold",        price: 199, tone: "aqua",    title: "MOONJELLY",    bpm: 88,  key: "F maj",    dur: 33, blurb: "a wobbly lounge-jelly drifts thru the lobby aquarium. vibes go boing, rhodes go shimmer." },
  { id: "pinwheel",  tier: "diamond",     price: 499, tone: "purple",  title: "PINWHEEL",     bpm: 120, key: "F maj",    dur: 33, blurb: "a lil whistle cartwheels over a ii-V-I and lands on D6. cozy town-tune energy, swung + bouncy." },
  { id: "boots",     tier: "holographic", price: 999, tone: "aqua",    title: "BOOTS.WAV",    bpm: 120, key: "—",        dur: 48, dl: "wav", blurb: "the crown jewel: the holographic .wav. rarest pull in the crate — full stereo, no MIDI." },
];

function secretForTier(t) { for (var i = 0; i < SECRETS.length; i++) if (SECRETS[i].tier === t) return SECRETS[i]; return null; }
function secretById(id) { for (var i = 0; i < SECRETS.length; i++) if (SECRETS[i].id === id) return SECRETS[i]; return null; }
