/* seed.js — seeded RNG + the visitor TOKEN (a cookie).
 *
 * Your RARITY is BAKED INTO THE SEED: rarity = a pure function of your seed.
 * Re-roll the token (hit SHUFFLE, or clear the cookie, or... craft one) to roll
 * again. The token is checksummed, so a random hand-edit is rejected — you have
 * to produce a *valid* token whose seed happens to derive the rare you want.
 * The whole thing is right here in plain sight. Decode at your peril ;)
 *   token format:  MC-<seed in base36>-<2-char checksum>
 *   rarity:        deriveRarity(seed)  (see RARITY_TABLE in secrets.js)
 */
var Seed = (function () {
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function hash32(str) {              // FNV-1a
    var h = 2166136261 >>> 0;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function checksum(b36) { var c = (hash32("mc:" + b36) % 1296).toString(36); while (c.length < 2) c = "0" + c; return c; }
  function makeToken(seed) { var b = (seed >>> 0).toString(36); return "MC-" + b + "-" + checksum(b); }
  function parse(token) {
    if (!token) return null;
    var m = /^MC-([0-9a-z]+)-([0-9a-z]{2})$/.exec(token);
    if (!m || m[2] !== checksum(m[1])) return null;
    return parseInt(m[1], 36) >>> 0;
  }
  function getCookie(n) { var m = document.cookie.match(new RegExp("(?:^|; )" + n + "=([^;]*)")); return m ? decodeURIComponent(m[1]) : null; }
  function setCookie(n, v, days) {
    var d = new Date(); d.setTime(d.getTime() + days * 864e5);
    document.cookie = n + "=" + encodeURIComponent(v) + ";expires=" + d.toUTCString() + ";path=/;SameSite=Lax";
  }
  function randomSeed() { return (Math.floor(Math.random() * 0xFFFFFFFF)) >>> 0; }
  function getToken() {
    var t = getCookie("mc_token");
    if (t && parse(t) != null) return t;
    t = makeToken(randomSeed()); setCookie("mc_token", t, 365); return t;
  }
  function reroll() { var t = makeToken(randomSeed()); setCookie("mc_token", t, 365); return t; }
  function rngFor(seed) { return mulberry32((seed >>> 0) ^ 0x9e3779b9); }   // grid/chip stream
  function deriveRarity(seed) {                                            // rarity stream (independent)
    var r = mulberry32((seed >>> 0) ^ 0x5a17ace5)();
    var cum = 0, tbl = (window.RARITY_TABLE || []);
    for (var i = 0; i < tbl.length; i++) { cum += tbl[i].p; if (r < cum) return tbl[i].tier; }
    return null;
  }
  function deriveDeal(seed) {                                             // discount stream (independent)
    var r = mulberry32((seed >>> 0) ^ 0xdea1c0de)();
    var cum = 0, tbl = (window.DEAL_TABLE || []);
    for (var i = 0; i < tbl.length; i++) { cum += tbl[i].p; if (r < cum) return tbl[i].pct; }
    return tbl.length ? tbl[tbl.length - 1].pct : 10;
  }
  return { makeToken: makeToken, parse: parse, getToken: getToken, reroll: reroll,
           rngFor: rngFor, deriveRarity: deriveRarity, deriveDeal: deriveDeal, hash32: hash32, checksum: checksum };
})();
