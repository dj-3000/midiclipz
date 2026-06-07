/* ===========================================================
   MIDI CLIPZ engine. cart + one-click buy + clip player.
   client-side only; "purchases" unlock the real .mid download.
   =========================================================== */

var LS = "midiclipz.v1";
// bump when the rendered clips/*.mp3 or *.wav change, so the CDN/browser fetches fresh
// audio instead of a stale (louder) cached copy.
var CLIPV = "r4";
function clipUrl(p) {
  return p + "?v=" + CLIPV;
}
var State = {
  cart: [],
  owned: [],
  filter: "ALL",
  style: null, // the visitor's SOUND CHIP (soundfont style key)
  token: null,
  seed: 0,
  rarity: null,
  secretId: null,
  deal: null,
  priceOverride: {},
  dealClaimed: {},
  cratePrizes: [],
  revealed: {},
  credits: 0,
  redeemed: [],
  wallets: [],
  proofs: {}, // trackId -> {method:"crypto",chain,tx} : proof of a real on-chain purchase
  creditSids: [], // paid Stripe session ids (each funds N credit-downloads, server-verified)
  refreshRarity: function () {
    this.rarity = Seed.deriveRarity(this.seed); // tier string | null (from the seed)
    var s = this.rarity ? secretForTier(this.rarity) : null;
    this.secretId = s ? s.id : null;
    this.computeDeal();
  },
  computeDeal: function () {
    // the crate always pays out: discounts on NEW songs
    var pct = Seed.deriveDeal(this.seed);
    var rng = Seed.rngFor((this.seed ^ 0xc0ffee) >>> 0);
    var self = this;
    var pool = CATALOG.filter(function (t) {
      return t.isNew && self.owned.indexOf(t.id) < 0;
    });
    if (pool.length < 2)
      pool = CATALOG.filter(function (t) {
        return self.owned.indexOf(t.id) < 0;
      }); // fallback
    for (var i = pool.length - 1; i > 0; i--) {
      var j = Math.floor(rng() * (i + 1));
      var t = pool[i];
      pool[i] = pool[j];
      pool[j] = t;
    }
    var n = Math.min(pool.length, 2 + Math.floor(rng() * 2)); // 2 or 3
    this.deal = {
      pct: pct,
      ids: pool.slice(0, n).map(function (t) {
        return t.id;
      }),
    };
  },
  load: function () {
    try {
      var d = JSON.parse(localStorage.getItem(LS) || "{}");
      this.cart = d.cart || [];
      this.owned = d.owned || [];
      this.style = d.style || null;
      this.priceOverride = d.priceOverride || {};
      this.dealClaimed = d.dealClaimed || {};
      this.credits = d.credits || 0;
      this.redeemed = d.redeemed || [];
      this.wallets = d.wallets || [];
      this.proofs = d.proofs || {};
      this.creditSids = d.creditSids || [];
    } catch (e) {
      this.cart = [];
      this.owned = [];
      this.style = null;
      this.priceOverride = {};
      this.dealClaimed = {};
      this.credits = 0;
      this.redeemed = [];
      this.wallets = [];
      this.proofs = {};
      this.creditSids = [];
    }
    // default: AUTO = each track in its genre's native chip. SHUFFLE locks one.
    var valid = this.style === "auto" || sfByKey(this.style).key === this.style;
    if (!this.style || !valid) {
      this.style = "auto";
    }
    // visitor token (cookie) -> seed -> RNG + baked-in rarity
    this.token = Seed.getToken();
    this.seed = Seed.parse(this.token);
    this.refreshRarity();
  },
  save: function () {
    localStorage.setItem(
      LS,
      JSON.stringify({
        cart: this.cart,
        owned: this.owned,
        style: this.style,
        priceOverride: this.priceOverride,
        dealClaimed: this.dealClaimed,
        credits: this.credits,
        redeemed: this.redeemed,
        wallets: this.wallets,
        proofs: this.proofs,
        creditSids: this.creditSids,
      }),
    );
  },
};

function byId(id) {
  for (var i = 0; i < CATALOG.length; i++)
    if (CATALOG[i].id === id) return CATALOG[i];
  return null;
}
function byIdAny(id) {
  if (typeof id === "string" && id.slice(0, 3) === "cp:") {
    // a credit pack sitting in the cart
    var p = (window.CREDIT_PACKS || [])[parseInt(id.slice(3), 10)];
    return p
      ? {
          id: id,
          title: p.credits + " CREDITS",
          genre: "CREDITS",
          price: p.usd,
          tone: "gold",
          isPack: true,
          packCredits: p.credits,
          bpm: 0,
          key: "",
          dur: 0,
          blurb: "",
        }
      : null;
  }
  return byId(id) || (typeof secretById === "function" ? secretById(id) : null);
}
// which chip plays a track: AUTO -> its genre's native chip, else the locked chip.
function resolveChip(track) {
  var g = track.genre || "SECRET";
  return State.style === "auto" ? chipForGenre(g) : State.style;
}
// a track's download format: "mid" (default — MIDI + mp3 preview), or a sample format
// ("wav"/"mp3") for tracks that aren't MIDI and so have no .mid to sell.
function dlFormat(track) {
  return (track && track.dl) || "mid";
}
function isSample(track) {
  return dlFormat(track) !== "mid";
}
function mp3Url(track) {
  // preview/download URL. secrets + non-MIDI samples are chip-agnostic (one clips/<id>.mp3);
  // MIDI tracks have a per-chip variant.
  var sec = typeof secretById === "function" && secretById(track.id);
  return clipUrl(
    sec || isSample(track)
      ? "clips/" + track.id + ".mp3"
      : "clips/" + track.id + "__" + resolveChip(track) + ".mp3",
  );
}
function money(c) {
  return "$" + (c / 100).toFixed(2);
}
function centsLabel(c) {
  return c < 100 ? c + "¢" : money(c);
}
function dealPrice(c, pct) {
  return Math.max(1, Math.round(c * (1 - pct / 100)));
}
function effPrice(id) {
  var o = State.priceOverride;
  if (o && o[id] != null) return o[id]; // explicit override (legacy/manual)
  var t = byIdAny(id);
  if (!t) return 0;
  var dc = State.dealClaimed;
  if (dc && dc[id] != null) return dealPrice(t.price, dc[id]); // claimed crate discount
  return t.price;
}
var coRemoved = {}; // items deselected in the checkout modal — transient, never persisted to the cart
var coBuyNow = null; // single-item "Buy Now" checkout (an id) — bypasses the cart entirely
function checkoutItems() {
  // what the checkout modal is buying right now
  return coBuyNow
    ? [coBuyNow]
    : State.cart.filter(function (id) {
        return !coRemoved[id];
      });
}
function creditSplit() {
  // credits cover the priciest TRACK items first; credit packs are always paid
  var active = checkoutItems();
  var packs = active.filter(function (id) {
    return String(id).slice(0, 3) === "cp:";
  });
  var tracks = active
    .filter(function (id) {
      return String(id).slice(0, 3) !== "cp:";
    })
    .sort(function (a, b) {
      return effPrice(b) - effPrice(a);
    });
  var n = Math.min(State.credits || 0, tracks.length);
  var pay = tracks.slice(n).concat(packs);
  var remaining = pay.reduce(function (s, id) {
    return s + effPrice(id);
  }, 0);
  return {
    applied: n,
    coveredIds: tracks.slice(0, n),
    payIds: pay,
    remaining: remaining,
  };
}
function fmtDur(s) {
  var m = Math.floor(s / 60),
    r = s % 60;
  return m + ":" + (r < 10 ? "0" : "") + r;
}
function el(html) {
  var t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstChild;
}

/* ---------- WebAudio chiptune blips ---------- */
var AC = null;
function blip(freq, dur, type) {
  try {
    if (!AC) AC = new (window.AudioContext || window.webkitAudioContext)();
    var o = AC.createOscillator(),
      g = AC.createGain();
    o.type = type || "square";
    o.frequency.value = freq || 880;
    o.connect(g);
    g.connect(AC.destination);
    var t = AC.currentTime;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.18, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + (dur || 0.12));
    o.start(t);
    o.stop(t + (dur || 0.12) + 0.02);
  } catch (e) {}
}
function chimeUp() {
  blip(660, 0.09);
  setTimeout(function () {
    blip(990, 0.12);
  }, 90);
}
function chaChing() {
  blip(880, 0.08);
  setTimeout(function () {
    blip(1175, 0.08);
  }, 80);
  setTimeout(function () {
    blip(1568, 0.18, "triangle");
  }, 170);
}

/* ---------- sparkles ---------- */
function sparkles(n) {
  var layer = document.getElementById("sparkle-layer");
  var set = ["✦", "★", "♪", "💿", "✨", "🎵", "💸"];
  for (var i = 0; i < (n || 18); i++) {
    (function () {
      var s = document.createElement("span");
      s.className = "spark";
      s.textContent = set[Math.floor(Math.random() * set.length)];
      s.style.left = Math.random() * 100 + "vw";
      s.style.top = -Math.random() * 10 + "px";
      s.style.animationDelay = Math.random() * 0.5 + "s";
      s.style.fontSize = 14 + Math.random() * 22 + "px";
      layer.appendChild(s);
      setTimeout(function () {
        s.remove();
      }, 2200);
    })();
  }
}

/* ---------- PLAYER ---------- */
var Player = {
  aud: null,
  cur: null,
  timer: null,
  played: false, // played = user has previewed a track since launch
  init: function () {
    this.aud = document.getElementById("aud");
    var self = this;
    this.aud.addEventListener("ended", function () {
      self.next();
    });
    this.aud.addEventListener("timeupdate", function () {
      var bar = document.querySelector("#npBar i");
      if (bar && self.aud.duration)
        bar.style.width =
          (100 * self.aud.currentTime) / self.aud.duration + "%";
    });
  },
  play: function (id, keepChip) {
    if (this.cur === id && !this.aud.paused) {
      this.aud.pause();
      this._mark();
      return;
    }
    if (this.cur === id && this.aud.paused && this.aud.src) {
      this.played = true;
      this.aud.play();
      this._np(id);
      this._mark();
      return;
    }
    // switching to a new track plays it in its DEFAULT (auto) chip — unless we're keeping the chip
    // (a manual chip change, or a fresh randomize that picked this very track).
    if (!keepChip && State.style !== "auto") {
      State.style = "auto";
      State.save();
      UI.renderChip();
    }
    this.cur = id;
    // secrets play a single chip-agnostic file (clips/<id>.mp3) — trivially swappable for real GarageBand audio
    this.aud.src = mp3Url(byIdAny(id));
    this.aud.onerror = function () {
      Player.aud.onerror = null;
      Player.aud.src = clipUrl("clips/" + id + ".mp3");
      Player.aud.play();
    };
    this.played = true;
    this.aud.play();
    this._np(id);
    this._mark();
    blip(1320, 0.05, "triangle");
  },
  _np: function (id) {
    // NOW PLAYING line + marquee
    var it = byIdAny(id),
      sec = typeof secretById === "function" && secretById(id);
    document.getElementById("npTitle").textContent = sec
      ? it.title + "  —  ✦ SECRET ✦"
      : it.title +
        "  —  " +
        it.genre +
        "  (" +
        it.bpm +
        "bpm) · ▣ " +
        sfByKey(resolveChip(it)).name;
    this._marquee(it);
  },
  cue: function (id) {
    // SHUFFLE before any preview: select + show a track, ready to play, no auto-start
    this.aud.pause();
    this.cur = id;
    var it = byIdAny(id);
    this.aud.src = mp3Url(it); // preloaded so ▶ starts it instantly
    document.getElementById("npTitle").textContent =
      it.title + "  —  hit ▶ to spin it";
    this._marquee(it);
    var bar = document.querySelector("#npBar i");
    if (bar) bar.style.width = "0";
    this._mark();
  },
  stop: function () {
    this.aud.pause();
    this.aud.currentTime = 0;
    this.cur = null;
    this._mark();
    document.getElementById("npTitle").textContent = "— stopped —";
    var bar = document.querySelector("#npBar i");
    if (bar) bar.style.width = "0";
  },
  next: function () {
    var list = currentList();
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i].id === this.cur) idx = i;
    if (idx >= 0 && idx + 1 < list.length) {
      this.play(list[idx + 1].id);
    } else {
      this.stop();
    }
  },
  _mark: function () {
    var self = this;
    document.querySelectorAll(".cart").forEach(function (c) {
      var on = c.dataset.id === self.cur && !self.aud.paused;
      c.classList.toggle("playing", on);
      var b = c.querySelector(".playbtn");
      if (b) b.textContent = on ? "❚❚" : "▶";
    });
    var np = document.getElementById("npPlay");
    if (np) np.textContent = self.cur && !self.aud.paused ? "■" : "▶";
  },
  _marquee: function (it) {
    document.getElementById("marquee").textContent =
      "♪ NOW SPINNING: " +
      it.title +
      " (" +
      (it.genre || "secret") +
      ", " +
      it.key +
      ") ♪ " +
      it.blurb +
      " ♪ only " +
      centsLabel(it.price) +
      "!! ♪";
  },
  toggle: function () {
    // NOW PLAYING button: ▶ plays when stopped, ■ STOPS when playing (not pause)
    if (this.cur && !this.aud.paused) {
      this.stop();
      return;
    }
    var id = this.cur || (currentList()[0] || {}).id;
    if (id) this.play(id);
  },
  locate: function () {
    // clicking the NOW PLAYING title scrolls the grid to the current track
    if (!this.cur) return;
    var card = document.querySelector('.cart[data-id="' + this.cur + '"]');
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      card.classList.remove("locate");
      void card.offsetWidth;
      card.classList.add("locate");
    }
  },
};

/* ---------- filtered list ---------- */
function currentList() {
  var f = State.filter;
  if (f === "ALL") {
    // seeded shuffle -> NEW spread throughout
    var rng = Seed.rngFor(State.seed),
      a = CATALOG.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(rng() * (i + 1));
      var t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }
  if (f === "NEW")
    return CATALOG.filter(function (x) {
      return x.isNew;
    });
  if (f === "OWNED")
    return CATALOG.filter(function (x) {
      return State.owned.indexOf(x.id) >= 0;
    });
  var g = CATALOG.filter(function (x) {
    return x.genre === f;
  }); // genre view -> NEW at the top
  return g
    .filter(function (x) {
      return x.isNew;
    })
    .concat(
      g.filter(function (x) {
        return !x.isNew;
      }),
    );
}
// secrets are never in CATALOG, so they never surface in the grid or in SHUFFLE.

/* ---------- RENDER ---------- */
function renderGenres() {
  var box = document.getElementById("genreList");
  var genres = [];
  CATALOG.forEach(function (it) {
    if (genres.indexOf(it.genre) < 0) genres.push(it.genre);
  });
  // seeded shuffle of the genre tabs (SHUFFLE re-rolls these too)
  var grng = Seed.rngFor((State.seed ^ 0x6f) >>> 0);
  for (var gi = genres.length - 1; gi > 0; gi--) {
    var gj = Math.floor(grng() * (gi + 1));
    var gt = genres[gi];
    genres[gi] = genres[gj];
    genres[gj] = gt;
  }
  var tabs = [
    ["ALL", "ALL CLIPZ", CATALOG.length],
    [
      "NEW",
      "✨ NEW!",
      CATALOG.filter(function (i) {
        return i.isNew;
      }).length,
    ],
    ["OWNED", "🎧 MY CLIPZ", State.owned.length],
  ];
  genres.forEach(function (g) {
    tabs.push([
      g,
      g,
      CATALOG.filter(function (i) {
        return i.genre === g;
      }).length,
    ]);
  });
  box.innerHTML = "";
  tabs.forEach(function (t) {
    var b = el(
      '<button class="gbtn' +
        (State.filter === t[0] ? " on" : "") +
        '">' +
        t[1] +
        '<span class="ct">' +
        t[2] +
        "</span></button>",
    );
    b.onclick = function () {
      State.filter = t[0];
      blip(523, 0.05);
      renderGenres();
      renderGrid();
    };
    box.appendChild(b);
  });
}

// the download control for an OWNED track. MIDI tracks get the split (.mid + .mp3); a
// non-MIDI sample (no .mid to sell) gets a single full-width button in its own format.
function dlButtonsHTML(it) {
  if (dlFormat(it) === "mid") {
    return (
      '<span class="dlsplit">' +
      '<button class="btn dl dlh" type="button" onclick="UI.getMid(\'' + it.id +
      '\')" title="download the MIDI file">.mid</button>' +
      '<button class="btn dl dlh" type="button" onclick="UI.getMp3(\'' + it.id +
      '\')" title="download the MP3 for the current sound chip">.mp3</button>' +
      "</span>"
    );
  }
  var fmt = dlFormat(it); // "wav" | "mp3"
  var fn = fmt === "wav" ? "getWav" : "getMp3";
  return (
    '<span class="dlsingle">' +
    '<button class="btn dl dlh dlfull" type="button" onclick="UI.' + fn + "('" + it.id +
    "')\" title=\"download the ." + fmt + ' file">.' + fmt + "</button>" +
    "</span>"
  );
}

// cardHTML renders the cartridge for the grid AND for the crate reveal.
// opts: { ctx:'crate', idx, discount:pct, secret:true, rarity:'tier' }
function cardHTML(it, opts) {
  opts = opts || {};
  var owned = State.owned.indexOf(it.id) >= 0;
  var inCart = State.cart.indexOf(it.id) >= 0;
  var crate = opts.ctx === "crate";
  var disc = opts.discount || 0;
  if (!disc && !crate) {
    var dcm = State.dealClaimed;
    if (dcm && dcm[it.id] != null) disc = dcm[it.id];
  } // claimed crate deal sticks to grid/cart
  var price = disc ? dealPrice(it.price, disc) : it.price;
  var rarityCls = opts.rarity ? " " + RARITY[opts.rarity].cls : "";
  var pill = opts.secret ? "✦ " + RARITY[opts.rarity].name : it.genre;
  var actions;
  if (owned) {
    actions = '<span class="btn owned">✓ OWNED</span>' + dlButtonsHTML(it);
  } else {
    var addH = crate
      ? "UI.crateAdd(" + opts.idx + ")"
      : "UI.add('" + it.id + "')";
    var buyH = crate
      ? "UI.crateBuy(" + opts.idx + ")"
      : "UI.buyNow('" + it.id + "')";
    var credH = crate
      ? "UI.crateCredit(" + opts.idx + ")"
      : "UI.useCredit('" + it.id + "')";
    var addBtn =
      '<button class="btn add' +
      (inCart ? " inn" : "") +
      '" title="add to cart" onclick="' +
      addH +
      '">' +
      (inCart ? "✓" : "+") +
      "</button>";
    if (State.credits > 0) {
      // has credits -> redeem one instantly. no paid Buy Now while credits exist.
      actions =
        addBtn +
        '<button class="btn cred" title="use 1 free credit" onclick="' +
        credH +
        '">★ FREE</button>';
    } else {
      var buyLabel = disc
        ? "BUY <s>" + centsLabel(it.price) + "</s> " + centsLabel(price)
        : "BUY NOW ♪ " + centsLabel(price);
      actions =
        addBtn +
        '<button class="btn buy" onclick="' +
        buyH +
        '">' +
        buyLabel +
        "</button>";
    }
  }
  var burst = disc
    ? '<div class="new-burst deal">-' + disc + "%</div>"
    : !crate && it.isNew
      ? '<div class="new-burst">NEW!</div>'
      : opts.secret
        ? '<div class="new-burst rare">★</div>'
        : "";
  var tag = opts.secret
    ? ""
    : ' &middot; <span class="chiptag">▣ ' +
      sfByKey(chipForGenre(it.genre || "SECRET")).name +
      "</span>";
  return (
    "" +
    '<div class="cart tone-' +
    it.tone +
    (owned ? " owned" : "") +
    rarityCls +
    (opts.secret ? " secretcard" : "") +
    '" data-id="' +
    it.id +
    '">' +
    burst +
    '<div class="price-tag">' +
    centsLabel(price) +
    "</div>" +
    '<div class="screws"><i></i><i></i></div>' +
    '<div class="toprow">' +
    '<button class="playbtn" onclick="Player.play(\'' +
    it.id +
    "')\">▶</button>" +
    '<div class="ttl">' +
    it.title +
    "</div>" +
    "</div>" +
    '<div class="label">' +
    '<span class="gp">' +
    pill +
    "</span>" +
    '<div class="blurb">' +
    it.blurb +
    "</div>" +
    '<div class="meta">' +
    it.key +
    " &middot; " +
    it.bpm +
    " BPM &middot; " +
    fmtDur(it.dur) +
    tag +
    "</div>" +
    "</div>" +
    '<div class="actions">' +
    actions +
    "</div>" +
    "</div>"
  );
}

function renderGrid() {
  var list = currentList();
  var grid = document.getElementById("grid");
  document.getElementById("filterLabel").textContent =
    "showing: " +
    (State.filter === "ALL"
      ? "ALL CLIPZ"
      : State.filter === "NEW"
        ? "NEW DROPS"
        : State.filter === "OWNED"
          ? "MY CLIPZ"
          : State.filter);
  if (!list.length) {
    grid.innerHTML =
      '<div class="empty">no clipz here yet — go buy some!! 🛒</div>';
    return;
  }
  grid.innerHTML = list.map(cardHTML).join("");
  Player._mark();
}

function updateCartUI() {
  var n = State.cart.length;
  var total = State.cart.reduce(function (s, id) {
    return s + effPrice(id);
  }, 0);
  document.getElementById("cartCount").textContent = n;
  document.getElementById("cartTotal").textContent = money(total);
  document.getElementById("ownedNum").textContent = State.owned.length;
  document.getElementById("ownedTot").textContent = CATALOG.length;
  var cv = document.getElementById("credView");
  if (cv)
    cv.textContent =
      "★ " + State.credits + " credit" + (State.credits === 1 ? "" : "s");
  // keep every visible card's + / ✓ button honest about whether the track is actually in the cart,
  // even if the cart changed without a full grid re-render (otherwise a "+" can secretly mean "remove").
  var inCart = {};
  State.cart.forEach(function (id) {
    inCart[id] = 1;
  });
  document.querySelectorAll("#grid .cart[data-id]").forEach(function (card) {
    var add = card.querySelector(".btn.add");
    if (!add) return;
    var on = !!inCart[card.dataset.id];
    add.classList.toggle("inn", on);
    add.textContent = on ? "✓" : "+";
  });
  var btn = document.getElementById("cartBtn");
  btn.classList.remove("bump");
  void btn.offsetWidth;
  btn.classList.add("bump");
}

/* ---------- UI / actions ---------- */
var UI = {
  add: function (id, price) {
    if (State.owned.indexOf(id) >= 0) return;
    var i = State.cart.indexOf(id);
    if (i < 0) {
      State.cart.push(id);
      if (price != null) State.priceOverride[id] = price;
      chimeUp();
    } else {
      State.cart.splice(i, 1);
      delete State.priceOverride[id];
      blip(300, 0.08);
    }
    State.save();
    updateCartUI();
    renderGrid();
    if (document.getElementById("cartDrawer").classList.contains("on"))
      UI.renderCart();
    UI.syncCrateCards(id);
  },
  buyNow: function (id) {
    // quick-buy THIS one track -> straight to the paid checkout. never touches the cart
    if (State.owned.indexOf(id) >= 0) return;
    coBuyNow = id;
    coRemoved = {}; // single-item checkout: the cart is left exactly as it was
    var cm = document.getElementById("crateModal");
    if (cm) cm.classList.remove("on"); // came from the crate? close it
    UI._openCheckout(); // pay with card or Solana, same gating as the cart
  },
  getMp3: function (id) {
    // download the MP3 for the CURRENTLY selected chip variant. the mp3 is the free PREVIEW
    // (you can already stream it), so it stays a direct fetch — the paid good is the .mid.
    var it = byIdAny(id);
    if (!it) return;
    UI._download(mp3Url(it));
    blip(660, 0.05);
  },
  getWav: function (id) {
    // the WAV is the PAID product for a sample track — gate it like a .mid (the .mp3 stays the
    // free preview). routes through /api/redeem so the full file isn't directly downloadable.
    if (!byIdAny(id)) return;
    UI.getProduct(id);
  },
  _recordProof: function (ids, proof) {
    // tag each purchased TRACK (not credit packs) with the on-chain proof that paid for it.
    (ids || []).forEach(function (id) {
      if (String(id).slice(0, 3) !== "cp:") State.proofs[id] = proof;
    });
    State.save();
  },
  _download: function (url, filename) {
    var a = document.createElement("a");
    a.href = url;
    a.download = filename || url.split("?")[0].split("/").pop();
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  },
  getProduct: function (id) {
    // the PAID good (.mid for MIDI tracks, .wav for sample tracks). the backend mints a
    // short-lived signed URL after verifying our proof of purchase; the file is never
    // reachable directly. proofs to try: an on-chain tx for this track, then each Stripe sid.
    var ext = dlFormat(byIdAny(id)); // "mid" | "wav"
    var fname = id + "." + ext;
    var legacy = (ext === "wav" ? "clips/" : "midi/") + fname; // static-host fallback (no backend)
    var attempts = [];
    if (State.proofs[id]) attempts.push(State.proofs[id]);
    (State.creditSids || []).forEach(function (sid) {
      attempts.push({ method: "stripe", sid: sid });
    });
    if (typeof fetch !== "function") {
      return UI._download(legacy, fname); // ancient browser: legacy path
    }

    function tryNext(i) {
      if (i >= attempts.length) {
        UI.toast("couldn't verify a purchase for this track");
        blip(220, 0.12);
        return;
      }
      var body = Object.assign({ id: id }, attempts[i]);
      fetch("/api/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
        .then(function (r) {
          if (r.status === 404 || r.status === 501) {
            // no backend deployed (plain static host) -> legacy direct download
            UI._download(legacy, fname);
            return null;
          }
          return r.json().then(function (d) {
            return { ok: r.status === 200, d: d };
          });
        })
        .then(function (res) {
          if (!res) return; // legacy path already handled
          if (res.ok && res.d && res.d.url) UI._download(res.d.url, fname);
          else tryNext(i + 1); // this proof was rejected, try the next
        })
        .catch(function () {
          tryNext(i + 1);
        });
    }
    tryNext(0);
  },
  getMid: function (id) {
    UI.getProduct(id); // MIDI product, through the gate
  },
  renderChip: function () {
    var box = document.getElementById("chipBox");
    if (!box) return;
    var isAuto = State.style === "auto";
    var nowName = isAuto ? "⚡ AUTO" : sfByKey(State.style).name;
    var nowBlip = isAuto
      ? "genre-matched — each track in its native voice"
      : sfByKey(State.style).blip;
    var opts = [{ key: "auto", name: "⚡ AUTO" }].concat(
      SOUNDFONTS.map(function (s) {
        return { key: s.key, name: s.name };
      }),
    );
    var btns = opts
      .map(function (o) {
        return (
          '<button class="chipbtn' +
          (o.key === State.style ? " on" : "") +
          '" onclick="UI.setStyle(\'' +
          o.key +
          "')\">" +
          o.name +
          "</button>"
        );
      })
      .join("");
    box.innerHTML =
      '<div class="chipnow">▣ ' +
      nowName +
      "</div>" +
      '<div class="chipblip">' +
      nowBlip +
      "</div>" +
      '<div class="chiprow">' +
      btns +
      "</div>" +
      '<button class="chipshuffle" onclick="UI.reroll()">🎲 SHUFFLE CHIP</button>' +
      '<div class="chiptiny">AUTO matches the chip to the genre · or lock one for the whole store</div>';
  },
  setStyle: function (k) {
    State.style = k;
    State.save();
    blip(740, 0.05);
    UI.renderChip();
    var c = Player.cur; // re-voice whatever is playing, keeping the chosen chip
    if (c) {
      Player.cur = null;
      Player.aud.pause();
      Player.play(c, true);
    }
  },
  reroll: function () {
    // SHUFFLE = re-roll the TOKEN: new seed -> new order, new chip, new crate roll
    State.token = Seed.reroll();
    State.seed = Seed.parse(State.token);
    State.refreshRarity();
    var r = Seed.rngFor((State.seed ^ 0x1234) >>> 0);
    State.style = SOUNDFONTS[Math.floor(r() * SOUNDFONTS.length)].key; // lock a random chip too
    State.dealClaimed = {}; // fresh token = fresh crate -> old claims clear
    State.save();
    sparkles(12);
    chaChing();
    var tv = document.getElementById("tokenView");
    if (tv) tv.textContent = State.token;
    UI.renderChip();
    UI.renderCrate();
    renderGenres();
    renderGrid();
    // pick a RANDOM track from the current view; play it if the user's already previewing, else just select it
    var list = currentList();
    if (list.length) {
      var pick = list[Math.floor(r() * list.length)].id;
      if (Player.played) {
        Player.cur = null;
        Player.aud.pause();
        Player.play(pick, true);
      } // keep the randomized chip for THIS track
      else {
        Player.cue(pick);
      }
    }
  },
  renderCrate: function () {
    var box = document.getElementById("crateBox"),
      panel = document.getElementById("cratePanel");
    if (!box) return;
    var d = State.deal || { pct: 0, ids: [] };
    if (State.rarity) {
      var rr = RARITY[State.rarity];
      panel.className = "panel cratepanel " + rr.cls;
      box.innerHTML =
        '<div class="crateglow">✦ ' +
        rr.name +
        " inside ✦</div>" +
        '<div class="cratehint">a ' +
        rr.name.toLowerCase() +
        " secret + " +
        d.pct +
        "% off new songs</div>" +
        '<button class="cratebtn glow" onclick="UI.openCrate()">🎁 OPEN CRATE</button>';
    } else {
      panel.className = "panel cratepanel dealcrate";
      box.innerHTML =
        '<div class="crateglow">🎁 a prize crate</div>' +
        '<div class="cratehint">' +
        d.pct +
        "% off " +
        d.ids.length +
        " new songs inside</div>" +
        '<button class="cratebtn glow" onclick="UI.openCrate()">🎁 OPEN CRATE</button>';
    }
  },
  openCrate: function () {
    // the crate is a prize box: a secret (if your seed has one) + discounts on new songs.
    var prizes = [];
    if (State.rarity && State.secretId) {
      prizes.push({ id: State.secretId, kind: "secret", rarity: State.rarity });
    }
    var d = State.deal || { pct: 0, ids: [] };
    d.ids.forEach(function (id) {
      prizes.push({ id: id, kind: "deal", discount: d.pct });
    });
    State.cratePrizes = prizes;
    State.revealed = {};
    UI.renderCrateModal();
    document.getElementById("overlay").classList.add("on");
    document.getElementById("crateModal").classList.add("on");
    document.body.classList.add("noscroll");
    blip(700, 0.06);
  },
  renderCrateModal: function () {
    var body = document.getElementById("crateModalBody"),
      title = document.getElementById("crateModalTitle");
    var prizes = State.cratePrizes || [];
    title.textContent = State.rarity
      ? "✦ " + RARITY[State.rarity].name + " CRATE ✦"
      : "🎁 PRIZE CRATE";
    var sub = State.rarity
      ? "a " +
        RARITY[State.rarity].name +
        " secret + deals on new songs — flip each card"
      : "deals on new songs — flip a card to reveal";
    var cards = prizes
      .map(function (p, idx) {
        var cls = State.revealed[idx] ? "cardslot revealed" : "cardslot";
        return (
          '<div class="' +
          cls +
          '" id="crateSlot-' +
          idx +
          '">' +
          UI._crateSlotHTML(idx) +
          "</div>"
        );
      })
      .join("");
    body.innerHTML =
      '<div class="crate-sub">' +
      sub +
      '</div><div class="cratecards">' +
      cards +
      "</div>";
  },
  _crateSlotHTML: function (idx) {
    // inner markup for ONE crate slot (face-down back, or revealed card)
    var p = State.cratePrizes[idx];
    if (!p) return "";
    if (!State.revealed[idx]) {
      var bk =
        p.kind === "secret" ? " secret " + RARITY[p.rarity].cls : " deal";
      var lbl = p.kind === "secret" ? "★ SECRET ★" : "click to reveal";
      return (
        '<button class="cardback' +
        bk +
        '" onclick="UI.revealCard(' +
        idx +
        ')">' +
        '<span class="cb-q">?</span><span class="cb-hint">' +
        lbl +
        "</span></button>"
      );
    }
    var it = byIdAny(p.id);
    var opts =
      p.kind === "secret"
        ? { ctx: "crate", idx: idx, secret: true, rarity: p.rarity }
        : { ctx: "crate", idx: idx, discount: p.discount };
    return cardHTML(it, opts);
  },
  _renderCrateSlot: function (idx, pop) {
    // re-render just ONE slot; pop animates only this card
    var slot = document.getElementById("crateSlot-" + idx);
    if (!slot) return;
    slot.className = State.revealed[idx] ? "cardslot revealed" : "cardslot";
    slot.innerHTML = UI._crateSlotHTML(idx);
    if (pop && State.revealed[idx]) {
      slot.classList.remove("pop");
      void slot.offsetWidth;
      slot.classList.add("pop");
    }
  },
  syncCrateCards: function (interactId) {
    // after a buy/credit: refresh revealed cards, pop ONLY the touched one
    if (!document.getElementById("crateModal").classList.contains("on")) return;
    var prizes = State.cratePrizes || [];
    for (var i = 0; i < prizes.length; i++) {
      if (!State.revealed[i]) continue; // leave face-down backs alone (don't restart their wiggle)
      UI._renderCrateSlot(i, prizes[i].id === interactId);
    }
  },
  revealCard: function (idx) {
    if (State.revealed[idx]) return;
    State.revealed[idx] = true;
    var p = State.cratePrizes[idx];
    if (p.kind === "deal" && p.discount) {
      State.dealClaimed[p.id] = p.discount;
    } // claim the discount: applies on grid/cart/checkout, not just in the crate
    State.save();
    UI._renderCrateSlot(idx, true); // flip + pop ONLY this card
    renderGrid(); // the discounted song now shows its deal price out on the grid
    if (document.getElementById("cartDrawer").classList.contains("on"))
      UI.renderCart();
    updateCartUI();
    if (p.kind === "secret") {
      chaChing();
      sparkles(p.rarity === "holographic" ? 60 : 30);
    } else {
      chimeUp();
      sparkles(10);
    }
  },
  crateAdd: function (idx) {
    UI.add(State.cratePrizes[idx].id);
  }, // discount already claimed on reveal -> effPrice handles it
  crateBuy: function (idx) {
    var p = State.cratePrizes[idx];
    UI.buyNow(p.id);
  },
  crateCredit: function (idx) {
    UI.useCredit(State.cratePrizes[idx].id);
  },

  /* ---------- CREDITS ---------- */
  renderCredits: function () {
    var box = document.getElementById("creditBox");
    if (!box) return;
    var bonus = (window.CREDIT_CONFIG && CREDIT_CONFIG.walletBonus) || 3;
    var packs = (window.CREDIT_PACKS || [])
      .map(function (p, i) {
        return (
          '<button class="credpack card" id="pack' +
          i +
          '" onclick="UI.buyCreditsCard(' +
          i +
          ')">' +
          "<b>" +
          p.credits +
          '</b> credits<span class="cpprice">💳 ' +
          centsLabel(p.usd) +
          "</span></button>"
        );
      })
      .join("");
    box.innerHTML =
      '<div class="credbal">★ ' +
      State.credits +
      "</div>" +
      '<div class="credsub">credit' +
      (State.credits === 1 ? "" : "s") +
      " · 1 = an instant free download</div>" +
      (packs
        ? '<div class="credpacks-h">💳 BUY CREDITS BY CARD</div><div class="credpacks">' +
          packs +
          "</div>"
        : "") +
      '<div class="credrow"><input id="codeInput" maxlength="6" placeholder="GIFT CODE" ' +
      'onkeydown="if(event.key===\'Enter\')UI.redeemCode()"><button class="credbtn" onclick="UI.redeemCode()">REDEEM</button></div>' +
      (State.wallets.length === 0
        ? '<button class="credwallet" onclick="UI.connectWallet()">◎ SIGN WITH SOLANA → ' +
          bonus +
          " FREE</button>"
        : "") +
      (State.wallets.length === 0
        ? '<div class="credtiny">sign-on bonus: connect a Solana wallet &amp; sign (no gas) for ' +
          bonus +
          " free credits.</div>"
        : "");
    var cv = document.getElementById("credView");
    if (cv)
      cv.textContent =
        "★ " + State.credits + " credit" + (State.credits === 1 ? "" : "s");
  },
  redeemCode: function () {
    var inp = document.getElementById("codeInput");
    if (!inp) return;
    var code = (inp.value || "").trim().toUpperCase();
    if (!code) return;
    if (State.redeemed.indexOf(code) >= 0) {
      UI.toast("already redeemed " + code);
      blip(240, 0.1);
      return;
    }
    var amt = typeof PROMO_CODES === "object" ? PROMO_CODES[code] : 0;
    if (!amt) {
      UI.toast("invalid code");
      blip(200, 0.14);
      inp.value = "";
      return;
    }
    State.redeemed.push(code);
    State.credits += amt;
    State.save();
    inp.value = "";
    chaChing();
    sparkles(24);
    UI.toast("+" + amt + " credits! ★");
    UI.renderCredits();
    renderGrid();
    UI.syncCrateCards(null);
  },
  connectWallet: function () {
    // sign-on bonus, now on Solana (instant, gasless signMessage)
    if (!window.SolanaPay) {
      UI.toast("crypto checkout still loading — one sec");
      return;
    }
    var bonus = (window.CREDIT_CONFIG && CREDIT_CONFIG.walletBonus) || 3;
    var msg =
      (window.CREDIT_CONFIG && CREDIT_CONFIG.signMessage) ||
      "MIDI CLIPZ sign-on bonus";
    window.SolanaPay.signMessage(msg)
      .then(function (r) {
        var addr = r && r.address;
        if (!addr) return; // base58 (case-sensitive) — do NOT lowercase
        if (State.wallets.indexOf(addr) >= 0) {
          UI.toast("this wallet already claimed its bonus");
          return;
        }
        State.wallets.push(addr);
        State.credits += bonus;
        State.save();
        chaChing();
        sparkles(30);
        UI.toast("signed! +" + bonus + " free credits ★");
        UI.renderCredits();
        renderGrid();
        UI.syncCrateCards(null);
      })
      .catch(function (e) {
        var m = (e && e.message) || "";
        UI.toast(
          /reject|cancel|declin|user/i.test(m)
            ? "signature cancelled"
            : m || "could not sign",
        );
      });
  },
  buyCreditsCard: function (i) {
    // real card via Stripe Payment Link — Stripe-hosted, no card data ever touches this site.
    // open it in a POPUP so the storefront stays put; its success URL (?paid=N&sid=...) posts
    // back to us (handlePayPopup) and the balance updates live. popup blocked -> redirect.
    var url = window.CARD_PAY && CARD_PAY.packLinks && CARD_PAY.packLinks[i];
    if (!url) {
      UI.toast("card checkout isn't set up yet — add ur Stripe links in credits.js");
      blip(220, 0.12);
      return;
    }
    var pop = null;
    try {
      pop = window.open(url, "midiclipz_pay", "popup=yes,width=480,height=760");
    } catch (e) {}
    if (!pop) {
      location.href = url; // popup blocked -> full redirect; claimCardReturn handles the return
      return;
    }
    blip(880, 0.06);
  },
  useCredit: function (id) {
    if (State.credits <= 0 || State.owned.indexOf(id) >= 0) return;
    State.owned.push(id);
    State.credits--;
    var ci = State.cart.indexOf(id);
    if (ci >= 0) {
      State.cart.splice(ci, 1);
      delete State.priceOverride[id];
    }
    State.save();
    chaChing();
    sparkles(20);
    UI.toast("redeemed a credit — free download! ★");
    updateCartUI();
    UI.renderCredits();
    renderGenres();
    renderGrid();
    UI.syncCrateCards(id);
  },
  toast: function (msg) {
    var t = document.getElementById("toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(UI._tt);
    UI._tt = setTimeout(function () {
      t.classList.remove("show");
    }, 2300);
  },
  openCart: function () {
    UI.renderCart();
    document.getElementById("cartDrawer").classList.add("on");
    document.getElementById("overlay").classList.add("on");
    document.body.classList.add("noscroll");
    blip(700, 0.06);
  },
  openMenu: function () {
    document.getElementById("side").classList.add("menuopen");
    document.getElementById("overlay").classList.add("on");
    document.body.classList.add("noscroll");
    blip(600, 0.05);
  },
  renderCart: function () {
    var box = document.getElementById("cartItems");
    if (!State.cart.length) {
      box.innerHTML =
        '<div class="empty">ur cart is empty!<br>add some clipz 💿</div>';
    } else {
      box.innerHTML = State.cart
        .map(function (id) {
          var it = byIdAny(id);
          return (
            '<div class="ci tone-' +
            it.tone +
            '"><span class="chip"></span>' +
            '<span class="nm">' +
            it.title +
            "</span>" +
            '<span class="pr">' +
            centsLabel(effPrice(id)) +
            "</span>" +
            '<button class="rm" onclick="UI.add(\'' +
            id +
            "')\">✕</button></div>"
          );
        })
        .join("");
    }
    var total = State.cart.reduce(function (s, id) {
      return s + effPrice(id);
    }, 0);
    document.getElementById("drawerTotal").textContent = money(total);
    document.getElementById("checkoutBtn").disabled = !State.cart.length;
  },
  closeAll: function () {
    document.getElementById("cartDrawer").classList.remove("on");
    document.getElementById("side").classList.remove("menuopen");
    document.getElementById("overlay").classList.remove("on");
    document.getElementById("checkoutModal").classList.remove("on");
    document.getElementById("receiptModal").classList.remove("on");
    var cm = document.getElementById("crateModal");
    if (cm) cm.classList.remove("on");
    document.body.classList.remove("noscroll");
    coRemoved = {}; // closing checkout discards any in-modal removals (cart is unchanged)
    coBuyNow = null; // and drops the single-item Buy Now context
  },
  setFilter: function (f) {
    State.filter = f;
    blip(523, 0.05);
    renderGenres();
    renderGrid();
  },
  marqueeGo: function () {
    // marquee click — a SEPARATE path from the now-playing title (will diverge later)
    if (!Player.cur || Player.aud.paused) return; // only jump to the current track when something is actually playing
    var card = document.querySelector('.cart[data-id="' + Player.cur + '"]');
    if (card) card.scrollIntoView({ behavior: "smooth", block: "center" });
  },
  coRemove: function (id) {
    coRemoved[id] = true;
    UI.renderCheckout();
  }, // deselect from THIS checkout only; cart untouched
  checkout: function () {
    // full-cart checkout (from the cart drawer)
    if (!State.cart.length) return;
    coBuyNow = null;
    coRemoved = {}; // fresh checkout shows the whole cart
    UI._openCheckout();
  },
  _openCheckout: function () {
    // render + open the checkout modal for whatever checkoutItems() is
    if (!checkoutItems().length) return;
    UI.renderCheckout();
    document.getElementById("cartDrawer").classList.remove("on");
    document.getElementById("checkoutModal").classList.add("on");
    document.getElementById("overlay").classList.add("on");
    document.body.classList.add("noscroll");
    blip(880, 0.06);
  },
  renderCheckout: function () {
    var sp = creditSplit(),
      covered = {};
    sp.coveredIds.forEach(function (id) {
      covered[id] = 1;
    });
    var active = checkoutItems()
      .slice()
      .sort(function (a, b) {
        return effPrice(b) - effPrice(a);
      });
    var rows = active
      .map(function (id) {
        var it = byIdAny(id);
        return (
          '<div class="ci tone-' +
          it.tone +
          '"><span class="chip"></span><span class="nm">' +
          it.title +
          "</span>" +
          '<span class="pr">' +
          (covered[id]
            ? '<span class="cifree">★ credit</span>'
            : centsLabel(effPrice(id))) +
          "</span>" +
          (coBuyNow
            ? "" // Buy Now is a single fixed item — no per-row remove
            : '<button class="rm" onclick="UI.coRemove(\'' +
              id +
              '\')" title="remove from this checkout">✕</button>') +
          "</div>"
        );
      })
      .join("");
    var hasCred = sp.applied > 0; // only when credits actually cover track items (never credit packs)
    var info = hasCred
      ? '<div class="co-credits"><div class="co-cline">★ ' +
        sp.applied +
        " credit" +
        (sp.applied === 1 ? "" : "s") +
        " &rarr; " +
        sp.applied +
        " free" +
        (sp.payIds.length
          ? " &middot; " + sp.payIds.length + " left to pay after"
          : "") +
        "</div></div>"
      : "";
    document.getElementById("coSummary").innerHTML = rows + info;
    // two rails: PAY WITH WALLET (whatever chain the user is on) and PAY WITH CREDITS (spend points).
    var wbtn = document.getElementById("walletBtn"),
      cbtn = document.getElementById("creditBtn");
    if (wbtn) {
      wbtn.disabled = false;
      wbtn.innerHTML =
        "◎ PAY WITH WALLET &mdash; " + centsLabel(sp.remaining) + " USDC";
      wbtn.style.display = sp.remaining > 0 ? "" : "none"; // credits cover it all -> nothing on-chain
    }
    var trackCount = checkoutItems().filter(function (id) {
      return String(id).slice(0, 3) !== "cp:";
    }).length;
    if (cbtn) {
      cbtn.disabled = false;
      cbtn.innerHTML = "★ PAY WITH CREDITS (you have " + State.credits + ")";
      cbtn.style.display = trackCount > 0 ? "" : "none"; // packs-only cart can't be paid by credits
    }
    // out of credits to cover the cart? offer credit packs (card) right here, below the credits
    // button. buying one updates the balance + this view live (see grantCardCredits).
    var coPacks = document.getElementById("coPacks");
    if (coPacks) {
      var shortBy = trackCount - (State.credits || 0); // tracks not yet covered by credits
      var packs = window.CREDIT_PACKS || [];
      if (shortBy > 0 && packs.length) {
        var btns = packs
          .map(function (p, i) {
            return (
              '<button class="credpack card" onclick="UI.buyCreditsCard(' +
              i +
              ')"><b>' +
              p.credits +
              '</b> credits<span class="cpprice">💳 ' +
              centsLabel(p.usd) +
              "</span></button>"
            );
          })
          .join("");
        coPacks.innerHTML =
          '<div class="credpacks-h">💳 NEED CREDITS? BUY A PACK BY CARD</div>' +
          '<div class="credpacks">' +
          btns +
          "</div>";
        coPacks.style.display = "";
      } else {
        coPacks.innerHTML = "";
        coPacks.style.display = "none";
      }
    }
  },
  payWallet: function () {
    // ONE wallet button — pay on whatever layer the user is already on.
    if (UI._hasSolanaWallet()) return UI.paySolana();
    if (UI._hasEvmWallet()) return UI.payEth();
    UI.toast("no wallet detected — connect Phantom, Solflare, or MetaMask");
    blip(220, 0.12);
  },
  _hasSolanaWallet: function () {
    try {
      return !!(
        (window.phantom && window.phantom.solana) ||
        window.solflare ||
        window.solana
      );
    } catch (e) {
      return false;
    }
  },
  _hasEvmWallet: function () {
    try {
      return !!window.ethereum;
    } catch (e) {
      return false;
    }
  },
  redeemCredits: function () {
    var sp = creditSplit();
    if (sp.applied <= 0) {
      UI.toast("no credits yet — grab a pack from the ★ CREDITS menu");
      blip(220, 0.12);
      return;
    }
    var got = sp.coveredIds.slice();
    // claim them and land on the receipt (download/play) — the reward. anything not covered stays in the cart.
    UI._completeOrder(
      got,
      '<div class="rcpt-tx">★ ' +
        got.length +
        " redeemed with credit" +
        (got.length === 1 ? "" : "s") +
        "</div>",
      sp.applied,
    );
  },
  _rcptRow: function (id) {
    var it = byIdAny(id);
    if (String(id).slice(0, 3) === "cp:") {
      return (
        '<div class="rcpt-row"><span class="rcpt-nm">' +
        it.title +
        '</span><span class="cifree">★ added to balance</span></div>'
      );
    }
    return (
      '<div class="rcpt-row">' +
      '<span class="rcpt-nm">' +
      it.title +
      "</span>" +
      '<span class="rcpt-dl">' +
      dlButtonsHTML(it) +
      "</span>" +
      "</div>"
    );
  },
  _completeOrder: function (bought, noteHtml, creditsSpent, clearAllCart) {
    // grant/own these, clear cart, spend credits, receipt
    bought.forEach(function (id) {
      if (String(id).slice(0, 3) === "cp:") {
        var p = (window.CREDIT_PACKS || [])[parseInt(String(id).slice(3), 10)];
        if (p) State.credits += p.credits; // a credit pack -> grant the credits
      } else {
        if (State.owned.indexOf(id) < 0) State.owned.push(id);
        delete State.priceOverride[id];
        delete State.dealClaimed[id];
      }
      if (!clearAllCart) {
        var ci = State.cart.indexOf(id);
        if (ci >= 0) State.cart.splice(ci, 1);
      } // partial: leave the rest
    });
    if (clearAllCart) {
      State.cart = [];
    } // a full checkout clears the whole cart (removed items go too)
    coRemoved = {};
    coBuyNow = null;
    if (creditsSpent) {
      State.credits = Math.max(0, (State.credits || 0) - creditsSpent);
    }
    State.save();
    document.getElementById("orderNo").textContent =
      "MC" +
      (100000 + Math.floor((Date.parse(document.lastModified) || 1) % 900000)) +
      bought.length;
    document.getElementById("receiptItems").innerHTML =
      (noteHtml || "") + bought.map(UI._rcptRow).join("");
    var done = document.getElementById("receiptDoneBtn");
    if (done)
      done.innerHTML = State.cart.length
        ? "► BACK TO CART (" + State.cart.length + " left)"
        : "SWEET, KEEP SHOPPIN' ►";
    document.getElementById("checkoutModal").classList.remove("on");
    document.getElementById("receiptModal").classList.add("on");
    chaChing();
    sparkles(40);
    updateCartUI();
    renderGenres();
    renderGrid();
    UI.renderCredits();
  },
  receiptDone: function () {
    document.getElementById("receiptModal").classList.remove("on");
    if (State.cart.length) {
      UI.openCart();
    } // still items left -> take them to the cart, don't strand it
    else {
      UI.closeAll();
    }
  },
  payEth: function () {
    // pay the remaining total in USDC on Base (or whatever EVM_PAY says)
    var cfg = window.EVM_PAY;
    if (!window.EthPay) {
      UI.toast("eth payment unavailable");
      return;
    }
    if (!cfg) {
      UI.toast("eth pay not configured");
      return;
    }
    if (!checkoutItems().length) {
      UI.toast("nothing selected to buy");
      return;
    }
    var sp = creditSplit(),
      bought = sp.payIds.slice();
    if (!bought.length) {
      UI.toast("nothing selected to buy");
      return;
    }
    if (sp.remaining <= 0) {
      // credits cover everything -> no transaction
      UI._completeOrder(
        bought,
        '<div class="rcpt-tx">★ ' +
          sp.applied +
          " credits redeemed &mdash; nothing to pay</div>",
        sp.applied,
        !coBuyNow,
      );
      return;
    }
    var units = (
      BigInt(sp.remaining) *
      10n ** BigInt(cfg.decimals - 2)
    ).toString(); // cents -> USDC base units
    var btn = document.getElementById("walletBtn"),
      old = btn ? btn.innerHTML : "";
    function reset() {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = old;
      }
    }
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span> CONFIRM IN WALLET…';
    }
    window.EthPay.pay({
      recipient: cfg.recipient,
      token: cfg.token,
      decimals: cfg.decimals,
      amountUnits: units,
      chainIdHex: cfg.chainIdHex,
      addChain: cfg.addChain,
    })
      .then(function (hash) {
        UI._recordProof(bought, { method: "crypto", chain: "base", tx: hash });
        var note =
          '<div class="rcpt-tx">⟠ paid ' +
          centsLabel(sp.remaining) +
          " in USDC on " +
          (cfg.chainName || "Base") +
          (sp.applied ? " (+ " + sp.applied + " credits)" : "") +
          " ✦ " +
          (cfg.explorerTx
            ? '<a href="' +
              cfg.explorerTx +
              hash +
              '" target="_blank" rel="noopener">view tx ↗</a>'
            : "") +
          "</div>";
        UI._completeOrder(bought, note, sp.applied, !coBuyNow);
        reset();
      })
      .catch(function (e) {
        reset();
        var m = (e && e.message) || "",
          code = e && e.code;
        if (
          code === 4001 ||
          /reject|cancel|declin|user denied|user rejected/i.test(m)
        )
          UI.toast("payment cancelled");
        else if (
          /insufficient|exceeds balance|transfer amount exceeds/i.test(m)
        )
          UI.toast(
            "can't pay — wallet needs USDC on " +
              (cfg.chainName || "Base") +
              " + a little ETH for gas",
          );
        else UI.toast("payment failed" + (m ? ": " + m : ""));
        blip(220, 0.12);
      });
  },
  paySolana: function () {
    var cfg = window.SOLANA_PAY;
    if (!window.SolanaPay) {
      UI.toast("crypto checkout still loading — one sec");
      return;
    }
    if (!cfg) {
      UI.toast("solana pay not configured");
      return;
    }
    if (!checkoutItems().length) {
      UI.toast("nothing selected to buy");
      return;
    }
    var sp = creditSplit(),
      bought = sp.payIds.slice(); // only the not-removed items
    if (!bought.length) {
      UI.toast("nothing selected to buy");
      return;
    }
    if (sp.remaining <= 0) {
      // credits cover everything -> no transaction
      UI._completeOrder(
        bought,
        '<div class="rcpt-tx">★ ' +
          sp.applied +
          " credits redeemed &mdash; nothing to pay</div>",
        sp.applied,
        !coBuyNow,
      );
      return;
    }
    var units = (
      BigInt(sp.remaining) *
      10n ** BigInt(cfg.decimals - 2)
    ).toString();
    var btn = document.getElementById("walletBtn"),
      old = btn ? btn.innerHTML : "";
    function reset() {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = old;
      }
    }
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span> CONFIRM IN WALLET…';
    }
    window.SolanaPay.pay({
      recipient: cfg.recipient,
      usdcMint: cfg.usdcMint,
      decimals: cfg.decimals,
      amountUnits: units,
      rpc: cfg.rpc,
      chain: cfg.chain,
    })
      .then(function (sig) {
        UI._recordProof(bought, { method: "crypto", chain: "solana", tx: sig });
        var note =
          '<div class="rcpt-tx">✦ paid ' +
          centsLabel(sp.remaining) +
          " in USDC on Solana" +
          (sp.applied ? " (+ " + sp.applied + " credits)" : "") +
          " ✦ " +
          (cfg.explorerTx
            ? '<a href="' +
              cfg.explorerTx +
              sig +
              '" target="_blank" rel="noopener">view tx ↗</a>'
            : "") +
          "</div>";
        UI._completeOrder(bought, note, sp.applied, !coBuyNow);
        reset();
      })
      .catch(function (e) {
        reset();
        var m = (e && e.message) || "";
        if (/reject|cancel|declin|user/i.test(m)) UI.toast("payment cancelled");
        else if (/revert|simulat|insufficient|debit/i.test(m))
          UI.toast("can't pay — wallet needs USDC + a little SOL for fees");
        else UI.toast("payment failed" + (m ? ": " + m : ""));
        blip(220, 0.12);
      });
  },
};

/* grant credits from a completed card payment (deduped once per Stripe session) and make the
   storefront REACT — sound, sparkles, balance update, and a live checkout refresh if it's open
   (so the "(you have N)" count jumps and the user can immediately pay with the new credits). */
function grantCardCredits(n, sid) {
  n = parseInt(n, 10) || 0;
  if (n <= 0) return;
  var key = "card:" + (sid || "n" + n);
  if (State.redeemed.indexOf(key) >= 0) return; // already granted this session
  State.redeemed.push(key);
  State.credits += n;
  // remember the PAID Stripe session — it's the server-verifiable proof that unlocks
  // downloads of credit-bought tracks (the backend checks the session, not our localStorage).
  if (sid && State.creditSids.indexOf(sid) < 0) State.creditSids.push(sid);
  State.save();
  UI.renderCredits();
  renderGrid();
  updateCartUI();
  if (document.getElementById("checkoutModal").classList.contains("on")) UI.renderCheckout();
  chaChing();
  sparkles(40);
  UI.toast("+" + n + " credits! ★ card payment received");
}

/* if THIS page is the Stripe-payment popup (opened by buyCreditsCard), the success URL
   ?paid=N&sid=... lands here with a window.opener. Hand the result to the opener and close,
   so the storefront updates live without ever navigating the main tab away. Returns true if
   we handled it as a popup (caller should then skip the normal boot/render). */
function handlePayPopup() {
  var pm = /[?&]paid=(\d+)/.exec(location.search);
  if (!pm) return false;
  if (!window.opener || window.opener === window) return false;
  var sm = /[?&]sid=([^&]+)/.exec(location.search);
  try {
    window.opener.postMessage(
      { type: "mc-paid", paid: parseInt(pm[1], 10) || 0, sid: sm ? decodeURIComponent(sm[1]) : null },
      location.origin,
    );
  } catch (e) {}
  try { window.close(); } catch (e) {}
  return true;
}

/* card-payment REDIRECT fallback (popup blocked): the success URL ?paid=N&sid=... loads the
   main tab. Grant + react here, then strip the query so a refresh can't re-grant. */
function claimCardReturn() {
  var pm = /[?&]paid=(\d+)/.exec(location.search);
  if (!pm) return;
  var sm = /[?&]sid=([^&]+)/.exec(location.search);
  grantCardCredits(pm[1], sm ? decodeURIComponent(sm[1]) : null);
  try {
    history.replaceState(null, "", location.pathname);
  } catch (e) {}
}

/* ---------- visitor counter (fake but persistent) ---------- */
function bumpHits() {
  var k = "midiclipz.hits";
  var n = parseInt(localStorage.getItem(k) || "0", 10);
  if (!n) n = 134207 + Math.floor(Math.random() * 900); // join mid-stream
  n += 1;
  localStorage.setItem(k, n);
  document.getElementById("hits").textContent = ("00000000" + n).slice(-8);
}

/* keep the sticky header stack (topbar -> marquee -> now playing) from overlapping */
function stickyLayout() {
  var tb = document.getElementById("topbar"),
    mq = document.querySelector(".marquee");
  if (tb)
    document.documentElement.style.setProperty("--tbH", tb.offsetHeight + "px");
  if (mq)
    document.documentElement.style.setProperty("--mqH", mq.offsetHeight + "px");
}

/* ---------- boot ---------- */
window.addEventListener("DOMContentLoaded", function () {
  State.load();
  if (handlePayPopup()) return; // we're the Stripe popup: messaged the opener, closing — skip render
  // listen for the popup's completion message (same-origin only) and grant + react live
  window.addEventListener("message", function (e) {
    if (e.origin !== location.origin) return;
    var d = e.data;
    if (!d || d.type !== "mc-paid") return;
    grantCardCredits(d.paid, d.sid);
  });
  stickyLayout();
  window.addEventListener("resize", stickyLayout);
  window.addEventListener("orientationchange", stickyLayout);
  Player.init();
  UI.renderChip();
  UI.renderCrate();
  UI.renderCredits();
  renderGenres();
  renderGrid();
  updateCartUI();
  claimCardReturn();
  bumpHits();
  var tv = document.getElementById("tokenView");
  if (tv) tv.textContent = State.token;
  // power: pause continuous animations when the tab isn't visible
  document.addEventListener("visibilitychange", function () {
    document.body.classList.toggle("paused", document.hidden);
  });
});
