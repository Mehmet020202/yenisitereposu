/* =====================================================================
 * ALTUĞ KUYUMCULUK - TV Ekran Makine Kodu (ES5, Toshiba Smart TV uyumlu)
 * =====================================================================
 * Dayaniklilik kurallari (bellekteki savunma stratejisi):
 *  - Her giris fonksiyonu try/catch ile sarilir -> beyaz ekran yok.
 *  - Harici SDK yoklugunda (Firebase tanimsiz) son onbellek gosterilir.
 *  - localStorage erisimi safeGet/safeSet üzerinden.
 *  - Optional chaining / template literal / ok simi KULLANILMAZ.
 *  - Sayfa hic yenilenmez; yalnizca degisen alanlar guncellenir.
 * ===================================================================== */

(function () {
  "use strict";

  var state = {
    market: null,
    settings: null,
    products: null,
    adjustments: null,
    ads: null,
    branding: null,
    status: null
  };
  var adIndex = 0;
  var adTimer = null;
  var lastAdsSig = "";
  var lastProductCount = 0;

  function byId(id) { return document.getElementById(id); }
  function setText(id, text) {
    var el = byId(id);
    if (el && el.firstChild) { el.firstChild.nodeValue = text; }
    else if (el) { el.appendChild(document.createTextNode(text)); }
  }

  /* ---------- 1) SAAT (her zaman calisir, SDK'dan bagimsiz) ---------- */
  function startClock() {
    function tick() {
      try {
        var now = new Date();
        setText("tv-clock", PriceFormatter.formatClock(now));
        setText("tv-date", PriceFormatter.formatDate(now.getTime()));
      } catch (e) {}
    }
    tick();
    setInterval(tick, 1000);
  }

  /* ---------- 2) RENDER: sadece degisen alanlari gunceller ---------- */
  /* Tasarim katmani kancalari (TALIMAT bolum 7/9): veri katmani TEK'tir;
   * ThemeManager gorunen koku cevirir, Theme2 ayni state nesnesini
   * kendi DOM'ina cizer. Baglantilara/abonelıklere dokunulmaz. */
  function hasKeys(obj) {
    if (!obj || typeof obj !== "object") { return false; }
    var k;
    for (k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) { return true; }
    }
    return false;
  }
  function renderTheme2() {
    try { if (window.Theme2) { Theme2.render(state); } } catch (e) {}
  }
  function renderAll() {
    try { ThemeManager.sync(state.settings); } catch (e) {}
    var isT2 = !!(window.ThemeManager && ThemeManager.current() === "theme-2");
    if (isT2) {
      renderTheme2();
      return;
    }
    try { applyTheme(); renderThemeToggle(); } catch (e) {}
    try { renderProducts(); } catch (e) {}
    try { renderCurrencies(); } catch (e) {}
    try { renderWhatsApp(); } catch (e) {}
    try { renderContact(); } catch (e) {}
    try { renderUpdated(); } catch (e) {}
    try { renderLiveDot(); } catch (e) {}
  }

  /* Tema: settings.theme = "dark" | "light" | "navy" | "classic".
   * Oncelik sirasi: URL ?theme > BU EKRANDA secilen (localStorage) > settings.theme > dark.
   * TV'deki tema butonu yalnizca kendi cihazini degistirir (localStorage); Firebase'e
   * YAZMAZ. Admin'deki settings.theme varsayilan kaynak olmaya devam eder. ES5 guvenli. */
  var THEME_ORDER = ["dark", "light", "navy", "classic"];
  function currentTheme() {
    var allowed = { dark: 1, light: 1, navy: 1, classic: 1 };
    var theme = (state.settings && state.settings.theme) || "dark";
    try {
      if (AppDb && AppDb.safeGet) {
        var saved = AppDb.safeGet("altug_tv_theme");
        if (saved && allowed[saved]) { theme = saved; }
      }
    } catch (e) {}
    /* Onizleme/test: tv.html?theme=<ad> Firebase'e dokunmadan temayi zorlar. */
    var tm = (window.location.search || "").match(/[?&]theme=(dark|light|navy|classic)/);
    if (tm) { theme = tm[1]; }
    if (!allowed[theme]) { theme = "dark"; }
    return theme;
  }
  function applyTheme() {
    var b = document.body;
    if (!b) { return; }
    var theme = currentTheme();
    var parts = (b.className || "").split(/\s+/);
    var out = [], i;
    for (i = 0; i < parts.length; i++) {
      if (parts[i] && parts[i].indexOf("theme-") !== 0) { out.push(parts[i]); }
    }
    out.push("theme-" + theme);
    b.className = out.join(" ");
  }
  /* Sag-alt tema butonu: bir sonraki temaya doner ve secimi bu cihazda saklar. */
  function cycleTheme() {
    var cur = currentTheme();
    var idx = 0, i;
    for (i = 0; i < THEME_ORDER.length; i++) { if (THEME_ORDER[i] === cur) { idx = i; break; } }
    var next = THEME_ORDER[(idx + 1) % THEME_ORDER.length];
    try { if (AppDb && AppDb.safeSet) { AppDb.safeSet("altug_tv_theme", next); } } catch (e) {}
    applyTheme();
  }
  function renderThemeToggle() {
    var btn = byId("tv-theme-toggle");
    if (!btn) { return; }
    var show = true;
    if (state.settings && typeof state.settings.showThemeSwitcher !== "undefined") {
      show = state.settings.showThemeSwitcher !== false;
    }
    btn.style.display = show ? "flex" : "none";
  }
  /* WhatsApp butonu: settings.whatsapp* alanlarindan wa.me baglantisi uretir.
   * Varsayilan: acik + magaza numarasi. Firebase'e yazmaz, ES5 guvenli. */
  function renderWhatsApp() {
    var el = byId("tv-whatsapp");
    if (!el) { return; }
    var s = state.settings || {};
    var enabled = s.whatsappEnabled !== false;
    var num = String(s.whatsappNumber || "").replace(/[^0-9]/g, "");
    if (!num) { num = "905432405202"; }
    var msg = s.whatsappMessage || "Merhaba, güncel altın fiyatları hakkında bilgi almak istiyorum.";
    if (!enabled) { el.style.display = "none"; return; }
    try {
      el.setAttribute("href", "https://wa.me/" + num + "?text=" + encodeURIComponent(msg));
    } catch (e) {}
    el.style.display = "inline-block";
  }

  function renderContact() {
    var s = state.settings || {};
    var phone = String(s.storePhone || "").replace(/^\s+|\s+$/g, "") || "0543 240 52 02";
    var address = String(s.storeAddress || "").replace(/^\s+|\s+$/g, "") || "Atat\u00fcrk Mah. Adeviye Bulvar\u0131 No:50/D, Kahta";
    var mapUrl = String(s.storeMapUrl || "").replace(/^\s+|\s+$/g, "");
    var hideMap = (mapUrl === "-");
    if (!mapUrl || hideMap) { mapUrl = "https://share.google/ror3VTPKBTFGMSCyn"; }
    setText("tv-phone", phone);
    setText("tv-address", address);
    var mapEl = byId("tv-map-link");
    if (mapEl) {
      if (hideMap) { mapEl.style.display = "none"; }
      else {
        mapEl.href = mapUrl;
        mapEl.style.display = "inline-block";
      }
    }
  }

  function effectiveStale() {
    if (!state.market) { return true; }
    var staleLimit = (window.APP_CONFIG && window.APP_CONFIG.staleLimitMs) || 180000;
    var info = PriceFormatter.freshnessInfo(
      state.market.updatedAt, Date.now(), staleLimit
    );
    if (!info.fresh) { return true; }
    if ((state.market.source === "browser-fallback" || state.market.source === "harem-live") && state.market.receivedAt) {
      return !PriceFormatter.freshnessInfo(state.market.receivedAt, Date.now(), staleLimit).fresh;
    }
    return false;
  }

  function renderProducts() {
    if (!state.products || !state.market) { return; }
    var body = byId("tv-products-body");
    if (!body) { return; }

    var displayMode = (state.settings && state.settings.goldDisplayMode) || "both";
    var showBuy = displayMode !== "sell";
    var showSell = displayMode !== "buy";

    var head = byId("tv-products-head");
    if (head) {
      var hBuy = byId("tv-col-buy"), hSell = byId("tv-col-sell");
      if (hBuy) { hBuy.style.display = showBuy ? "" : "none"; }
      if (hSell) { hSell.style.display = showSell ? "" : "none"; }
    }

    /* Siralama: order alanina gore */
    var list = [];
    var id, p;
    for (id in state.products) {
      if (!state.products.hasOwnProperty(id)) { continue; }
      p = state.products[id];
      if (!p || p.archived === true || p.active === false) { continue; }
      if (p.tvVisible === false) { continue; }
      p._id = id;
      list.push(p);
    }
    list.sort(function (a, b) {
      var oa = typeof a.order === "number" ? a.order : 9999;
      var ob = typeof b.order === "number" ? b.order : 9999;
      return oa - ob;
    });

    /* Satir sayisina gore font kucultme (tasama yok) */
    body.className = "rows-" + (list.length <= 8 ? "8" :
      list.length <= 11 ? "11" : list.length <= 14 ? "14" : "18");

    var html = "";
    /* Ortak HAS referansinin yonu: tum altin satirlari ayni referanstan
     * hesaplandigina gore tek yon oku satirin sagindaki yon hucresinde
     * gosterilir (sunum amacli; hesap mantigi degismedi). */
    var dirField = (state.settings && state.settings.goldReference) === "has_sell"
      ? "hasSellDir" : "hasBuyDir";
    var refDir = state.market ? state.market[dirField] : null;
    var dirCell = refDir === "up"
      ? '<span class="tv-cell-dir"><span class="tv-dir-up">\u2197</span></span>'
      : refDir === "down"
      ? '<span class="tv-cell-dir"><span class="tv-dir-down">\u2198</span></span>'
      : '<span class="tv-cell-dir"></span>';
    var roundStep = PriceFormatter.resolveGoldRoundStep(state.settings);
    var i, calc, name, buyTxt, sellTxt;
    for (i = 0; i < list.length; i++) {
      p = list[i];
      calc = PriceEngine.calcProduct(p, state.market, state.settings);
      name = p.name || p._id;
      buyTxt = calc && calc.buy !== null ? PriceFormatter.formatGoldTL(calc.buy, "buy", roundStep) : "-";
      sellTxt = calc && calc.sell !== null ? PriceFormatter.formatGoldTL(calc.sell, "sell", roundStep) : "-";
      html += '<div class="tv-row">' +
        '<span class="tv-cell-icon">' + iconFor(name) + '</span>' +
        '<span class="tv-cell-name">' + escapeHtml(name) + '</span>' +
        '<span class="tv-cell-price tv-buy"' + (showBuy ? '' : ' style="display:none"') + '>' + buyTxt + '</span>' +
        '<span class="tv-cell-price tv-sell"' + (showSell ? '' : ' style="display:none"') + '>' + sellTxt + '</span>' +
        dirCell +
        '</div>';
    }
    body.innerHTML = html;
    if (displayMode !== "both") {
      /* Tek modda fiyat hucreleri genisler */
      var rows = body.getElementsByTagName("div");
      var j;
      for (j = 0; j < rows.length; j++) {
        rows[j].className = "tv-row tv-row-wide";
      }
    }
    lastProductCount = list.length;
    try { fitProducts(list.length); } catch (e) {}
  }

  /* fitProducts: ekran boyutu ne olursa olsun TUM urun satirlari kaydirma/kesilme
   * olmadan gorunsun. Panelin kullanilabilir yuksekligi satir sayisina bolunur;
   * satir yuksekligi ve yazi boyutu buna gore otomatik ayarlanir, kaydirma
   * kapatilir. Dar ekranlarda (tablet/mobil <=1180px; fiyatlar tek satira sigmadigi
   * icin CSS iki satirli karta gecer) JS inline olculeri temizler, sayfa kaydurmasi
   * devrede kalir (okunabilirlik icin). ES5 guvenli; layout/renkler korunur. */
  function fitProducts(n) {
    var body = byId("tv-products-body");
    if (!body) { return; }
    var narrow = (window.innerWidth && window.innerWidth <= 1180);
    var rows = body.children, i, r, ic, pi;
    if (narrow) {
      /* dar ekran: sabit yukseklikleri kaldir, CSS auto yapsin, kaydirma acik */
      for (i = 0; i < rows.length; i++) {
        r = rows[i];
        if (r && r.style) { r.style.height = ""; r.style.marginTop = ""; r.style.fontSize = ""; }
        if (r && r.querySelector) {
          ic = r.querySelector(".tv-cell-icon");
          if (ic) { ic.style.width = ""; ic.style.height = ""; ic.style.lineHeight = ""; ic.style.marginRight = ""; }
          pi = r.querySelector(".p-ico");
          if (pi) { pi.style.width = ""; pi.style.height = ""; }
        }
      }
      body.style.overflowY = "auto";
      return;
    }
    if (!n) { return; }
    var avail = body.clientHeight;
    if (!avail || avail < 40) {
      /* Urun alani cok kucuk: onceden yazilmis inline hidden kalarak satirlari
       * GIZLI kesmesin; kaydirilabilir birak (hic olmazsa erisilebilir). */
      body.style.overflowY = "auto";
      return;
    }
    var gap = n > 14 ? 3 : (n > 9 ? 5 : 8);
    var rowH = Math.floor((avail - (n - 1) * gap) / n);
    if (rowH > 84) { rowH = 84; }
    if (rowH < 14) { rowH = 14; }
    var allowScroll = false;
    if (n * rowH + (n - 1) * gap > avail) {
      /* min satirla bile sigmadi: araligi daralt; hala olmassa kaydirma birak (gizli kirpma) */
      gap = 2;
      rowH = Math.floor((avail - (n - 1) * gap) / n);
      if (rowH < 14) { rowH = 14; }
      if (n * rowH + (n - 1) * gap > avail) { allowScroll = true; }
    }
    var font = Math.round(rowH * 0.42);
    if (font < 10) { font = 10; }
    if (font > 30) { font = 30; }
    var icon = Math.round(rowH * 0.62);
    if (icon < 16) { icon = 16; }
    if (icon > 50) { icon = 50; }
    var icoSize = Math.round(icon * 0.5);
    for (i = 0; i < rows.length; i++) {
      r = rows[i];
      if (!r || !r.style) { continue; }
      r.style.height = rowH + "px";
      r.style.marginTop = (i === 0 ? 0 : gap) + "px";
      r.style.fontSize = font + "px";
      if (r.querySelector) {
        ic = r.querySelector(".tv-cell-icon");
        if (ic) {
          ic.style.width = icon + "px";
          ic.style.height = icon + "px";
          ic.style.lineHeight = icon + "px";
          ic.style.marginRight = Math.round(icon * 0.34) + "px";
          pi = r.querySelector(".p-ico");
          if (pi) { pi.style.width = icoSize + "px"; pi.style.height = icoSize + "px"; }
        }
      }
    }
    body.style.overflowY = allowScroll ? "auto" : "hidden";
  }

  function renderCurrencies() {
    if (!state.market) { return; }
    var s = state.settings || {};
    var showSection = s.currencySectionHidden !== true;
    var usdRes = PriceEngine.calcUsd(state.market, state.adjustments || {});
    var eurRes = PriceEngine.calcEur(state.market, state.adjustments || {});

    applyCur("tv-usd", showSection && s.showUsd !== false, usdRes, s.usdShowMode || "both");
    applyCur("tv-eur", showSection && s.showEur !== false, eurRes, s.eurShowMode || "both");
  }

  function applyCur(boxId, visible, res, mode) {
    var box = byId(boxId);
    if (!box) { return; }
    box.style.display = visible ? "" : "none";
    if (!visible) { return; }
    var els = box.getElementsByTagName("span");
    var i;
    for (i = 0; i < els.length; i++) {
      var k = els[i].getAttribute("data-cur");
      var isBuy = (k === "usd-buy" || k === "eur-buy");
      var isSell = (k === "usd-sell" || k === "eur-sell");
      if (!isBuy && !isSell) { continue; }
      els[i].style.display = (isBuy ? mode !== "sell" : mode !== "buy") ? "" : "none";
      /* Harem yon alani (or. usdBuyDir): artissa ▲, dusesse ▼ */
      var dir = state.market ? state.market[k.substring(0, 3) + (isBuy ? "BuyDir" : "SellDir")] : null;
      var arrow = dir === "up" ? " \u25B2" : dir === "down" ? " \u25BC" : "";
      var val = isBuy ? res.buy : res.sell;
      var txt = (val !== null ? PriceFormatter.formatCurrencyTL(val) : "-") + arrow;
      if (els[i].firstChild) { els[i].firstChild.nodeValue = txt; }
      else { els[i].appendChild(document.createTextNode(txt)); }
    }
  }

  function renderUpdated() {
    if (!state.market) { return; }
    var stale = effectiveStale();
    var marketTime = state.market.marketTime || state.market.updatedAt;
    setText("tv-updated", marketTime ?
      PriceFormatter.formatDateTime(marketTime) : "-");
    var bar = byId("tv-stale-bar");
    if (bar) { bar.style.display = stale ? "block" : "none"; }
    var note = byId("tv-note");
    if (note && state.settings) {
      setText("tv-note", state.settings.tvNote || "");
    }
  }

  function renderLiveDot() {
    var dot = byId("tv-live-dot"), txt = byId("tv-live-text");
    if (!dot || !txt) { return; }
    var stale = effectiveStale();
    var hasMarket = !!state.market;
    var live = hasMarket && !stale;
    dot.className = "dot " + (live ? "dot-green" : (hasMarket ? "dot-amber" : "dot-red"));
    var label = txt.firstChild ? txt.firstChild.nodeValue : "";
    var next = live ? "CANLI"
      : (hasMarket ? "BEKLEMEDE" : "BA\u011eLANTI YOK");
    if (label !== next) {
      if (txt.firstChild) { txt.firstChild.nodeValue = next; }
      else { txt.appendChild(document.createTextNode(next)); }
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  /* Urun ikonunu ada gore secer (SUNUM amacli; ASCII-guvenli eslesme,
   * Turkce karakter dusuk harfe cevrilse de parca eslesmesi kullanilir). */
  function icoSvg(inner) {
    return '<svg class="p-ico" viewBox="0 0 24 24" fill="none" stroke="#D4AF62"' +
      ' stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
  }
  function iconFor(name) {
    var n;
    try { n = String(name || "").toLowerCase(); } catch (e) { n = ""; }
    if (n.indexOf("bilezik") > -1 || n.indexOf("alyans") > -1 || n.indexOf("yzk") > -1 ||
        n.indexOf("yuz") > -1 || n.indexOf("kolye") > -1) {
      return icoSvg('<circle cx="12" cy="14" r="6"/><path d="M9 8l1-3h4l1 3"/>');
    }
    if (n.indexOf("gram") > -1 || n.indexOf("has") > -1 || n.indexOf("bar") > -1 ||
        n.indexOf("24") > -1) {
      return icoSvg('<rect x="3" y="9" width="18" height="7" rx="1"/><line x1="8" y1="9" x2="8" y2="16"/><line x1="13" y1="9" x2="13" y2="16"/><line x1="18" y1="9" x2="18" y2="16"/>');
    }
    if (n.indexOf("ons") > -1) {
      return icoSvg('<circle cx="12" cy="12" r="8"/><path d="M4 12h16"/><path d="M12 4c3 4.5 3 11.5 0 16M12 4c-3 4.5-3 11.5 0 16"/>');
    }
    /* varsayilan: madeni para (ceyrek / yarim / cumhuriyet / lira vb.) */
    return icoSvg('<circle cx="12" cy="12" r="8"/><path d="M12 8.5v7"/><path d="M9.8 10.5h3.4a1.6 1.6 0 0 1 0 3.2h-2.4a1.6 1.6 0 0 0 0 3.2h3.4"/>');
  }

  /* ---------- 3) REKLAM ROTASYONU ---------- */
  function startAdRotation() {
    if (adTimer) { clearInterval(adTimer); }
    function showNext() {
      try {
        var ads = [];
        var id, a;
        if (state.ads) {
          for (id in state.ads) {
            if (state.ads.hasOwnProperty(id)) {
              a = state.ads[id];
              if (a && a.active !== false) { a._id = id; ads.push(a); }
            }
          }
        }
        ads.sort(function (x, y) {
          return (typeof x.order === "number" ? x.order : 9999) -
            (typeof y.order === "number" ? y.order : 9999);
        });
        var img = byId("tv-ad-img");
        var def = byId("tv-ad-default");
        var txtEl = byId("tv-ad-text");
        if (ads.length === 0) {
          if (img) { img.style.display = "none"; }
          if (def) { def.style.display = ""; }
          if (txtEl) { txtEl.innerHTML = ""; }
          return;
        }
        var ad = ads[adIndex % ads.length];
        adIndex++;
        if (def) { def.style.display = "none"; }
        if (img) {
          if (ad.imageUrl) {
            img.onerror = function () { img.style.display = "none"; };
            img.src = ad.imageUrl;
            img.style.display = "";
          } else {
            img.style.display = "none";
          }
        }
        if (txtEl) {
          txtEl.innerHTML = (ad.title ? "<div class='ad-h'>" + escapeHtml(ad.title) + "</div>" : "") +
            (ad.description ? "<div class='ad-p'>" + escapeHtml(ad.description) + "</div>" : "");
        }
        /* Sonraki gosterim suresi */
        var secs = typeof ad.durationSec === "number" && ad.durationSec >= 3 ? ad.durationSec : 10;
        if (adTimer) { clearInterval(adTimer); }
        adTimer = setInterval(showNext, secs * 1000);
      } catch (e) {}
    }
    showNext();
  }

  /* ---------- 4) VERI ABONELIKLERI (RTDB SSE + REST yedegi) ----------
   * EventSource varsa Firebase degisiklikleri aninda gelir; eski TV veya ag
   * hatasinda AppDb.subscribe XHR poll yedegine iner. Firebase birincil kaynak;
   * Cloud Run ana fiyat saglayicisidir. Cloud akisi bayatlarsa FallbackManager
   * kontrollu bicimde tarayici yedegini acar, Cloud geri geldiginde ise derhal kapatir. */
  function subscribeAll() {
    var sseSettingsGot = false, sseProductsGot = false;
    var lastCurTs = 0, lastBrandTs = 0, lastAdsTs = 0;

    function applyMarket(v, fromSse, err) {
      if (err || !v) { return; }
      if (fallbackMgr) {
        fallbackMgr.onCloudMarket(v);
      } else {
        var cur = state.market && state.market.updatedAt ? state.market.updatedAt : 0;
        var inc = v.updatedAt ? v.updatedAt : 0;
        if (inc >= cur) {
          state.market = v;
          try { AppDb.cacheMarket(v); } catch (e) {}
        }
        renderAll();
      }
    }
    function applyAdjustments(v, err) {
      if (err) { return; }
      state.adjustments = v || {};
      if (hasKeys(state.adjustments)) {
        try { if (AppDb.safeSet) { AppDb.safeSet("altug_adj_cache", JSON.stringify(state.adjustments)); } } catch (e) {}
      }
      renderCurrencies(); renderTheme2();
    }
    function applyAds(v, err) {
      if (err) { return; }
      state.ads = v || {};
      var sig = "";
      try { sig = JSON.stringify(state.ads); } catch (e) { sig = String(Date.now()); }
      if (sig !== lastAdsSig) {
        lastAdsSig = sig;
        startAdRotation();
      }
    }
    function applyBranding(v, err) {
      if (err) { return; }
      state.branding = v || {};
      var logo = byId("tv-logo"), brand = byId("tv-brand-name");
      if (logo) {
        if (v && v.logoUrl) { logo.style.display = ""; logo.src = v.logoUrl; }
        else { logo.style.display = "none"; logo.removeAttribute("src"); }
      }
      if (brand && v && v.name) { setText("tv-brand-name", v.name); }
      renderTheme2();
    }
    var lastSyncAt = Date.now();
    function applySettings(v, fromSse, err) {
      if (err) { return; }
      if (!v && hasKeys(state.settings)) { return; }
      if (fromSse) { sseSettingsGot = true; }
      lastSyncAt = Date.now();
      state.settings = v || {};
      if (hasKeys(state.settings)) {
        try { if (AppDb.safeSet) { AppDb.safeSet("altug_settings_cache", JSON.stringify(state.settings)); } } catch (e) {}
      }
      if (state.settings.currencyUpdatedAt && state.settings.currencyUpdatedAt !== lastCurTs) {
        lastCurTs = state.settings.currencyUpdatedAt;
        if (fromSse) { AppDb.once("currencyAdjustments", applyAdjustments); }
      }
      if (state.settings.brandingUpdatedAt && state.settings.brandingUpdatedAt !== lastBrandTs) {
        lastBrandTs = state.settings.brandingUpdatedAt;
        if (fromSse) { AppDb.once("branding", applyBranding); }
      }
      if (state.settings.adsUpdatedAt && state.settings.adsUpdatedAt !== lastAdsTs) {
        lastAdsTs = state.settings.adsUpdatedAt;
        if (fromSse) { AppDb.once("advertisements", applyAds); }
      }
      if (fallbackMgr && fallbackMgr.setDataCenter) {
        var rawDc = state.settings.priceDataCenter;
        var nextDc = (!rawDc || rawDc === "harem") ? "altin_app" : rawDc;
        fallbackMgr.setDataCenter(nextDc, {
          pollIntervalSec: state.settings.canlidovizIntervalSec || 60
        });
      }
      renderAll();
    }
    function applyProducts(v, fromSse, err) {
      if (err) { return; }
      if (!v && hasKeys(state.products)) { return; }
      if (fromSse) { sseProductsGot = true; }
      lastSyncAt = Date.now();
      state.products = v || {};
      if (hasKeys(state.products)) {
        try { if (AppDb.safeSet) { AppDb.safeSet("altug_products_cache", JSON.stringify(state.products)); } } catch (e) {}
      }
      renderAll();
    }

    /* Hizli ilk yukleme: t=0'da yalnizca 4 kucuk kritik REST cagrisi (~3.2 KB).
     * SSE ve ikincil yoklamalar ayri zamanlarda acilarak 6-baglanti limitini tikamaz. */
    AppDb.once("products", function (v, err) { if (!err && !sseProductsGot && v) { applyProducts(v, false, err); } });
    AppDb.once("settings", function (v, err) { if (!err && !sseSettingsGot && v) { applySettings(v, false, err); } });
    AppDb.once("marketPrices", function (v, err) { if (!err && v) { applyMarket(v, false, err); } });
    AppDb.once("currencyAdjustments", function (v, err) { if (!err && v) { applyAdjustments(v, err); } });

    /* Kota tasarrufu: TV sadece 2 SSE acar (settings, products).
     * USD/EUR, reklam ve logo degisiklikleri settings SSE damgalariyla ANINDA gelir;
     * arka plan yoklama araliklari aylik RTDB trafigini %85-90 dusurur. */
    setTimeout(function () {
      try {
        AppDb.subscribe("settings", function (v, err) { applySettings(v, true, err); }, 10000);
        AppDb.subscribe("products", function (v, err) { applyProducts(v, true, err); }, 10000);
      } catch (e) {}
    }, 350);
    setTimeout(function () {
      try {
        AppDb.poll("advertisements", applyAds, 300000);
        AppDb.poll("branding", applyBranding, 300000);
      } catch (e) {}
    }, 1800);
    setInterval(function () {
      try {
        AppDb.once("marketPrices", function (v, err) { if (!err && v) { applyMarket(v, false, err); } });
        AppDb.once("currencyAdjustments", function (v, err) { if (!err && v) { applyAdjustments(v, err); } });
      } catch (e) {}
    }, 60000);

    /* Bos urun/ayar kurtarma zamanlayicisi: mobil baglanti takilirsa 2.5 sn'de bir dene */
    var rescueTimer = setInterval(function () {
      var needProd = !hasKeys(state.products);
      var needSet = !hasKeys(state.settings);
      if (!needProd && !needSet) {
        clearInterval(rescueTimer);
        rescueTimer = null;
        return;
      }
      if (needProd) {
        AppDb.once("products", function (v, err) { if (!err && hasKeys(v)) { applyProducts(v, false, err); } });
      }
      if (needSet) {
        AppDb.once("settings", function (v, err) { if (!err && hasKeys(v)) { applySettings(v, false, err); } });
      }
    }, 2500);
    function onAppResume() {
      try {
        if (fallbackMgr && fallbackMgr.resume) { fallbackMgr.resume(); }
        var now = Date.now();
        if (!hasKeys(state.products) || (now - lastSyncAt > 60000)) {
          lastSyncAt = now;
          AppDb.once("products", function (v, err) { if (!err && hasKeys(v)) { applyProducts(v, false, err); } });
          AppDb.once("settings", function (v, err) { if (!err && hasKeys(v)) { applySettings(v, false, err); } });
        }
      } catch (e) {}
    }
    try {
      if (typeof document !== "undefined" && document.addEventListener) {
        document.addEventListener("visibilitychange", function () {
          if (!document.hidden) { onAppResume(); }
        });
      }
      if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("pageshow", function () { onAppResume(); });
      }
    } catch (e) {}

    /* Canlilik gostergesi 15 sn'de bir tazeligi yeniden kontrol etsin */
    setInterval(function () { try { renderLiveDot(); renderUpdated(); renderTheme2(); } catch (e) {} }, 15000);
  }

  /* ---------- 5) ONBELLEKLE ACILIS (SDK/internet yoksa bile içerik) ---------- */
  function renderFromCache() {
    try {
      var any = false;
      var rawProd = AppDb.safeGet ? AppDb.safeGet("altug_products_cache") : null;
      if (rawProd && !hasKeys(state.products)) {
        var parsedProd = JSON.parse(rawProd);
        if (hasKeys(parsedProd)) {
          state.products = parsedProd;
          any = true;
        }
      }
      var rawSet = AppDb.safeGet ? AppDb.safeGet("altug_settings_cache") : null;
      if (rawSet && !hasKeys(state.settings)) {
        var parsedSet = JSON.parse(rawSet);
        if (hasKeys(parsedSet)) {
          state.settings = parsedSet;
          any = true;
        }
      }
      var rawAdj = AppDb.safeGet ? AppDb.safeGet("altug_adj_cache") : null;
      if (rawAdj && !hasKeys(state.adjustments)) {
        var parsedAdj = JSON.parse(rawAdj);
        if (hasKeys(parsedAdj)) {
          state.adjustments = parsedAdj;
          any = true;
        }
      }
      var cached = AppDb.readMarketCache();
      if (cached && !state.market) {
        state.market = cached;
        any = true;
      }
      if (any) {
        renderAll();
        if (state.market) {
          var bar = byId("tv-stale-bar");
          if (bar) { bar.style.display = "block"; }
        }
      }
    } catch (e) {}
  }

  /* ---------- 6) KONTROLLÜ YEDEK YÖNETİCİSİ (FallbackManager) ----------
   * Cloud Run ana fiyat kaynağıdır. Tarayıcı yedeği her açılışta BAŞLAMAZ.
   * Yalnızca bulut fiyat akışı staleLimitMs (3 dk) boyunca güncellenmediğinde
   * açılır; Cloud Run tekrar sağlıklı olduğunda yedek soket derhal kapatılır. */
  var fallbackMgr = null;
  function initFallbackManager() {
    if (typeof FallbackManager === "undefined") { return; }
    var cfg = window.APP_CONFIG || {};
    var rawInitDc = state.settings && state.settings.priceDataCenter;
    var initDc = (!rawInitDc || rawInitDc === "harem") ? "altin_app" : rawInitDc;
    var initInterval = (state.settings && state.settings.canlidovizIntervalSec) || 60;
    fallbackMgr = FallbackManager.create({
      role: "tv",
      dataCenter: initDc,
      canlidovizIntervalSec: initInterval,
      allowFallback: cfg.allowBrowserFallback !== false,
      staleLimitMs: cfg.staleLimitMs || 180000,
      checkIntervalMs: cfg.fallbackCheckIntervalMs || 10000,
      onPrice: function (market, source) {
        state.market = market;
        try { AppDb.cacheMarket(market); } catch (e) {}
        renderAll();
      },
      onStatus: function (statusInfo) {
        if (!state.status) { state.status = {}; }
        if (statusInfo.source === "browser-fallback") {
          state.status.harem = statusInfo.socket === "connected" ? "connected" : "reconnecting";
        }
        renderLiveDot();
        renderTheme2();
      }
    });
  }
  /* ---------- MAIN ---------- */
  function main() {
    var qs = window.location.search || "";
    var isThumbMode = /[?&]uiThumb=1/.test(qs);
    var isPreviewMode = /[?&]uiPreview=1/.test(qs);

    startClock();
    /* Tasarim katmani: Firebase ayarlari gelmeden son bilinen/yayinlanan
     * tasarim (veya ?uiTheme onizlemesi) hemen uygulansin. */
    try { if (window.ThemeManager) { ThemeManager.init(); } } catch (e) {}

    /* Kucuk kart onizlemesi ve admin onizlemesi: SSE/WebSocket ACMA!
     * Aksi halde admin panelindeki gizli iframe'ler tarayicinin 6-baglanti
     * limitini tuketip Urun Yonetimini dakikalarca bekletir. */
    if (isThumbMode || isPreviewMode) {
      try { applyTheme(); renderThemeToggle(); renderWhatsApp(); } catch (e) {}
      renderFromCache();
      var loadMissing = function (path, applyFn) {
        AppDb.once(path, function (v, err) {
          if (!err && v) { applyFn(v); renderAll(); }
        });
      };
      if (isPreviewMode || !hasKeys(state.products)) {
        loadMissing("products", function (v) { state.products = v; });
      }
      if (isPreviewMode || !hasKeys(state.settings)) {
        loadMissing("settings", function (v) { state.settings = v; });
      }
      if (isPreviewMode || !state.market) {
        loadMissing("marketPrices", function (v) { state.market = v; });
      }
      if (isPreviewMode) {
        loadMissing("currencyAdjustments", function (v) { state.adjustments = v; });
        loadMissing("branding", function (v) {
          state.branding = v;
          var logo = byId("tv-logo"), brand = byId("tv-brand-name");
          if (logo && v.logoUrl) { logo.style.display = ""; logo.src = v.logoUrl; }
          if (brand && v.name) { setText("tv-brand-name", v.name); }
        });
      }
      return;
    }

    /* Onbellekten hemen ciz -> state.settings hazir olsun ki FallbackManager
     * dogru veri merkeziyle tek seferde acilsin. */
    renderFromCache();
    /* Bos onbellekle ilk acilista da Tema 2 butonlari (menu, IBAN, arama, paylas) hemen baglansin. */
    try {
      if (window.ThemeManager && ThemeManager.current() === "theme-2") { renderTheme2(); }
    } catch (e) {}
    initFallbackManager();
    /* Sag-alt tema butonu: her tiklamada siradaki tema (yalniz bu cihazda). */
    try {
      var tb = byId("tv-theme-toggle");
      if (tb && tb.addEventListener) {
        tb.addEventListener("click", function () { try { cycleTheme(); } catch (e) {} });
      }
    } catch (e) {}
    /* Ayarlar gelmeden de kayitli tema/buton/WhatsApp hemen gorunsun. */
    try { applyTheme(); renderThemeToggle(); renderWhatsApp(); } catch (e) {}
    /* Ekran boyutu degisince satirlari yeniden sigdir (TV sabit, masaustu/mobil degisir). */
    try {
      if (window.addEventListener) {
        window.addEventListener("resize", function () { try { fitProducts(lastProductCount); } catch (e) {} });
      }
    } catch (e) {}
    /* AppDb.subscribe SSE kullanir, eski tarayiciya REST poll yedegi sunar;
     * Firebase SDK yuklenmemis olsa bile ekran dolar. */
    try { subscribeAll(); } catch (e) {}
    /* Fallback manager: Cloud Run fiyatı taze ise Harem bağlantısı AÇILMAZ.
     * Yalnızca bulut fiyatı bayatlarsa kontrollü olarak başlar. */
    try {
      if (fallbackMgr) {
        fallbackMgr.startCheckLoop();
        setTimeout(function () {
          try {
            if (fallbackMgr && !fallbackMgr.isCloudFresh()) {
              fallbackMgr.maybeStartFallback(Date.now());
            }
          } catch (e) {}
        }, 250);
      }
    } catch (e) {}
    /* Sekme/sayfa kapanırken bağlantıları temizle */
    try {
      if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("beforeunload", function () {
          if (fallbackMgr) { fallbackMgr.destroy(); }
        });
        window.addEventListener("pagehide", function () {
          if (fallbackMgr && fallbackMgr.pause) { fallbackMgr.pause(); }
        });
      }
    } catch (e) {}
  }

  try {
    if (document.readyState !== "loading") {
      try { main(); } catch (e) {}
    } else if (document.addEventListener) {
      document.addEventListener("DOMContentLoaded", function () { try { main(); } catch (e) {} });
    } else {
      window.onload = function () { try { main(); } catch (e) {} };
    }
  } catch (e) {}
})();
