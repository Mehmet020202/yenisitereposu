/* =====================================================================
 * ALTUĞ KUYUMCULUK - Yonetim Paneli Makine Kodu (ES5)
 * =====================================================================
 * Her degisiklik Firebase'e yazilir; TV sayfasi abonelikler sayesinde
 * sayfa yenilenmeden aninda guncellenir.
 * ===================================================================== */

(function () {
  "use strict";

  var state = {
    me: null,
    market: {},
    settings: {},
    products: {},
    adjustments: {},
    ads: {},
    status: {},
    branding: {},
    rootAdminUid: null,
    rootAdminErr: null,
    dcSaveErr: null,
    logs: {}
  };

  var INITIAL_PRODUCTS = [
    ["HAS ALTIN", 1.00, 1.02],
    ["Gram Altın", 1.00, 1.05],
    ["22 Ayar", 0.90, 0.94],
    ["18 Ayar", 0.74, 0.78],
    ["14 Ayar", 0.56, 0.62],
    ["Çeyrek Altın", 1.60, 1.65],
    ["Yarım Altın", 3.20, 3.30],
    ["Tam Altın", 6.36, 6.50],
    ["Ata Altın", 6.60, 6.90],
    ["Gremse Altın", 16.00, 16.50],
    ["22 Ayar Bilezik", 0.88, 0.92]
  ];

  function byId(id) { return document.getElementById(id); }
  function escapeHtml(s) {
    return String(s === null || typeof s === "undefined" ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function toast(msg) {
    var t = byId("toast");
    if (!t) { return; }
    t.innerHTML = escapeHtml(msg);
    t.style.display = "block";
    if (toast.timer) { clearTimeout(toast.timer); }
    toast.timer = setTimeout(function () { t.style.display = "none"; }, 3000);
  }

  /* Islem gecmisine kayit + PostHog olay eslemesi (oturum tekrari ile ayni
   * oturuma baglanir). PostHog olay adinda nokta kullanilmaz: urun.ekle ->
   * admin_urun_ekle. Izin verilmemisse AppAnalytics.capture sessizce doner. */
  function logOp(action, detail) {
    try {
      AppDb.push("operationLogs", {
        by: state.me ? state.me.uid : "?",
        action: action,
        detail: detail || "",
        at: Date.now()
      });
    } catch (e) {}
    try {
      if (window.AppAnalytics) {
        window.AppAnalytics.capture("admin_" + String(action).replace(/\./g, "_"), {
          action: String(action),
          detail: String(detail || "").substring(0, 120)
        });
      }
    } catch (e) {}
  }

  /* ---------- YAZMA YARDIMCILARI ----------
   * Butun yazmalar buradan gecer ve sonucu BEKLENIR. Onceden update/set/push
   * cagrilari geri cagrisiz yapiliyor, hata yutuluyor ve basarisiz islemde
   * bile "kaydedildi" deniyordu; bu yuzden yetkisi olmayan oturumda panel
   * basari gosteriyor, TV'de hicbir sey degismiyordu. */
  function writeErrorMessage(err) {
    var msg = (err && err.message) ? err.message : String(err);
    if (/HTTP 40[13]/.test(msg) || /giris gerekli/i.test(msg)) {
      msg += " - oturum yetkisi hatası, çıkış yapıp tekrar giriş yapın.";
    } else if (/HTTP 0|Network|Failed to fetch/i.test(msg)) {
      msg += " - Firebase'e ulaşılamadı (internet bağlantısı).";
    }
    return msg;
  }

  function writeDone(label, err, onOk, onError) {
    if (err) {
      toast(label + " KAYDEDILEMEDI: " + writeErrorMessage(err));
      try { updatePermBanner(); } catch (e) {}
      if (onError) { try { onError(err); } catch (e) {} }
      return;
    }
    if (onOk) { try { onOk(); } catch (e) {} }
  }

  function dbWrite(how, path, data, label, onOk, onError) {
    var done = function (err, res) {
      writeDone(label, err, function () { if (onOk) { onOk(res); } }, onError);
    };
    try {
      if (how === "set") { AppDb.set(path, data, done); }
      else if (how === "remove") { AppDb.remove(path, done); }
      else if (how === "push") { AppDb.push(path, data, done); }
      else { AppDb.update(path, data, done); }
    } catch (e) { writeDone(label, e, null, onError); }
  }

  /* Siralı/çoklu yazma: ilk hata aninda durur ve hata mesajini gosterir. */
  function dbWriteMany(label, writes, onOk, onError) {
    var i = 0;
    function next() {
      if (i >= writes.length) {
        if (onOk) { try { onOk(); } catch (e) {} }
        return;
      }
      var w = writes[i++];
      dbWrite(w[0], w[1], w[2], label, next, onError);
    }
    next();
  }

  /* Secenek A: rootAdminUid kontrolu kaldirildi; giris yapmis tum yonetici
   * hesaplari yazabilir. Eski uyari bandi varsa temizle. */
  function updatePermBanner() {
    var el = byId("perm-banner");
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
      document.body.style.paddingBottom = "";
    }
  }

  /* ---------- GIRIS KONTROLU ---------- */
  function requireAuth(onReady) {
    try {
      AppDb.init();
    } catch (e) {
      byId("admin-content").innerHTML =
        "<div class='section'><h2>Kurulum gerekli</h2><p>" + escapeHtml(e.message) +
        "</p><p class='muted'>config.js icindeki databaseURL alanini doldurun.</p></div>";
      return;
    }
    /* v8 compat'ta kök ref üzerinde getAuth()/on("auth") YOKTUR;
     * AppDb.currentUser + auth.onAuthStateChanged kullanilir.
     * (Eski 2.x yedeginde db.getAuth() zaten calisir — iki SDK'da dogru.) */
    var readyCalled = false;
    function onAuth(authData) {
      if (!authData) {
        window.location.href = "login.html";
        return;
      }
      state.me = authData;
      /* PostHog: oturum kaydini yonetici UID'si ile esle (e-posta GONDERILMEZ). */
      try {
        if (window.AppAnalytics) { window.AppAnalytics.identify(authData.uid, { panel: "admin" }); }
      } catch (e) {}
      var u = byId("topbar-user");
      var emailTxt = (authData.password && authData.password.email) ? authData.password.email : (authData.email || "yönetici");
      if (u) { u.innerHTML = escapeHtml(emailTxt); }
      try { renderAccountInfo(); } catch (e) {}
      if (!readyCalled) {
        readyCalled = true;
        onReady();
      }
    }
    var current = null;
    try { current = AppDb.currentUser(); } catch (e) {}
    if (current) { onAuth(current); return; }
    /* Synchron hazir degilse (compat oturum acilisi): dinleyici ilk olayda cagrir. */
    AppDb.onAuthChange(function (a) { onAuth(a); });
  }

  var productsLoaded = false;
  var adsLoaded = false;
  var brandingLoaded = false;
  var logsLoaded = false;
  var logsPollStarted = false;

  function hasKeys(obj) {
    if (!obj || typeof obj !== "object") { return false; }
    var k;
    for (k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) { return true; }
    }
    return false;
  }

  function cacheAdminProducts() {
    if (hasKeys(state.products)) {
      try { if (AppDb.safeSet) { AppDb.safeSet("altug_products_cache", JSON.stringify(state.products)); } } catch (e) {}
    }
  }
  function cacheAdminSettings() {
    if (hasKeys(state.settings)) {
      try { if (AppDb.safeSet) { AppDb.safeSet("altug_settings_cache", JSON.stringify(state.settings)); } } catch (e) {}
    }
  }
  function cacheAdminAdj() {
    if (hasKeys(state.adjustments)) {
      try { if (AppDb.safeSet) { AppDb.safeSet("altug_adj_cache", JSON.stringify(state.adjustments)); } } catch (e) {}
    }
  }

  /* Aninda acilis: Firebase cevabi gelmeden once son bilinen urun/ayar/fiyatlari ciz */
  function renderAdminFromCache() {
    try {
      var rawProd = AppDb.safeGet ? AppDb.safeGet("altug_products_cache") : null;
      if (rawProd && !hasKeys(state.products)) {
        var pp = JSON.parse(rawProd);
        if (hasKeys(pp)) { state.products = pp; productsLoaded = true; }
      }
      var rawSet = AppDb.safeGet ? AppDb.safeGet("altug_settings_cache") : null;
      if (rawSet && !hasKeys(state.settings)) {
        var ps = JSON.parse(rawSet);
        if (hasKeys(ps)) { state.settings = ps; }
      }
      var rawAdj = AppDb.safeGet ? AppDb.safeGet("altug_adj_cache") : null;
      if (rawAdj && !hasKeys(state.adjustments)) {
        var pa = JSON.parse(rawAdj);
        if (hasKeys(pa)) { state.adjustments = pa; }
      }
      var cachedM = AppDb.readMarketCache ? AppDb.readMarketCache() : null;
      if (cachedM && !hasKeys(state.market)) { state.market = cachedM; }
      syncSettingsUi();
      syncAdjustUi();
      syncDataCenterUi();
      renderProducts();
      renderMarket();
      renderOverview();
      renderHasPreview();
      renderCurPreviews();
    } catch (e) {}
  }

  function loadAdsOnce() {
    AppDb.once("advertisements", function (v, err) {
      if (err) { return; }
      adsLoaded = true;
      state.ads = v || {};
      renderAds(); renderOverview();
    });
  }
  function loadBrandingOnce() {
    AppDb.once("branding", function (v, err) {
      if (err) { return; }
      brandingLoaded = true;
      state.branding = v || {};
      syncBrandingUi();
    });
  }
  function ensureLogsLoaded() {
    if (logsPollStarted) { return; }
    logsPollStarted = true;
    AppDb.poll("operationLogs", function (v, err) {
      if (err) { return; }
      logsLoaded = true;
      state.logs = v || {};
      renderLogs();
    }, 30000);
  }

  /* ---------- ABONELIKLER ---------- */
  function subscribeAll() {
    /* KRITIK 3'LU: urunler, ayarlar ve doviz duzeltmeleri ilk anda yuklenir. */
    AppDb.poll("products", function (v, err) {
      if (err) { return; }
      if (!v && hasKeys(state.products)) { return; }
      productsLoaded = true;
      state.products = v || {};
      cacheAdminProducts();
      renderProducts(); renderOverview(); renderHasPreview();
    }, 15000);
    AppDb.subscribe("settings", function (v, err) {
      if (err) { return; }
      if (!v && hasKeys(state.settings)) { return; }
      state.settings = v || {};
      cacheAdminSettings();
      syncSettingsUi();
      syncAdjustUi();
      syncDataCenterUi();
      renderHasPreview();
      renderMarket();
      renderOverview();
      /* ONEMLI: gizli tema iframe'lerini sayfa acilisinda ASLA olusturma!
       * Yalnizca 11. sekme acildiysa kart rozetlerini guncelle. */
      try { if (themesBuilt) { updateThemeCardsState(); } } catch (e) {}
      if (fallbackAdminMgr && !dcUserDirty) {
        fallbackAdminMgr.setDataCenter(resolveUiDataCenter(state.settings.priceDataCenter), {
          pollIntervalSec: state.settings.canlidovizIntervalSec || 60
        });
      }
    });
    AppDb.poll("currencyAdjustments", function (v, err) {
      if (err) { return; }
      state.adjustments = v || {};
      cacheAdminAdj();
      syncAdjustUi(); renderCurPreviews(); renderMarket();
    }, 15000);
    AppDb.poll("marketPrices", function (v, err) {
      if (err || !v) { return; }
      if (fallbackAdminMgr) {
        fallbackAdminMgr.onCloudMarket(v);
      } else {
        var cur = state.market && state.market.updatedAt ? state.market.updatedAt : 0;
        var inc = v.updatedAt ? v.updatedAt : 0;
        if (inc >= cur) { state.market = v; }
        renderMarket(); renderOverview(); renderHasPreview(); renderCurPreviews();
      }
    }, 30000);
    try { updatePermBanner(); renderAccountInfo(); } catch (e) {}

    /* IKINCIL YOLLAR: reklam ve marka urunlerle yarismasin diye 1.5 sn gecikmeli baslatilir.
     * operationLogs ise yalnizca 12. Islem Gecmisi sekmesine tiklandiginda yuklenir. */
    setTimeout(function () {
      AppDb.poll("advertisements", function (v, err) {
        if (err) { return; }
        adsLoaded = true;
        state.ads = v || {};
        renderAds(); renderOverview();
      }, 60000);
      AppDb.poll("branding", function (v, err) {
        if (err) { return; }
        brandingLoaded = true;
        state.branding = v || {};
        syncBrandingUi();
      }, 60000);
    }, 1500);
  }

  /* ---------- KONTROLLÜ YEDEK YÖNETİCİSİ (FallbackManager) ----------
   * Cloud Run ana fiyat kaynağıdır. Admin tarayıcı yedeği her açılışta BAŞLAMAZ.
   * Yalnızca bulut fiyat akışı staleLimitMs (3 dk) boyunca güncellenmediğinde
   * açılır; Cloud Run tekrar sağlıklı olduğunda yedek soket derhal kapatılır. */
  var fallbackAdminMgr = null;
  var lastFbSyncAt = 0;

  function syncFallbackToFirebase(payload) {
    try {
      if (!state.me || !state.me.uid) { return; }
      /* Cloud Run sağlıklı/taze ise Firebase'e ASLA yazma! */
      if (fallbackAdminMgr && fallbackAdminMgr.isCloudFresh()) { return; }
      /* Bayat/eski fiyatlari Firebase'e geri yankilama */
      if (!payload || !payload.updatedAt || (Date.now() - Number(payload.updatedAt) > 60000)) { return; }
      /* Kota tasarrufu: en fazla 15 sn'de bir Firebase'e yaz (veri merkezi degisince hemen yazar) */
      if (Date.now() - lastFbSyncAt < 15000) { return; }
      lastFbSyncAt = Date.now();

      var fbPayload = {
        updatedAt: payload.updatedAt || Date.now(),
        marketTime: payload.marketTime || Date.now(),
        source: "browser-fallback",
        provider: payload.provider || (fallbackAdminMgr ? fallbackAdminMgr.getDataCenter() : "harem")
      };
      var priceFields = ["hasBuy", "hasSell", "usdBuy", "usdSell", "eurBuy", "eurSell", "onsBuy", "onsSell"];
      var i, field;
      for (i = 0; i < priceFields.length; i++) {
        field = priceFields[i];
        if (typeof payload[field] === "number" && isFinite(payload[field]) && payload[field] > 0) {
          fbPayload[field] = payload[field];
        }
      }
      if (payload.hasBuyDir) { fbPayload.hasBuyDir = payload.hasBuyDir; }
      if (payload.hasSellDir) { fbPayload.hasSellDir = payload.hasSellDir; }
      if (payload.usdBuyDir) { fbPayload.usdBuyDir = payload.usdBuyDir; }
      if (payload.usdSellDir) { fbPayload.usdSellDir = payload.usdSellDir; }
      if (payload.eurBuyDir) { fbPayload.eurBuyDir = payload.eurBuyDir; }
      if (payload.eurSellDir) { fbPayload.eurSellDir = payload.eurSellDir; }
      if (payload.onsBuyDir) { fbPayload.onsBuyDir = payload.onsBuyDir; }
      if (payload.onsSellDir) { fbPayload.onsSellDir = payload.onsSellDir; }

      AppDb.update("marketPrices", fbPayload, function (err) {
        if (!err) {
          var dcInfo = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
            ? FallbackManager.getDataCenterInfo(fbPayload.provider)
            : { shortLabel: fbPayload.provider || "Harem" };
          AppDb.update("connectionStatus", {
            harem: "connected",
            provider: fbPayload.provider,
            note: "tarayıcı akışı: " + dcInfo.shortLabel,
            at: Date.now()
          });
        }
      });
    } catch (e) {}
  }

  function initAdminFallbackManager() {
    if (typeof FallbackManager === "undefined") { return; }
    var cfg = window.APP_CONFIG || {};
    fallbackAdminMgr = FallbackManager.create({
      role: "admin",
      dataCenter: "altin_app",
      allowFallback: cfg.allowBrowserFallback !== false,
      staleLimitMs: cfg.staleLimitMs || 180000,
      checkIntervalMs: cfg.fallbackCheckIntervalMs || 10000,
      onPrice: function (market, source) {
        state.market = market;
        renderMarket(); renderOverview(); renderHasPreview(); renderCurPreviews(); renderDataCenterStatus();
        /* SADECE Cloud Run bayat veya farklı veri merkezindeyse kontrollü Firebase senkronizasyonu */
        if (source === "browser-fallback") {
          syncFallbackToFirebase(market);
        }
      },
      onStatus: function (statusInfo) {
        renderOverview();
        renderConn();
        renderDataCenterStatus();
      }
    });
  }

  /* ---------- RENDER: GENEL BAKIS ---------- */
  function renderOverview() {
    var box = byId("ov-cards");
    if (!box) { return; }
    var fresh = PriceFormatter.freshnessInfo(state.market.updatedAt, Date.now(),
      (window.APP_CONFIG && window.APP_CONFIG.staleLimitMs) || 180000);
    var activeCount = 0, k;
    for (k in state.products) {
      if (state.products.hasOwnProperty(k)) {
        if (state.products[k] && state.products[k].archived !== true && state.products[k].active !== false) { activeCount++; }
      }
    }
    var adCount = 0, a;
    for (a in state.ads) {
      if (state.ads.hasOwnProperty(a) && state.ads[a] && state.ads[a].active !== false) { adCount++; }
    }
    var activeDcId = resolveUiDataCenter(state.settings && state.settings.priceDataCenter);
    var activeDcInfo = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
      ? FallbackManager.getDataCenterInfo(activeDcId)
      : { shortLabel: activeDcId };
    var sockState = fallbackAdminMgr ? fallbackAdminMgr.getSocketState() : "disconnected";
    var connText = fresh.fresh ? "Bağlı (Canlı)"
      : (sockState === "connecting" ? "Bağlanıyor..." : "Beklemede");
    var onsRes = (window.PriceEngine && state.market && (state.market.hasBuy || state.market.onsBuy))
      ? PriceEngine.calcOns(state.market, state.adjustments || {})
      : { buy: null, sell: null };
    var fmtOns = function (v) { return (v !== null && isFinite(v)) ? PriceFormatter.formatUSD(v) : "-"; };
    var cards = [
      ["Aktif Veri Merkezi", activeDcInfo.shortLabel, ""],
      ["Veri Bağlantısı", connText, fresh.fresh ? "ok" : "bad"],
      ["Son Fiyat Güncellemesi", fresh.label, fresh.fresh ? "ok" : "bad"],
      ["HAS Alış / Satış", fmt(state.market.hasBuy) + " / " + fmt(state.market.hasSell), ""],
      ["USD Alış / Satış", fmt(state.market.usdBuy) + " / " + fmt(state.market.usdSell), ""],
      ["EUR Alış / Satış", fmt(state.market.eurBuy) + " / " + fmt(state.market.eurSell), ""],
      ["ONS ($) Alış / Satış", fmtOns(onsRes.buy) + " / " + fmtOns(onsRes.sell), ""],
      ["Aktif Ürün Sayısı", String(activeCount), ""],
      ["Aktif Reklam Sayısı", String(adCount), ""],
      ["Ekran Fiyat Durumu", fresh.fresh ? "ANLIK GÜNCEL" : "GÜNCEL DEĞİL", fresh.fresh ? "ok" : "warn"]
    ];
    var html = "", i;
    for (i = 0; i < cards.length; i++) {
      html += "<div class='card'><div class='card-t'>" + escapeHtml(cards[i][0]) +
        "</div><div class='card-v " + cards[i][2] + "'>" + escapeHtml(cards[i][1]) + "</div></div>";
    }
    box.innerHTML = html;
  }
  function fmt(v) { return v ? PriceFormatter.formatCurrencyTL(v) : "-"; }

  /* ---------- CANLI PIYASA ---------- */
  function renderMarket() {
    setTxt("mk-has-buy", fmt(state.market.hasBuy));
    setTxt("mk-has-sell", fmt(state.market.hasSell));
    setTxt("mk-usd-buy", fmt(state.market.usdBuy));
    setTxt("mk-usd-sell", fmt(state.market.usdSell));
    setTxt("mk-eur-buy", fmt(state.market.eurBuy));
    setTxt("mk-eur-sell", fmt(state.market.eurSell));
    var hasRealOns = isFinite(parseFloat(state.market.onsBuy)) && parseFloat(state.market.onsBuy) > 0;
    setTxt("mk-ons-buy", hasRealOns ? PriceFormatter.formatUSD(state.market.onsBuy) : "-");
    setTxt("mk-ons-sell", (isFinite(parseFloat(state.market.onsSell)) && parseFloat(state.market.onsSell) > 0)
      ? PriceFormatter.formatUSD(state.market.onsSell) : (hasRealOns ? PriceFormatter.formatUSD(state.market.onsBuy) : "-"));
    var marketTime = state.market.marketTime || state.market.updatedAt;
    setTxt("mk-updated", marketTime ? PriceFormatter.formatDateTime(marketTime) : "-");
    var dcProvider = state.market.provider || "altin_app";
    var dcInfo = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
      ? FallbackManager.getDataCenterInfo(dcProvider)
      : { shortLabel: dcProvider };
    var srcTxt = state.market.source === "harem" ? ("Bulut (" + dcInfo.shortLabel + ")")
      : (state.market.source === "browser-fallback" ? ("Tarayıcı (" + dcInfo.shortLabel + ")")
      : (state.market.source || "-"));
    setTxt("mk-source", srcTxt);
    var calcTxt = "-";
    if (state.market.hasBuy) {
      var base = PriceEngine.getBasePrice(state.market, state.settings);
      var offVal = parseFloat(state.settings && state.settings.hasPriceOffset);
      var offNote = (isFinite(offVal) && offVal !== 0)
        ? (" (fark: " + (offVal > 0 ? "+" : "") + PriceFormatter.formatTL(offVal) + ")")
        : "";
      calcTxt = base ? PriceFormatter.formatTL(base) + " (baz" + offNote + ") → ürünler çarpanlarla" : "-";
    }
    setTxt("mk-has-calc", calcTxt);
    var usdCalc = PriceEngine.calcUsd(state.market, state.adjustments || {});
    var eurCalc = PriceEngine.calcEur(state.market, state.adjustments || {});
    var onsCalc = PriceEngine.calcOns(state.market, state.adjustments || {});
    setTxt("mk-usd-calc", (usdCalc.buy !== null || usdCalc.sell !== null)
      ? fmt(usdCalc.buy) + " / " + fmt(usdCalc.sell) : "-");
    setTxt("mk-eur-calc", (eurCalc.buy !== null || eurCalc.sell !== null)
      ? fmt(eurCalc.buy) + " / " + fmt(eurCalc.sell) : "-");
    setTxt("mk-ons-calc", (onsCalc.buy !== null || onsCalc.sell !== null)
      ? (PriceFormatter.formatUSD(onsCalc.buy) + " / " + PriceFormatter.formatUSD(onsCalc.sell) +
         (hasRealOns ? " (gerçek piyasa)" : " (ham kurdan)"))
      : "-");
  }
  function setTxt(id, txt) {
    var el = byId(id);
    if (el) { el.innerHTML = escapeHtml(txt); }
  }

  /* ---------- URUN YONETIMI ---------- */
  function renderProducts() {
    var tbl = byId("products-table");
    if (!tbl) { return; }
    var head = "<tr><th>Ürün Adı</th><th>Alış Çarpanı</th><th>Satış Çarpanı</th>" +
      "<th>Canlı Fiyat (Alış / Satış)</th><th>Sıra</th><th>Ekran</th><th>İşlemler</th></tr>";
    var rows = "", id, p;
    var list = [];
    for (id in state.products) {
      if (state.products.hasOwnProperty(id)) {
        p = state.products[id];
        if (p) { p._id = id; list.push(p); }
      }
    }
    list.sort(function (a, b) {
      var oa = typeof a.order === "number" ? a.order : 999;
      var ob = typeof b.order === "number" ? b.order : 999;
      if (oa !== ob) { return oa - ob; }
      var na = String(a.name || ""), nb = String(b.name || "");
      return na < nb ? -1 : (na > nb ? 1 : 0);
    });
    var roundStep = PriceFormatter.resolveGoldRoundStep(state.settings);
    var i, tvAction, calc, liveTxt;
    for (i = 0; i < list.length; i++) {
      p = list[i];
      if (p.archived === true) {
        tvAction = "<span class='muted'>ARŞİVDE</span> " +
          "<button type='button' class='btn-x' data-act='show' data-pid='" + escapeHtml(p._id) + "'>YAYINA AL</button>";
      } else if (p.active === false) {
        tvAction = "<span class='muted'>PASİF</span> " +
          "<button type='button' class='btn-x' data-act='show' data-pid='" + escapeHtml(p._id) + "'>ETKİNLEŞTİR</button>";
      } else if (p.tvVisible === false) {
        tvAction = "<button type='button' class='btn-x' data-act='show' data-pid='" + escapeHtml(p._id) + "'>GÖSTER</button>";
      } else {
        tvAction = "<button type='button' class='btn-x' data-act='tvtoggle' data-pid='" + escapeHtml(p._id) + "'>GİZLE</button>";
      }
      calc = (state.market && state.market.hasBuy)
        ? PriceEngine.calcProduct(p, state.market, state.settings)
        : null;
      liveTxt = (calc && (calc.buy !== null || calc.sell !== null))
        ? (PriceFormatter.formatGoldTL(calc.buy, "buy", roundStep) + " / " + PriceFormatter.formatGoldTL(calc.sell, "sell", roundStep))
        : "-";
      rows += "<tr>" +
        "<td class='prod-cell-name' data-label='Ürün'><button type='button' class='prod-name-btn' data-act='edit' data-pid='" + escapeHtml(p._id) + "'>" + escapeHtml(p.name) + "</button></td>" +
        "<td data-label='Alış Çarpanı'>" + escapeHtml(String(p.buyMultiplier).replace(".", ",")) + "</td>" +
        "<td data-label='Satış Çarpanı'>" + escapeHtml(String(p.sellMultiplier).replace(".", ",")) + "</td>" +
        "<td data-label='Canlı Fiyat' class='prod-live-price'>" + escapeHtml(liveTxt) + "</td>" +
        "<td data-label='Sıra'>" + (typeof p.order === "number" ? p.order : "-") +
        " <button type='button' class='btn-x' data-act='up' data-pid='" + escapeHtml(p._id) + "' title='Yukarı taşı'>&uarr;</button>" +
        "<button type='button' class='btn-x' data-act='down' data-pid='" + escapeHtml(p._id) + "' title='Aşağı taşı'>&darr;</button></td>" +
        "<td data-label='Ekran'>" + tvAction + "</td>" +
        "<td class='prod-actions' data-label='İşlemler'>" +
        "<button type='button' class='btn-x btn-edit' data-act='edit' data-pid='" + escapeHtml(p._id) + "'>DÜZENLE</button>" +
        "<button type='button' class='btn-x btn-danger' data-act='delete' data-pid='" + escapeHtml(p._id) + "'>SİL</button>" +
        "</td></tr>";
    }
    var emptyMsg = productsLoaded
      ? "Ürün yok. Yukarıdan ekleyin."
      : "Ürünler yükleniyor...";
    tbl.innerHTML = head + (rows || "<tr><td colspan='7' class='muted'>" + emptyMsg + "</td></tr>");
    tbl.onclick = handleProductButtons;
    var setupBox = byId("sec-setup-box");
    if (setupBox) { setupBox.style.display = (productsLoaded && list.length === 0) ? "block" : "none"; }
  }

  /* ---------- URUN DUZENLEME MODALI ---------- */
  var editingPid = null;
  function renderEditPreview() {
    var box = byId("edit-live-preview");
    if (!box) { return; }
    var bb = byId("edit-buy"), ss = byId("edit-sell");
    var buy = PriceValidator.toNumber(bb ? bb.value : "");
    var sell = PriceValidator.toNumber(ss ? ss.value : "");
    if (!state.market || !state.market.hasBuy) {
      box.innerHTML = "Canlı önizleme için piyasa verisi bekleniyor...";
      return;
    }
    if ((!isFinite(buy) || buy <= 0) && (!isFinite(sell) || sell <= 0)) {
      box.innerHTML = "Geçerli çarpan girin (örn. 0,907).";
      return;
    }
    var roundStep = PriceFormatter.resolveGoldRoundStep(state.settings);
    var calc = PriceEngine.calcProduct({
      buyMultiplier: isFinite(buy) && buy > 0 ? buy : 0,
      sellMultiplier: isFinite(sell) && sell > 0 ? sell : 0
    }, state.market, state.settings);
    var bTxt = (calc && calc.buy !== null) ? PriceFormatter.formatGoldTL(calc.buy, "buy", roundStep) : "-";
    var sTxt = (calc && calc.sell !== null) ? PriceFormatter.formatGoldTL(calc.sell, "sell", roundStep) : "-";
    box.innerHTML = "Canlı önizleme: Alış <b>" + escapeHtml(bTxt) + "</b> &middot; Satış <b>" + escapeHtml(sTxt) + "</b>";
  }
  function openEdit(pid) {
    var p = state.products[pid];
    if (!p) { return; }
    editingPid = pid;
    var nm = byId("edit-name"), bb = byId("edit-buy"), ss = byId("edit-sell"), er = byId("edit-error");
    var sv = byId("edit-save");
    if (nm) { nm.value = p.name || ""; }
    if (bb) { bb.value = (typeof p.buyMultiplier === "number") ? String(p.buyMultiplier).replace(".", ",") : ""; }
    if (ss) { ss.value = (typeof p.sellMultiplier === "number") ? String(p.sellMultiplier).replace(".", ",") : ""; }
    if (er) { er.innerHTML = ""; }
    if (sv) { sv.disabled = false; sv.innerHTML = "KAYDET"; }
    renderEditPreview();
    var m = byId("edit-modal");
    if (m) { m.style.display = "flex"; }
    if (nm) { try { nm.focus(); } catch (e) {} }
  }
  function closeEdit() {
    editingPid = null;
    var m = byId("edit-modal");
    if (m) { m.style.display = "none"; }
  }
  function saveEdit() {
    if (!editingPid) { return; }
    var nm = byId("edit-name"), bb = byId("edit-buy"), ss = byId("edit-sell"), er = byId("edit-error");
    var sv = byId("edit-save");
    var name = nm ? String(nm.value || "").replace(/^\s+|\s+$/g, "") : "";
    var buy = PriceValidator.toNumber(bb ? bb.value : "");
    var sell = PriceValidator.toNumber(ss ? ss.value : "");
    if (!name || name.length > 60) { if (er) { er.innerHTML = "Ürün adı geçersiz (1-60 karakter)."; } return; }
    if (!isFinite(buy) || buy <= 0 || buy >= 1000) { if (er) { er.innerHTML = "Alış çarpanı geçersiz (0-1000 arası)."; } return; }
    if (!isFinite(sell) || sell <= 0 || sell >= 1000) { if (er) { er.innerHTML = "Satış çarpanı geçersiz (0-1000 arası)."; } return; }
    if (!state.me) {
      if (er) { er.innerHTML = "Oturum hazırlanıyor, 1 saniye sonra tekrar deneyin."; }
      return;
    }
    var patch = { name: name, buyMultiplier: buy, sellMultiplier: sell, updatedAt: Date.now() };
    var pid = editingPid;
    if (er) { er.innerHTML = ""; }
    if (sv) { sv.disabled = true; sv.innerHTML = "KAYDEDİLİYOR..."; }
    AppDb.update("products/" + pid, patch, function (err) {
      if (sv) { sv.disabled = false; sv.innerHTML = "KAYDET"; }
      if (err) { if (er) { er.innerHTML = "Kaydedilemedi: " + writeErrorMessage(err); } return; }
      if (state.products[pid]) {
        state.products[pid].name = name;
        state.products[pid].buyMultiplier = buy;
        state.products[pid].sellMultiplier = sell;
      }
      cacheAdminProducts();
      renderProducts(); renderOverview(); renderHasPreview(); renderCurPreviews();
      logOp("urun.duzenle", name);
      toast("Ürün güncellendi - ekrana anında yansıdı");
      closeEdit();
    });
  }

  function handleProductButtons(ev) {
    ev = ev || window.event;
    var el = ev ? (ev.target || ev.srcElement) : null;
    while (el && el !== this && !(el.getAttribute && el.getAttribute("data-act"))) {
      el = el.parentNode;
    }
    if (!el || el === this || el.disabled) { return; }
    var act = el.getAttribute("data-act");
    var pid = el.getAttribute("data-pid");
    var p = state.products[pid];
    if (!p) { return; }

    if (act === "edit") {
      openEdit(pid);
    } else if (act === "show") {
      dbWrite("update", "products/" + pid, {
        archived: false,
        active: true,
        tvVisible: true
      }, "Urunu kullanici ekraninda goster", function () {
        p.archived = false;
        p.active = true;
        p.tvVisible = true;
        cacheAdminProducts();
        renderProducts(); renderOverview(); renderHasPreview();
        logOp("urun.yayinla", p.name);
        toast("Ürün kullanıcı ekranında gösteriliyor");
      });
    } else if (act === "tvtoggle") {
      var nv = p.tvVisible === false ? true : false;
      dbWrite("update", "products/" + pid, { tvVisible: nv }, "TV'de goster/gizle", function () {
        p.tvVisible = nv;
        cacheAdminProducts();
        renderProducts(); renderOverview();
        logOp("urun.tv", p.name + " -> tvVisible=" + nv);
      });
    } else if (act === "delete") {
      openConfirmModal(
        "\u00dcr\u00fcn\u00fc Sil",
        "'" + p.name + "' silinsin mi? Bu i\u015flem geri al\u0131namaz!",
        "EVET, S\u0130L",
        true,
        function () {
          AppDb.remove("products/" + pid, function (err) {
            if (err) { toast("Silinemedi: " + writeErrorMessage(err)); return; }
            if (state.products.hasOwnProperty(pid)) { delete state.products[pid]; } else { state.products[pid] = null; }
            cacheAdminProducts();
            renderProducts(); renderOverview(); renderHasPreview();
            logOp("urun.sil", p.name);
            toast("Ürün silindi");
          });
        }
      );
    } else if (act === "up" || act === "down") {
      moveProduct(pid, act === "up" ? -1 : 1);
    }
  }

  /* Satir icindeki input degerlerini urene yazar (KAYDET dugmesi) */
  function saveProductFromInputs(pid) {
    var inputs = document.getElementsByTagName("input");
    var patch = {};
    var i, el;
    for (i = 0; i < inputs.length; i++) {
      el = inputs[i];
      if (el.getAttribute && el.getAttribute("data-pid") === pid) {
        var f = el.getAttribute("data-pf");
        var v = el.value;
        if (f === "buyMultiplier" || f === "sellMultiplier") {
          var num = PriceValidator.toNumber(v);
          if (!isFinite(num) || num <= 0 || num >= 1000) {
            toast("Geçersiz çarpan: " + v);
            return;
          }
          patch[f] = num;
        } else if (f === "name") {
          if (!v || v.length > 60) { toast("Geçersiz ürün adı"); return; }
          patch.name = v;
        }
      }
    }
    if (state.products[pid]) { patch.updatedAt = Date.now(); }
    dbWrite("update", "products/" + pid, patch, "Urun kaydi", function () {
      var k;
      if (state.products[pid]) {
        for (k in patch) { if (patch.hasOwnProperty(k)) { state.products[pid][k] = patch[k]; } }
      }
      renderProducts(); renderOverview(); renderHasPreview();
      logOp("urun.duzenle", state.products[pid] ? state.products[pid].name : pid);
      toast("Ürün kaydedildi - ekrana anında yansıdı");
    });
  }

  function moveProduct(pid, dir) {
    var list = [], i, p;
    for (i in state.products) {
      if (state.products.hasOwnProperty(i)) {
        p = state.products[i];
        if (p) { p._id = i; list.push(p); }
      }
    }
    list.sort(function (a, b) {
      var oa = typeof a.order === "number" ? a.order : 999;
      var ob = typeof b.order === "number" ? b.order : 999;
      if (oa !== ob) { return oa - ob; }
      var na = String(a.name || ""), nb = String(b.name || "");
      return na < nb ? -1 : (na > nb ? 1 : 0);
    });
    var idx = -1;
    for (i = 0; i < list.length; i++) { if (list[i]._id === pid) { idx = i; break; } }
    var target = idx + dir;
    if (idx < 0 || target < 0 || target >= list.length) { return; }
    /* Komşuyla yer değiştir, sonra SIRANIN TAMAMINI 1..n yeniden numaralandir.
     * Eşit/eksik 'order' degerlerinde takasin islememesi sorununu kökten çözer. */
    var tmp = list[idx]; list[idx] = list[target]; list[target] = tmp;
    var changed = [];
    for (i = 0; i < list.length; i++) {
      if (list[i].order !== (i + 1)) { list[i].order = i + 1; changed.push(list[i]); }
    }
    cacheAdminProducts();
    renderProducts();  /* iyimser: aninda goster (5sn poll beklenmez) */
    var j, writes = [];
    for (j = 0; j < changed.length; j++) {
      writes.push(["update", "products/" + changed[j]._id, { order: changed[j].order }]);
    }
    dbWriteMany("Urun sirasi", writes, function () {
      logOp("urun.sira", state.products[pid] ? state.products[pid].name : pid);
    });
  }

  function nextOrder(items) {
    var max = 0, id, order;
    for (id in items) {
      if (!items.hasOwnProperty(id) || !items[id]) { continue; }
      order = items[id].order;
      if (typeof order === "number" && isFinite(order) && order > max) { max = order; }
    }
    return Math.floor(max) + 1;
  }

  function addProduct() {
    var nameInput = byId("np-name"), buyInput = byId("np-buy");
    var sellInput = byId("np-sell"), imgInput = byId("np-img");
    var name = nameInput.value, rawBuy = buyInput.value, rawSell = sellInput.value;
    var img = imgInput.value;
    var buy = PriceValidator.toNumber(rawBuy);
    var sell = PriceValidator.toNumber(rawSell);
    if (!name || name.length > 60) { toast("Ürün adı geçersiz"); return; }
    if (!isFinite(buy) || buy <= 0 || buy >= 1000) { toast("Alış çarpanı geçersiz"); return; }
    if (!isFinite(sell) || sell <= 0 || sell >= 1000) { toast("Satış çarpanı geçersiz"); return; }
    var rec = {
      name: name,
      buyMultiplier: buy,
      sellMultiplier: sell,
      active: true,
      tvVisible: true,
      archived: false,
      order: nextOrder(state.products),
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    if (img) { rec.imageUrl = img; }
    var persisted = {}, prop;
    for (prop in rec) { if (rec.hasOwnProperty(prop)) { persisted[prop] = rec[prop]; } }
    /* Yazma sonucu MUTLAKA beklenir: onceden hata yutuluyor ve basarisiz
     * kayitta bile "Urun eklendi" deniyordu. Bu yuzden yetki/oturum sorunu
     * olan bir panelde urun hic Firebase'e yazilmiyor, kullanici panelinde
     * de gorunmuyordu. */
    // Optimistic (aninda) arayuz guncellemesi
    var tempId = "tmp_" + Date.now();
    rec._id = tempId;
    state.products[tempId] = rec;
    renderProducts(); renderOverview(); renderHasPreview();

    dbWrite("push", "products", persisted, "Urun ekleme", function (res) {
      var newId = (res && res.name) ? res.name : null;
      delete state.products[tempId];
      if (newId) {
        rec._id = newId;
        state.products[newId] = rec;
      }
      if (nameInput.value === name && buyInput.value === rawBuy &&
          sellInput.value === rawSell && imgInput.value === img) {
        nameInput.value = ""; buyInput.value = "";
        sellInput.value = ""; imgInput.value = "";
      }
      logOp("urun.ekle", name);
      toast("Ürün eklendi - ekranda görünüyor");
      cacheAdminProducts();
      renderProducts(); renderOverview(); renderHasPreview();
    }, function () {
      delete state.products[tempId];
      renderProducts(); renderOverview(); renderHasPreview();
    });
  }

  /* ---------- HAS REFERANSI + FIYAT FARKI (+/- TL) ---------- */
  var hasOffsetSign = "+";
  var hasOffsetDirty = false;

  function updateHasOffsetSignBtns() {
    var plusBtn = byId("has-offset-plus");
    var minusBtn = byId("has-offset-minus");
    if (plusBtn) {
      plusBtn.className = hasOffsetSign === "+"
        ? "btn offset-sign-btn offset-plus-on"
        : "btn btn-ghost offset-sign-btn";
    }
    if (minusBtn) {
      minusBtn.className = hasOffsetSign === "-"
        ? "btn offset-sign-btn offset-minus-on"
        : "btn btn-ghost offset-sign-btn";
    }
  }

  function setHasOffsetSign(sign) {
    hasOffsetSign = sign === "-" ? "-" : "+";
    hasOffsetDirty = true;
    updateHasOffsetSignBtns();
    renderHasPreview();
  }

  function parseHasOffsetValue() {
    var el = byId("has-offset-amount");
    var raw = el ? String(el.value || "").replace(/^\s+|\s+$/g, "") : "";
    if (!raw) { return { ok: true, value: 0 }; }
    var explicitNeg = raw.charAt(0) === "-";
    var cleaned = raw.replace(/^[+-]/, "");
    var num = PriceValidator.toNumber(cleaned);
    if (isNaN(num) || !isFinite(num) || num < 0) {
      return { ok: false, value: 0, raw: raw };
    }
    var signed = (explicitNeg || hasOffsetSign === "-") ? -num : num;
    if (signed < -50000 || signed > 50000) {
      return { ok: false, value: 0, raw: raw };
    }
    if (signed === 0) { signed = 0; }
    return { ok: true, value: signed };
  }

  function setHasOffsetStatus(txt, isErr) {
    var el = byId("has-offset-status");
    if (!el) { return; }
    el.innerHTML = escapeHtml(txt || "");
    el.style.color = isErr ? "#b3261e" : "";
  }

  function syncSettingsUi() {
    var gr = state.settings.goldReference || "has_buy";
    var b = byId("gr-buy"), s = byId("gr-sell");
    if (b && s) { b.checked = gr === "has_buy"; s.checked = gr === "has_sell"; }
    if (!hasOffsetDirty) {
      var savedOff = parseFloat(state.settings && state.settings.hasPriceOffset);
      if (!isFinite(savedOff)) { savedOff = 0; }
      hasOffsetSign = savedOff < 0 ? "-" : "+";
      updateHasOffsetSignBtns();
      var offEl = byId("has-offset-amount");
      if (offEl && document.activeElement !== offEl) {
        offEl.value = savedOff === 0 ? "0" : String(Math.abs(savedOff)).replace(".", ",");
      }
    }
    if (!tvViewDirty) {
      var gm = byId("gold-mode");
      if (gm) { gm.value = state.settings.goldDisplayMode || "both"; }
      var grs = byId("gold-round-step");
      if (grs) { grs.value = String(PriceFormatter.resolveGoldRoundStep(state.settings)); }
      var ch = byId("cur-section-hide");
      if (ch) { ch.checked = state.settings.currencySectionHidden === true; }
      var tn = byId("tv-note-input");
      if (tn && document.activeElement !== tn) { tn.value = state.settings.tvNote || ""; }
      var th = byId("tv-theme-select");
      if (th) { th.value = state.settings.theme || "dark"; }
      var tss = byId("theme-switch-show");
      if (tss) { tss.checked = state.settings.showThemeSwitcher !== false; }
      var we = byId("wa-enable");
      if (we) { we.checked = state.settings.whatsappEnabled !== false; }
      var wn = byId("wa-number");
      if (wn && document.activeElement !== wn) { wn.value = state.settings.whatsappNumber || "905432405202"; }
      var wm = byId("wa-message");
      if (wm && document.activeElement !== wm) { wm.value = state.settings.whatsappMessage || "Merhaba, güncel altın fiyatları hakkında bilgi almak istiyorum."; }
      var sp = byId("store-phone-input");
      if (sp && document.activeElement !== sp) { sp.value = state.settings.storePhone || DEFAULT_STORE_PHONE; }
      var sa = byId("store-address-input");
      if (sa && document.activeElement !== sa) { sa.value = state.settings.storeAddress || DEFAULT_STORE_ADDRESS; }
      var sm = byId("store-map-input");
      if (sm && document.activeElement !== sm) { sm.value = state.settings.storeMapUrl || DEFAULT_STORE_MAP_URL; }
      renderIbanEditor(state.settings.ibanList);
    }
  }

  function renderHasPreview() {
    var el = byId("has-preview");
    if (!el) { return; }
    if (!state.market.hasBuy && !state.market.hasSell) { el.innerHTML = "Henüz piyasa verisi yok."; return; }
    var ref = (state.settings && state.settings.goldReference) || "has_buy";
    var rawBase = ref === "has_sell" ? parseFloat(state.market.hasSell) : parseFloat(state.market.hasBuy);
    if (!isFinite(rawBase) || rawBase <= 0) { el.innerHTML = "Henüz piyasa verisi yok."; return; }
    var offParsed = hasOffsetDirty ? parseHasOffsetValue() : {
      ok: true,
      value: isFinite(parseFloat(state.settings && state.settings.hasPriceOffset))
        ? parseFloat(state.settings.hasPriceOffset) : 0
    };
    var offVal = offParsed.ok ? offParsed.value : 0;
    var base = Math.max(0.01, rawBase + offVal);
    var offTxt = offVal === 0 ? "0,00 TL"
      : ((offVal > 0 ? "+" : "") + PriceFormatter.formatTL(offVal));
    var dirtyNote = hasOffsetDirty ? " <span style='color:#d68910'>(kaydedilmedi)</span>" : "";
    var roundStep = PriceFormatter.resolveGoldRoundStep(state.settings);
    var html = "Ham HAS (" + (ref === "has_sell" ? "Satış" : "Alış") + "): <b>" + PriceFormatter.formatTL(rawBase) + "</b><br>" +
      "Uygulanan Fark: <b>" + escapeHtml(offTxt) + "</b>" + dirtyNote + "<br>" +
      "Hesaplanan Baz Fiyat: <b>" + PriceFormatter.formatTL(base) + "</b><br>" +
      "Örnek (Tam Altın 6,36 / 6,50): Alış <b>" + PriceFormatter.formatGoldTL(base * 6.36, "buy", roundStep) +
      "</b> &middot; Satış <b>" + PriceFormatter.formatGoldTL(base * 6.50, "sell", roundStep) + "</b>";
    el.innerHTML = html;
  }

  function saveHasOffset() {
    var parsed = parseHasOffsetValue();
    if (!parsed.ok) {
      setHasOffsetStatus("Geçersiz değer: " + parsed.raw + " (örn: 10, 12,50)", true);
      toast("Geçersiz HAS fiyat farkı: " + parsed.raw);
      return;
    }
    var val = parsed.value;
    hasOffsetSign = val < 0 ? "-" : "+";
    updateHasOffsetSignBtns();
    var offEl = byId("has-offset-amount");
    if (offEl) { offEl.value = val === 0 ? "0" : String(Math.abs(val)).replace(".", ","); }

    if (!state.settings) { state.settings = {}; }
    state.settings.hasPriceOffset = val;
    renderHasPreview();
    renderMarket();
    setHasOffsetStatus("Kaydediliyor...", false);

    dbWrite("update", "settings", { hasPriceOffset: val }, "HAS fiyat farki", function () {
      hasOffsetDirty = false;
      if (!state.settings) { state.settings = {}; }
      state.settings.hasPriceOffset = val;
      cacheAdminSettings();
      setHasOffsetStatus("Kaydedildi ✓", false);
      renderHasPreview();
      renderMarket();
      var txt = (val > 0 ? "+" : "") + PriceFormatter.formatTL(val);
      logOp("has.fark", txt);
      toast("HAS fiyat farkı kaydedildi: " + txt + " — tüm ürünler güncellendi");
    }, function (err) {
      setHasOffsetStatus("Kaydedilemedi: " + writeErrorMessage(err), true);
    });
  }

  function resetHasOffset() {
    hasOffsetSign = "+";
    updateHasOffsetSignBtns();
    var offEl = byId("has-offset-amount");
    if (offEl) { offEl.value = "0"; }
    hasOffsetDirty = true;
    saveHasOffset();
  }

  function setGoldReference(ref) {
    dbWrite("update", "settings", { goldReference: ref }, "HAS referansi", function () {
      if (!state.settings) { state.settings = {}; }
      state.settings.goldReference = ref;
      cacheAdminSettings();
      renderHasPreview();
      renderProducts();
      logOp("has.referans", ref);
      toast("Ortak HAS referansı değişti - tüm ürünler yeniden hesaplandı");
    });
  }

  /* ---------- USD / EUR ---------- */
  var usdDirty = false;
  var eurDirty = false;

  function setCurStatus(id, txt, isErr) {
    var el = byId(id);
    if (!el) { return; }
    el.innerHTML = escapeHtml(txt || "");
    el.style.color = isErr ? "#b3261e" : "";
  }

  function parseAdjInput(id) {
    var el = byId(id);
    var raw = el ? String(el.value || "").replace(/^\s+|\s+$/g, "") : "";
    if (!raw) { return { ok: true, value: 0 }; }
    var cleaned = raw.replace(/^\+/, "");
    var num = PriceValidator.toNumber(cleaned);
    if (isNaN(num) || !isFinite(num)) {
      return { ok: false, value: 0, raw: raw };
    }
    return { ok: true, value: num };
  }

  function syncAdjustUi(force) {
    var a = state.adjustments || {};
    var m = state.settings || {};
    if (force || !usdDirty) {
      setVal("usd-buy-adj", a.usdBuyAdjustment);
      setVal("usd-sell-adj", a.usdSellAdjustment);
      var us = byId("usd-show"); if (us) { us.checked = m.showUsd !== false; }
      var um = byId("usd-mode"); if (um) { um.value = m.usdShowMode || "both"; }
    }
    if (force || !eurDirty) {
      setVal("eur-buy-adj", a.eurBuyAdjustment);
      setVal("eur-sell-adj", a.eurSellAdjustment);
      var es = byId("eur-show"); if (es) { es.checked = m.showEur !== false; }
      var em = byId("eur-mode"); if (em) { em.value = m.eurShowMode || "both"; }
    }
  }
  function setVal(id, v) {
    var el = byId(id);
    if (el && document.activeElement !== el) {
      el.value = (typeof v === "number") ? String(v).replace(".", ",") : "";
    }
  }

  function saveUsd() {
    var bRes = parseAdjInput("usd-buy-adj");
    var sRes = parseAdjInput("usd-sell-adj");
    if (!bRes.ok || !sRes.ok) {
      var bad = !bRes.ok ? bRes.raw : sRes.raw;
      setCurStatus("usd-save-status", "Geçersiz sayı: " + bad + " (örn: 0,20 veya -0,50)", true);
      toast("Geçersiz USD düzeltme değeri: " + bad);
      return;
    }
    var buy = bRes.value;
    var sel = sRes.value;
    var showUsd = byId("usd-show") ? byId("usd-show").checked : true;
    var usdMode = byId("usd-mode") ? byId("usd-mode").value : "both";

    if (!state.adjustments) { state.adjustments = {}; }
    if (!state.settings) { state.settings = {}; }
    state.adjustments.usdBuyAdjustment = buy;
    state.adjustments.usdSellAdjustment = sel;
    state.settings.showUsd = showUsd;
    state.settings.usdShowMode = usdMode;
    renderCurPreviews();
    renderMarket();
    setCurStatus("usd-save-status", "Kaydediliyor...", false);

    dbWriteMany("USD ayarlari", [
      ["update", "currencyAdjustments", { usdBuyAdjustment: buy, usdSellAdjustment: sel }],
      ["update", "settings", {
        showUsd: showUsd,
        usdShowMode: usdMode,
        currencyUpdatedAt: Date.now()
      }]
    ], function () {
      usdDirty = false;
      cacheAdminAdj();
      cacheAdminSettings();
      syncAdjustUi(true);
      setCurStatus("usd-save-status", "Kaydedildi ✓", false);
      logOp("usd.ayar", buy + "/" + sel);
      toast("USD ayarları kaydedildi");
    }, function (err) {
      setCurStatus("usd-save-status", "Kaydedilemedi: " + writeErrorMessage(err), true);
    });
  }

  function resetUsd() {
    var b = byId("usd-buy-adj"), s = byId("usd-sell-adj");
    if (b) { b.value = "0"; }
    if (s) { s.value = "0"; }
    usdDirty = true;
    saveUsd();
  }

  function saveEur() {
    var bRes = parseAdjInput("eur-buy-adj");
    var sRes = parseAdjInput("eur-sell-adj");
    if (!bRes.ok || !sRes.ok) {
      var bad = !bRes.ok ? bRes.raw : sRes.raw;
      setCurStatus("eur-save-status", "Geçersiz sayı: " + bad + " (örn: 0,20 veya -0,50)", true);
      toast("Geçersiz EUR düzeltme değeri: " + bad);
      return;
    }
    var buy = bRes.value;
    var sel = sRes.value;
    var showEur = byId("eur-show") ? byId("eur-show").checked : true;
    var eurMode = byId("eur-mode") ? byId("eur-mode").value : "both";

    if (!state.adjustments) { state.adjustments = {}; }
    if (!state.settings) { state.settings = {}; }
    state.adjustments.eurBuyAdjustment = buy;
    state.adjustments.eurSellAdjustment = sel;
    state.settings.showEur = showEur;
    state.settings.eurShowMode = eurMode;
    renderCurPreviews();
    renderMarket();
    setCurStatus("eur-save-status", "Kaydediliyor...", false);

    dbWriteMany("EUR ayarlari", [
      ["update", "currencyAdjustments", { eurBuyAdjustment: buy, eurSellAdjustment: sel }],
      ["update", "settings", {
        showEur: showEur,
        eurShowMode: eurMode,
        currencyUpdatedAt: Date.now()
      }]
    ], function () {
      eurDirty = false;
      cacheAdminAdj();
      cacheAdminSettings();
      syncAdjustUi(true);
      setCurStatus("eur-save-status", "Kaydedildi ✓", false);
      logOp("eur.ayar", buy + "/" + sel);
      toast("EUR ayarları kaydedildi");
    }, function (err) {
      setCurStatus("eur-save-status", "Kaydedilemedi: " + writeErrorMessage(err), true);
    });
  }

  function resetEur() {
    var b = byId("eur-buy-adj"), s = byId("eur-sell-adj");
    if (b) { b.value = "0"; }
    if (s) { s.value = "0"; }
    eurDirty = true;
    saveEur();
  }

  function renderCurPreviews() {
    var adj = {};
    var k;
    var baseAdj = state.adjustments || {};
    for (k in baseAdj) {
      if (baseAdj.hasOwnProperty(k)) { adj[k] = baseAdj[k]; }
    }
    if (usdDirty) {
      var ub = parseAdjInput("usd-buy-adj"), us = parseAdjInput("usd-sell-adj");
      if (ub.ok) { adj.usdBuyAdjustment = ub.value; }
      if (us.ok) { adj.usdSellAdjustment = us.value; }
    }
    if (eurDirty) {
      var eb = parseAdjInput("eur-buy-adj"), es = parseAdjInput("eur-sell-adj");
      if (eb.ok) { adj.eurBuyAdjustment = eb.value; }
      if (es.ok) { adj.eurSellAdjustment = es.value; }
    }
    var usd = PriceEngine.calcUsd(state.market, adj);
    var eur = PriceEngine.calcEur(state.market, adj);
    var el = byId("usd-preview");
    if (el && usd.buy !== null) {
      el.innerHTML = "Ekranda görünecek: Alış <b>" + PriceFormatter.formatCurrencyTL(usd.buy) +
        "</b> &middot; Satış <b>" + PriceFormatter.formatCurrencyTL(usd.sell) + "</b>" +
        (usdDirty ? " <span style='color:#d68910'>(kaydedilmedi)</span>" : "");
    } else if (el) { el.innerHTML = "Piyasa verisi bekleniyor."; }
    el = byId("eur-preview");
    if (el && eur.buy !== null) {
      el.innerHTML = "Ekranda görünecek: Alış <b>" + PriceFormatter.formatCurrencyTL(eur.buy) +
        "</b> &middot; Satış <b>" + PriceFormatter.formatCurrencyTL(eur.sell) + "</b>" +
        (eurDirty ? " <span style='color:#d68910'>(kaydedilmedi)</span>" : "");
    } else if (el) { el.innerHTML = "Piyasa verisi bekleniyor."; }
  }

  /* ---------- TV GORUNUM, ILETISIM & IBAN DUZENLEYICI ---------- */
  var DEFAULT_STORE_PHONE = "0543 240 52 02";
  var DEFAULT_STORE_ADDRESS = "Atatürk Mah. Adeviye Bulvarı No:50/D, Kahta";
  var DEFAULT_STORE_MAP_URL = "https://share.google/ror3VTPKBTFGMSCyn";
  var DEFAULT_IBAN_ROWS = [
    { bank: "Ziraat Bankası", holder: "Mehmet Altuğ", iban: "TR70 0001 0003 9970 8936 7450 03" },
    { bank: "Kuveyt Türk", holder: "Mehmet Altuğ", iban: "TR46 0020 5000 0994 3255 4000 01" },
    { bank: "Albaraka", holder: "Mehmet Altuğ", iban: "TR43 0020 3000 1079 2871 0000 01" },
    { bank: "Kuveyt Türk", holder: "MEHMET ALTUĞ ALTUĞ KUYUMCULUK", iban: "TR33 0020 5000 0994 3684 4000 01" },
    { bank: "ING Bank", holder: "Mehmet Altuğ", iban: "TR25 0009 9039 8292 8300 1000 01" }
  ];
  var tvViewDirty = false;
  var ibanEditorBuilt = false;

  function makeIbanRowEl(item) {
    item = item || {};
    var row = document.createElement("div");
    row.className = "iban-edit-row";

    var bank = document.createElement("input");
    bank.type = "text";
    bank.className = "iban-edit-bank";
    bank.placeholder = "Banka adı";
    bank.value = item.bank || "";
    bank.oninput = function () { tvViewDirty = true; };

    var holder = document.createElement("input");
    holder.type = "text";
    holder.className = "iban-edit-holder";
    holder.placeholder = "Hesap sahibi";
    holder.value = item.holder || "";
    holder.oninput = function () { tvViewDirty = true; };

    var iban = document.createElement("input");
    iban.type = "text";
    iban.className = "iban-edit-no";
    iban.placeholder = "TR00 0000 ...";
    iban.value = item.iban || "";
    iban.oninput = function () { tvViewDirty = true; };

    var del = document.createElement("button");
    del.type = "button";
    del.className = "btn-x btn-danger iban-del-btn";
    del.innerHTML = "SİL";
    del.onclick = function () {
      tvViewDirty = true;
      if (row.parentNode) { row.parentNode.removeChild(row); }
    };

    row.appendChild(bank);
    row.appendChild(holder);
    row.appendChild(iban);
    row.appendChild(del);
    return row;
  }

  function renderIbanEditor(list) {
    var box = byId("iban-editor-list");
    if (!box) { return; }
    var rows = (list && list.length) ? list : DEFAULT_IBAN_ROWS;
    if (ibanEditorBuilt && tvViewDirty) { return; }
    box.innerHTML = "";
    var i;
    for (i = 0; i < rows.length; i++) {
      box.appendChild(makeIbanRowEl(rows[i]));
    }
    ibanEditorBuilt = true;
  }

  function readIbanEditor() {
    var box = byId("iban-editor-list");
    if (!box) { return []; }
    var children = box.getElementsByClassName("iban-edit-row");
    var out = [], i, b, h, n, bv, hv, nv;
    for (i = 0; i < children.length; i++) {
      b = children[i].getElementsByClassName("iban-edit-bank")[0];
      h = children[i].getElementsByClassName("iban-edit-holder")[0];
      n = children[i].getElementsByClassName("iban-edit-no")[0];
      bv = b ? String(b.value || "").replace(/^\s+|\s+$/g, "") : "";
      hv = h ? String(h.value || "").replace(/^\s+|\s+$/g, "") : "";
      nv = n ? String(n.value || "").replace(/^\s+|\s+$/g, "") : "";
      if (!nv) { continue; }
      out.push({ bank: bv, holder: hv, iban: nv });
    }
    return out;
  }

  function saveTvView() {
    var grsEl = byId("gold-round-step");
    var parsedStep = grsEl ? parseInt(grsEl.value, 10) : 5;
    var validStep = (parsedStep === 0 || parsedStep === 5 || parsedStep === 10) ? parsedStep : 5;
    var payload = {
      goldDisplayMode: byId("gold-mode").value,
      goldRoundStep: validStep,
      currencySectionHidden: byId("cur-section-hide").checked,
      tvNote: byId("tv-note-input").value,
      theme: byId("tv-theme-select") ? byId("tv-theme-select").value : "dark",
      showThemeSwitcher: byId("theme-switch-show") ? byId("theme-switch-show").checked : true,
      storePhone: byId("store-phone-input") ? byId("store-phone-input").value : DEFAULT_STORE_PHONE,
      storeAddress: byId("store-address-input") ? byId("store-address-input").value : DEFAULT_STORE_ADDRESS,
      storeMapUrl: byId("store-map-input") ? byId("store-map-input").value : DEFAULT_STORE_MAP_URL,
      whatsappEnabled: byId("wa-enable") ? byId("wa-enable").checked : true,
      whatsappNumber: byId("wa-number") ? byId("wa-number").value : "",
      whatsappMessage: byId("wa-message") ? byId("wa-message").value : "",
      ibanList: readIbanEditor()
    };
    dbWrite("update", "settings", payload, "Görünüm ve iletişim", function () {
      tvViewDirty = false;
      if (!state.settings) { state.settings = {}; }
      var k;
      for (k in payload) { if (payload.hasOwnProperty(k)) { state.settings[k] = payload[k]; } }
      cacheAdminSettings();
      logOp("tv.gorunum", payload.goldDisplayMode);
      toast("Görünüm ve iletişim ayarları kaydedildi - ekrana anında yansıdı");
    });
  }

  /* ---------- REKLAMLAR ---------- */
  function renderAds() {
    var tbl = byId("ads-table");
    if (!tbl) { return; }
    var html = "<tr><th>Başlık</th><th>Açıklama</th><th>Süre</th><th>Durum</th><th>İşlemler</th></tr>";
    var id, a;
    for (id in state.ads) {
      if (!state.ads.hasOwnProperty(id)) { continue; }
      a = state.ads[id];
      if (!a) { continue; }
      html += "<tr>" +
        "<td>" + escapeHtml(a.title) + "</td>" +
        "<td>" + escapeHtml(a.description) + "</td>" +
        "<td>" + (a.durationSec || 10) + " sn</td>" +
        "<td>" + (a.active === false ? "PASIF" : "AKTIF") + "</td>" +
        "<td>" +
        "<button type='button' class='btn-x' data-aid='" + escapeHtml(id) + "' data-aact='toggle'>" +
        (a.active === false ? "AKTİF YAP" : "PASİF YAP") + "</button> " +
        "<button type='button' class='btn-x btn-danger' data-aid='" + escapeHtml(id) + "' data-aact='del'>SIL</button>" +
        "</td></tr>";
    }
    tbl.innerHTML = html + (String(html).indexOf("data-aid") === -1 ?
      "<tr><td colspan='5' class='muted'>Reklam yok - TV varsayilan tasarimi gosterir.</td></tr>" : "");
    tbl.onclick = function (ev) {
      ev = ev || window.event;
      var el = ev ? (ev.target || ev.srcElement) : null;
      while (el && el !== this && !(el.getAttribute && el.getAttribute("data-aact"))) { el = el.parentNode; }
      if (!el || el === this || el.disabled) { return; }
      var aid = el.getAttribute("data-aid");
      var act = el.getAttribute("data-aact");
      var adRec = state.ads[aid] || {};
      var adTitle = adRec.title || aid;
      if (act === "toggle") {
        var nv = adRec.active === false;
        dbWrite("update", "advertisements/" + aid, { active: nv }, "Reklam durumu", function () {
          adRec.active = nv; renderAds(); renderOverview();
          try { AppDb.update("settings", { adsUpdatedAt: Date.now() }); } catch (e) {}
          logOp("reklam.durum", adTitle);
        });
      } else if (act === "del") {
        openConfirmModal(
          "Reklam\u0131 Sil",
          "'" + adTitle + "' reklam\u0131 silinsin mi?",
          "EVET, S\u0130L",
          true,
          function () {
            dbWrite("remove", "advertisements/" + aid, null, "Reklam silme", function () {
              delete state.ads[aid]; renderAds(); renderOverview();
              try { AppDb.update("settings", { adsUpdatedAt: Date.now() }); } catch (e) {}
              logOp("reklam.sil", adTitle);
            });
          }
        );
      }
    };
  }

  function addAd() {
    var titleEl = byId("ad-title"), descEl = byId("ad-desc"), imgEl = byId("ad-img"), durEl = byId("ad-dur");
    var title = titleEl ? titleEl.value : "";
    var desc = descEl ? descEl.value : "";
    var img = imgEl ? imgEl.value : "";
    var dur = PriceValidator.toNumber(durEl ? durEl.value : "");
    if (!title && !img) { toast("Başlık veya görsel gerekli"); return; }
    var adRec = {
      title: title,
      description: desc,
      imageUrl: img,
      durationSec: isFinite(dur) && dur >= 3 && dur <= 120 ? dur : 10,
      active: true,
      order: nextOrder(state.ads),
      createdAt: Date.now()
    };
    dbWrite("push", "advertisements", adRec, "Reklam ekleme", function (res) {
      if (!state.ads) { state.ads = {}; }
      if (res && res.name) {
        state.ads[res.name] = adRec;
        renderAds(); renderOverview();
      } else {
        loadAdsOnce();
      }
      try { AppDb.update("settings", { adsUpdatedAt: Date.now() }); } catch (e) {}
      logOp("reklam.ekle", title);
      toast("Reklam eklendi");
      if (titleEl) { titleEl.value = ""; }
      if (descEl) { descEl.value = ""; }
      if (imgEl) { imgEl.value = ""; }
      if (durEl) { durEl.value = ""; }
      uploadStatus("ad-upload-status", "");
    });
  }

  /* ---------- BRANDIN ---------- */
  function syncBrandingUi() {
    var n = byId("brand-name-input");
    var l = byId("brand-logo-input");
    if (n && document.activeElement !== n) { n.value = state.branding.name || ""; }
    if (l && document.activeElement !== l) { l.value = state.branding.logoUrl || ""; }
  }
  function saveBranding() {
    var nEl = byId("brand-name-input"), lEl = byId("brand-logo-input");
    var nextName = nEl ? nEl.value : "";
    var nextLogo = lEl ? lEl.value : "";
    dbWrite("update", "branding", {
      name: nextName,
      logoUrl: nextLogo
    }, "Marka ayarlari", function () {
      if (!state.branding) { state.branding = {}; }
      state.branding.name = nextName;
      state.branding.logoUrl = nextLogo;
      try { AppDb.update("settings", { brandingUpdatedAt: Date.now() }); } catch (e) {}
      logOp("marka.ayar", nextName);
      toast("Marka ayarları kaydedildi");
      uploadStatus("logo-upload-status", "");
    });
  }

  /* ---------- BAGLANTI DURUMU ---------- */
  function renderConn() {
    var el = byId("conn-box");
    if (!el) { return; }
    var activeDc = (fallbackAdminMgr && fallbackAdminMgr.getDataCenter)
      ? resolveUiDataCenter(fallbackAdminMgr.getDataCenter())
      : resolveUiDataCenter(state.settings && state.settings.priceDataCenter);
    var info = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
      ? FallbackManager.getDataCenterInfo(activeDc)
      : { label: activeDc };
    var activeProv = (fallbackAdminMgr && fallbackAdminMgr.getActiveProvider) ? fallbackAdminMgr.getActiveProvider() : activeDc;
    var provInfo = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
      ? FallbackManager.getDataCenterInfo(activeProv)
      : { label: activeProv };
    var sockState = fallbackAdminMgr ? fallbackAdminMgr.getSocketState() : "disconnected";
    var fresh = PriceFormatter.freshnessInfo(state.market && state.market.updatedAt, Date.now(),
      (window.APP_CONFIG && window.APP_CONFIG.staleLimitMs) || 180000);
    var stateTxt = sockState === "connected" ? "Bağlı (Canlı akış)"
      : (sockState === "connecting" ? "Bağlanıyor..." : (fresh.fresh ? "Güncel (Firebase)" : "Beklemede"));
    var stateColor = (sockState === "connected" || fresh.fresh) ? "#1e9e5a" : "#c0392b";
    var marketTime = state.market && (state.market.marketTime || state.market.updatedAt);
    var lastErr = (fallbackAdminMgr && fallbackAdminMgr.getLastError) ? fallbackAdminMgr.getLastError() : "";
    var failoverTxt = (activeProv && activeProv !== activeDc)
      ? (" <span style='color:#155a8a'>(Otomatik yedek: " + escapeHtml(provInfo.label) + ")</span>")
      : "";
    var onsRes = (window.PriceEngine && state.market && (state.market.hasBuy || state.market.onsBuy))
      ? PriceEngine.calcOns(state.market, state.adjustments || {})
      : { buy: null, sell: null };
    var onsTxt = (onsRes.buy !== null) ? (PriceFormatter.formatUSD(onsRes.buy) + " / " + PriceFormatter.formatUSD(onsRes.sell)) : "-";
    el.innerHTML =
      "Seçili Veri Merkezi: <b>" + escapeHtml(info.label) + "</b>" + failoverTxt + "<br>" +
      "Bağlantı Durumu: <b style='color:" + stateColor + "'>" + escapeHtml(stateTxt) + "</b><br>" +
      "Fiyat Tazeliği: <b>" + escapeHtml(fresh.label) + "</b> (" + (fresh.fresh ? "Güncel" : "Bayat") + ")<br>" +
      "Son Güncelleme: <b>" + escapeHtml(marketTime ? PriceFormatter.formatDateTime(marketTime) : "-") + "</b><br>" +
      "HAS: <b>" + escapeHtml(fmt(state.market.hasBuy) + " / " + fmt(state.market.hasSell)) + "</b> &middot; " +
      "USD: <b>" + escapeHtml(fmt(state.market.usdBuy) + " / " + fmt(state.market.usdSell)) + "</b> &middot; " +
      "EUR: <b>" + escapeHtml(fmt(state.market.eurBuy) + " / " + fmt(state.market.eurSell)) + "</b> &middot; " +
      "ONS: <b>" + escapeHtml(onsTxt) + "</b>" +
      (lastErr ? ("<br><b style='color:#b3261e'>Son Hata: " + escapeHtml(lastErr) + "</b>") : "");
  }

  function renderAccountInfo() {
    var box = byId("account-info-box");
    if (!box) { return; }
    var me = state.me;
    if (!me) { box.innerHTML = "Oturum bilgisi yükleniyor..."; return; }
    var email = (me.password && me.password.email) ? me.password.email : (me.email || "-");
    box.innerHTML =
      "Giriş yapan hesap: <b>" + escapeHtml(email) + "</b><br>" +
      "Kimlik doğrulama: <b>Firebase E-posta / Şifre</b><br>" +
      "Kullanıcı UID: <code>" + escapeHtml(me.uid || "-") + "</code><br>" +
      "Yazma yetkisi: <b style='color:#1e9e5a'>Aktif</b>";
  }

  /* ---------- KURULUM ---------- */
  function runSeed() {
    /* products alt dendesi yoksa baslangic degerlerini yazar.
       Not: admins/rootAdminUid ilk kez Firebase Console'dan yazilmali
       (kural dongusu nedeniyle). Console'da admins: {rootAdminUid: "UID"} ekleyin. */
    var hasProducts = false, k;
    for (k in state.products) {
      if (state.products.hasOwnProperty(k) && state.products[k]) { hasProducts = true; break; }
    }
    if (hasProducts) { toast("Urunler zaten var - onyukleme atlandi"); return; }
    openConfirmModal(
      "Ba\u015flang\u0131\u00e7 \u00dcr\u00fcnleri",
      "Ba\u015flang\u0131\u00e7 \u00fcr\u00fcnleri eklensin mi?",
      "EVET, Y\u00dcKLE",
      false,
      function () {
        var i, writes = [], now = Date.now();
        /* Her urun tek tek set ile yazilir (sirali ve guvenli) */
        for (i = 0; i < INITIAL_PRODUCTS.length; i++) {
          writes.push(["set", "products/seed" + (i + 1 < 10 ? "0" + (i + 1) : (i + 1)), {
            name: INITIAL_PRODUCTS[i][0],
            buyMultiplier: INITIAL_PRODUCTS[i][1],
            sellMultiplier: INITIAL_PRODUCTS[i][2],
            active: true, tvVisible: true, archived: false,
            order: i + 1, createdAt: now, updatedAt: now
          }]);
        }
        writes.push(["update", "settings", {
          goldReference: "has_buy",
          goldDisplayMode: "both",
          currencyDisplayMode: "both",
          usdShowMode: "both",
          eurShowMode: "both",
          showUsd: true,
          showEur: true
        }]);
        dbWriteMany("Baslangic verileri", writes, function () {
          logOp("kurulum.onyukleme", INITIAL_PRODUCTS.length + " urun");
          toast("Baslangic verileri yuklendi");
        });
      }
    );
  }

  /* ---------- LOGS ---------- */
  function renderLogs() {
    var tbl = byId("logs-table");
    if (!tbl) { return; }
    var arr = [], id;
    for (id in state.logs) {
      if (state.logs.hasOwnProperty(id) && state.logs[id]) { arr.push(state.logs[id]); }
    }
    arr.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    var html = "<tr><th>Zaman</th><th>İşlem</th><th>Detay</th><th>Kullanıcı</th></tr>";
    var i, r;
    for (i = 0; i < Math.min(arr.length, 30); i++) {
      r = arr[i];
      html += "<tr><td>" + escapeHtml(r.at ? PriceFormatter.formatDateTime(r.at) : "-") + "</td><td>" +
        escapeHtml(r.action || "") + "</td><td>" + escapeHtml(r.detail || "") + "</td><td>" +
        escapeHtml(String(r.by || "").substring(0, 12)) + "</td></tr>";
    }
    tbl.innerHTML = html + (arr.length === 0 ? "<tr><td colspan='4' class='muted'>Kayit yok</td></tr>" : "");
  }

  /* ---------- KULLANICI EKRANI TASARIM YONETIMI (TALIMAT bolum 4-5) ----------
   * Tasarımlar ThemeRegistry'den gelir (genisletilebilir; yeni tasarım =
   * yeni kayıt). Yayınlama = settings.activeUserTheme yazma; bu yolu
   * Firebase kurallari yalnizca rootAdminUid'e aciktir (bolum 13).
   * Onizleme tv.html?uiTheme=<id>&uiPreview=1 ile ACILIR; Firebase'e
   * hicbir sey yazilmaz, yayinlanan tasarim degismez. */
  var themesBuilt = false;
  var previewThemeId = null;
  var publishingTheme = false;

  function setThemeStatus(msg, isErr) {
    var el = byId("theme-publish-status");
    if (!el) { return; }
    if (!msg) { el.style.display = "none"; el.innerHTML = ""; return; }
    el.style.display = "block";
    el.style.borderColor = isErr ? "#c93b2b" : "#2e6e3e";
    el.style.color = isErr ? "#9e1c14" : "#1e4228";
    el.style.background = isErr ? "#fff4f3" : "#eef6f0";
    el.innerHTML = escapeHtml(msg);
  }

  function setThemeButtonsDisabled(disabled) {
    var box = byId("theme-cards");
    if (box) {
      var btns = box.getElementsByTagName("button"), i, btn;
      for (i = 0; i < btns.length; i++) {
        btn = btns[i];
        if (btn && btn.getAttribute && btn.getAttribute("data-tact") === "publish") {
          btn.disabled = !!disabled;
        }
      }
    }
    var pubP = byId("btn-theme-publish-preview");
    if (pubP) { pubP.disabled = !!disabled; }
    var rev = byId("btn-theme-revert");
    if (rev) { rev.disabled = !!disabled; }
  }

  function uiThemeList() {
    if (window.ThemeRegistry && ThemeRegistry.all().length) { return ThemeRegistry.all(); }
    /* Guvenli yedek: registry yuklenmezse mevcut iki tasarim gorunsun. */
    return [
      { id: "theme-1", name: "Klasik Koyu Alt\u0131n", desc: "Mevcut kullan\u0131c\u0131 ekran\u0131.", rootId: "tv-dashboard" },
      { id: "theme-2", name: "Premium Ye\u015fil", desc: "Ye\u015fil/krem modern ekran.", rootId: "theme2-root" }
    ];
  }
  function activeUiTheme() {
    var t = state.settings && state.settings.activeUserTheme;
    var i, ok = false, list = uiThemeList();
    for (i = 0; i < list.length; i++) { if (list[i].id === t) { ok = true; } }
    return ok ? t : "theme-1";
  }
  function themeName(id) {
    var i, list = uiThemeList();
    for (i = 0; i < list.length; i++) { if (list[i].id === id) { return list[i].name; } }
    return id;
  }

  function renderThemesSection() {
    var box = byId("theme-cards");
    if (!box) { return; }
    if (!themesBuilt) {
      var list = uiThemeList(), html = "", i;
      for (i = 0; i < list.length; i++) {
        html += "<div class='theme-card' data-tid='" + escapeHtml(list[i].id) + "'>" +
          "<div class='theme-thumb'><iframe src='tv.html?uiTheme=" + encodeURIComponent(list[i].id) + "&uiThumb=1' scrolling='no' frameborder='0' title='" + escapeHtml(list[i].name) + " kucuk onizleme'></iframe></div>" +
          "<div class='theme-card-body'>" +
          "<div class='theme-card-title'><span class='tname'>" + escapeHtml(list[i].name) + "</span>" +
          "<span class='theme-badge' data-role='badge' style='display:none'>AKT\u0130F YAYIN</span></div>" +
          "<div class='theme-card-desc'>" + escapeHtml(list[i].desc) + "</div>" +
          "<div class='theme-card-actions'>" +
          "<button class='btn-x' type='button' data-tact='preview' data-tid='" + escapeHtml(list[i].id) + "'>&#214;NİZLE</button> " +
          "<button class='btn-x theme-publish-btn' type='button' data-tact='publish' data-tid='" + escapeHtml(list[i].id) + "'>SE\u00c7 VE YAYINLA</button>" +
          "</div></div></div>";
      }
      box.innerHTML = html;
      box.onclick = handleThemeCardClick;
      themesBuilt = true;
    }
    updateThemeCardsState();
  }

  function updateThemeCards() {
    var box = byId("theme-cards");
    if (!box || !themesBuilt) { return; }
    var active = activeUiTheme();
    var cards = box.childNodes, i, card, tid, badge, pub;
    for (i = 0; i < cards.length; i++) {
      card = cards[i];
      if (!card || !card.getAttribute) { continue; }
      tid = card.getAttribute("data-tid");
      badge = card.querySelector ? card.querySelector("[data-role=badge]") : null;
      pub = card.querySelector ? card.querySelector("[data-tact=publish]") : null;
      if (badge) { badge.style.display = tid === active ? "inline-block" : "none"; }
      if (card.setAttribute) { card.setAttribute("data-active", tid === active ? "1" : "0"); }
      if (pub) {
        pub.disabled = (tid === active);
        pub.innerHTML = tid === active ? "YAYINDA" : "SE\u00c7 VE YAYINLA";
      }
    }
    /* Eski tasarıma dönüş: yayınlanmadan önceki tasarım kayıtlıysa göster */
    var wrap = byId("theme-revert-wrap"), info = byId("theme-revert-info");
    var prev = state.settings && state.settings.prevUserTheme;
    var prevOk = false, j, list = uiThemeList();
    for (j = 0; j < list.length; j++) { if (list[j].id === prev) { prevOk = true; } }
    if (wrap) { wrap.style.display = (prevOk && prev !== active) ? "block" : "none"; }
    if (info && prevOk) {
      info.innerHTML = " \u00b7 Son yay\u0131n: " + escapeHtml(themeName(prev)) +
        " (" + (state.settings.activeUserThemeUpdatedAt ?
          PriceFormatter.formatDateTime(state.settings.activeUserThemeUpdatedAt) : "-") + ")";
    }
  }
  function updateThemeCardsState() { try { updateThemeCards(); } catch (e) {} }

  function handleThemeCardClick(ev) {
    ev = ev || window.event;
    var el = ev ? (ev.target || ev.srcElement) : null;
    while (el && el !== this && !(el.getAttribute && el.getAttribute("data-tact"))) { el = el.parentNode; }
    if (!el || el === this || el.disabled) { return; }
    var act = el.getAttribute("data-tact");
    var tid = el.getAttribute("data-tid");
    if (act === "preview") { openThemePreview(tid); }
    else if (act === "publish") { publishTheme(tid); }
  }

  function openThemePreview(id) {
    previewThemeId = id;
    var wrap = byId("theme-preview-wrap");
    if (!wrap) { return; }
    wrap.style.display = "block";
    var nm = byId("theme-preview-name");
    if (nm) { nm.innerHTML = escapeHtml(themeName(id)) + " <span class='muted'>(" + escapeHtml(id) + ")</span>"; }
    var frame = byId("theme-preview-frame");
    if (frame) { frame.src = "tv.html?uiTheme=" + encodeURIComponent(id) + "&uiPreview=1"; }
    setPreviewDevice("desktop");
    try { wrap.scrollIntoView(); } catch (e) {}
  }

  function setPreviewDevice(dev) {
    var stage = byId("theme-preview-stage");
    if (stage) { stage.className = "dev-" + dev; }
    var btns = document.getElementsByClassName("theme-dev-btns");
    var i, kids, j;
    if (btns.length) {
      kids = btns[0].getElementsByTagName("button");
      for (j = 0; j < kids.length; j++) {
        kids[j].className = (kids[j].getAttribute("data-dev") === dev) ? "btn-x dev-on" : "btn-x";
      }
    }
  }

  function publishTheme(id) {
    if (!id || publishingTheme) { return; }
    var active = activeUiTheme();
    if (id === active) {
      setThemeStatus("Bu tasar\u0131m zaten yay\u0131nda.", false);
      toast("Bu tasar\u0131m zaten yay\u0131nda.");
      return;
    }
    var ts = Date.now();
    publishingTheme = true;
    setThemeButtonsDisabled(true);
    setThemeStatus('"' + themeName(id) + '" yay\u0131nlan\u0131yor...', false);
    AppDb.update("settings", {
      prevUserTheme: active,
      activeUserTheme: id,
      activeUserThemeUpdatedAt: ts
    }, function (err) {
      publishingTheme = false;
      setThemeButtonsDisabled(false);
      if (err) {
        var em = "Yay\u0131nlanamad\u0131: " + writeErrorMessage(err);
        setThemeStatus(em, true);
        updateThemeCardsState();
        toast(em);
        return;
      }
      /* Iyimser yerel guncelleme: 5 sn'lik poll beklenmez */
      if (!state.settings) { state.settings = {}; }
      state.settings.prevUserTheme = active;
      state.settings.activeUserTheme = id;
      state.settings.activeUserThemeUpdatedAt = ts;
      try { cacheAdminSettings(); } catch (e) {}
      updateThemeCardsState();
      var wrap = byId("theme-preview-wrap");
      if (wrap && wrap.style.display !== "none") {
        wrap.style.display = "none";
        var frame = byId("theme-preview-frame");
        if (frame) { frame.src = "about:blank"; }
        previewThemeId = null;
      }
      logOp("tasarim.yayinla", id + " (onceki: " + active + ")");
      setThemeStatus('"' + themeName(id) + '" yay\u0131nland\u0131 \u2014 t\u00fcm ekranlar yeni tasar\u0131ma ge\u00e7ti.', false);
      toast("Yay\u0131nland\u0131 \u2014 a\u00e7\u0131k ekranlar sayfa yenilemeden yeni tasar\u0131ma ge\u00e7ti");
    });
  }

  function bindThemeSection() {
    var devBtns = document.getElementsByClassName("theme-dev-btns");
    if (devBtns.length) {
      devBtns[0].onclick = function (ev) {
        ev = ev || window.event;
        var el = ev ? (ev.target || ev.srcElement) : null;
        while (el && el !== this && !(el.getAttribute && el.getAttribute("data-dev"))) { el = el.parentNode; }
        if (!el || el === this || el.disabled) { return; }
        var dev = el.getAttribute("data-dev");
        if (dev) { setPreviewDevice(dev); }
      };
    }
    var close = byId("btn-theme-preview-close");
    if (close) {
      close.onclick = function () {
        var wrap = byId("theme-preview-wrap");
        if (wrap) { wrap.style.display = "none"; }
        var frame = byId("theme-preview-frame");
        if (frame) { frame.src = "about:blank"; }
        previewThemeId = null;
      };
    }
    var pubP = byId("btn-theme-publish-preview");
    if (pubP) { pubP.onclick = function () { if (previewThemeId) { publishTheme(previewThemeId); } }; }
    var rev = byId("btn-theme-revert");
    if (rev) {
      rev.onclick = function () {
        var prev = state.settings && state.settings.prevUserTheme;
        if (prev) { publishTheme(prev); }
      };
    }
  }

  /* ---------- VERI MERKEZI SECIMI (1 - 2 - 3 - 4) ---------- */
  var dcUserDirty = false;

  function resolveUiDataCenter(val) {
    if (!val || val === "harem" || val === "0") { return "altin_app"; }
    return (typeof FallbackManager !== "undefined" && FallbackManager.normalizeDataCenter)
      ? FallbackManager.normalizeDataCenter(val)
      : val;
  }

  function getSelectedDcRadio() {
    var radios = document.getElementsByName("priceDataCenter");
    var i;
    for (i = 0; i < radios.length; i++) {
      if (radios[i].checked) { return radios[i].value; }
    }
    return "altin_app";
  }

  function updateDcCardHighlight(selectedId) {
    var ids = ["altin_app", "canlidoviz", "anlik_altin", "elazig_sarrafiye"];
    var i, opt;
    for (i = 0; i < ids.length; i++) {
      opt = byId("dc-opt-" + ids[i]);
      if (opt) {
        opt.className = (ids[i] === selectedId) ? "dc-option dc-selected" : "dc-option";
      }
    }
    var wrap = byId("dc-interval-wrap");
    if (wrap) {
      wrap.style.display = (selectedId === "canlidoviz") ? "block" : "none";
    }
  }

  function syncDataCenterUi(force) {
    var savedDc = resolveUiDataCenter(state.settings && state.settings.priceDataCenter);
    var savedInt = Math.max(5, Math.min(3600, parseInt(state.settings && state.settings.canlidovizIntervalSec, 10) || 60));

    if (!dcUserDirty || force) {
      var radio = byId("dc-radio-" + savedDc);
      if (radio) { radio.checked = true; }
      updateDcCardHighlight(savedDc);
      var intEl = byId("dc-interval-input");
      if (intEl && document.activeElement !== intEl) { intEl.value = String(savedInt); }
    }
    renderDataCenterStatus();
  }

  function renderDataCenterStatus() {
    var box = byId("dc-status-box");
    if (!box) { return; }
    var activeDc = (fallbackAdminMgr && fallbackAdminMgr.getDataCenter)
      ? resolveUiDataCenter(fallbackAdminMgr.getDataCenter())
      : resolveUiDataCenter(state.settings && state.settings.priceDataCenter);
    var savedDc = resolveUiDataCenter(state.settings && state.settings.priceDataCenter);
    var selectedRadioDc = getSelectedDcRadio();
    var info = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
      ? FallbackManager.getDataCenterInfo(activeDc)
      : { label: activeDc, type: "websocket" };
    var sockState = fallbackAdminMgr ? fallbackAdminMgr.getSocketState() : "-";
    var activeSrc = fallbackAdminMgr ? fallbackAdminMgr.getActiveSource() : "-";
    var connLabel = activeSrc === "cloud"
      ? "Bulut servisi aktif"
      : (sockState === "connected" ? "Bağlı (Tarayıcı akışı)"
        : (sockState === "connecting" ? "Bağlanıyor..." : "Beklemede / Kapalı"));
    var marketTime = state.market && (state.market.marketTime || state.market.updatedAt);
    var freqLine = activeDc === "canlidoviz"
      ? (" &middot; Güncelleme sıklığı: <b>" + (parseInt(state.settings && state.settings.canlidovizIntervalSec, 10) || 60) + " sn</b>")
      : "";
    var unsavedHint = (dcUserDirty && selectedRadioDc !== savedDc)
      ? "<br><span style='color:#d68910'><b>Kaydedilmemiş seçim</b> — tüm cihazlara uygulamak için UYGULA VE KAYDET'e basın.</span>"
      : "";
    var lastErr = (fallbackAdminMgr && fallbackAdminMgr.getLastError) ? fallbackAdminMgr.getLastError() : "";
    var errLine = lastErr
      ? ("<br><span style='color:#b3261e'><b>Hata:</b> " + escapeHtml(lastErr) + "</span>")
      : "";
    var activeProv = (fallbackAdminMgr && fallbackAdminMgr.getActiveProvider) ? fallbackAdminMgr.getActiveProvider() : activeDc;
    var failoverHint = "";
    if (activeProv && activeProv !== activeDc) {
      var fpInfo = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
        ? FallbackManager.getDataCenterInfo(activeProv)
        : { label: activeProv };
      failoverHint = " <span style='color:#155a8a'>(Otomatik yedek aktif: " + escapeHtml(fpInfo.label) + ")</span>";
    }

    var saveErrLine = state.dcSaveErr
      ? ("<br><span style='color:#b3261e'><b>Kaydetme Hatası:</b> " + escapeHtml(state.dcSaveErr) + "</span>")
      : "";
    box.innerHTML =
      "Aktif Veri Merkezi: <b>" + escapeHtml(info.label) + "</b>" + failoverHint + freqLine + "<br>" +
      "Durum: <b>" + escapeHtml(connLabel) + "</b> &middot; Son güncelleme: <b>" +
      escapeHtml(marketTime ? PriceFormatter.formatDateTime(marketTime) : "-") + "</b><br>" +
      "HAS: <b>" + escapeHtml(fmt(state.market.hasBuy) + " / " + fmt(state.market.hasSell)) + "</b> &middot; " +
      "USD: <b>" + escapeHtml(fmt(state.market.usdBuy) + " / " + fmt(state.market.usdSell)) + "</b> &middot; " +
      "EUR: <b>" + escapeHtml(fmt(state.market.eurBuy) + " / " + fmt(state.market.eurSell)) + "</b>" +
      unsavedHint + errLine + saveErrLine;
  }

  function saveDataCenterSettings() {
    var selectedDc = getSelectedDcRadio();
    var intEl = byId("dc-interval-input");
    var rawInt = parseInt(intEl ? intEl.value : "60", 10);
    var validInt = (isFinite(rawInt) && rawInt >= 5) ? Math.min(3600, rawInt) : 60;
    if (intEl) { intEl.value = String(validInt); }

    var info = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
      ? FallbackManager.getDataCenterInfo(selectedDc)
      : { label: selectedDc };

    lastFbSyncAt = 0; /* Yeni veri merkezinden gelen ilk fiyat Firebase'e hemen yazilsin */
    if (fallbackAdminMgr) {
      fallbackAdminMgr.setDataCenter(selectedDc, {
        pollIntervalSec: validInt,
        forceTakeover: true
      });
    }
    renderDataCenterStatus();

    state.dcSaveErr = null;
    dbWrite("update", "settings", {
      priceDataCenter: selectedDc,
      canlidovizIntervalSec: validInt
    }, "Veri merkezi ayari", function () {
      dcUserDirty = false;
      state.dcSaveErr = null;
      if (!state.settings) { state.settings = {}; }
      state.settings.priceDataCenter = selectedDc;
      state.settings.canlidovizIntervalSec = validInt;
      cacheAdminSettings();
      syncDataCenterUi(true);
      renderOverview();
      renderMarket();
      logOp("verimerkezi.degistir", info.label + (selectedDc === "canlidoviz" ? (" (" + validInt + " sn)") : ""));
      toast("Veri merkezi değiştirildi: " + info.label);
    }, function (err) {
      state.dcSaveErr = writeErrorMessage(err);
      renderDataCenterStatus();
    });
  }

  function triggerDataCenterFetchNow() {
    if (!fallbackAdminMgr) { toast("Veri yöneticisi hazır değil"); return; }
    var selectedDc = getSelectedDcRadio();
    var intEl = byId("dc-interval-input");
    var rawInt = parseInt(intEl ? intEl.value : "60", 10);
    var validInt = (isFinite(rawInt) && rawInt >= 5) ? Math.min(3600, rawInt) : 60;
    if (intEl) { intEl.value = String(validInt); }
    var info = (typeof FallbackManager !== "undefined" && FallbackManager.getDataCenterInfo)
      ? FallbackManager.getDataCenterInfo(selectedDc)
      : { label: selectedDc };
    lastFbSyncAt = 0;
    fallbackAdminMgr.setDataCenter(selectedDc, {
      pollIntervalSec: validInt,
      forceTakeover: true
    });
    fallbackAdminMgr.triggerFetchNow();
    renderDataCenterStatus();
    toast(info.label + " kaynağından anlık veri isteniyor...");
  }

  function bindDataCenterSection() {
    var radios = document.getElementsByName("priceDataCenter");
    var i;
    for (i = 0; i < radios.length; i++) {
      radios[i].onchange = function () {
        dcUserDirty = true;
        updateDcCardHighlight(this.value);
        saveDataCenterSettings();
      };
    }
    var btnSave = byId("btn-save-datacenter");
    if (btnSave) { btnSave.onclick = saveDataCenterSettings; }
    var btnFetch = byId("btn-fetch-datacenter");
    if (btnFetch) { btnFetch.onclick = triggerDataCenterFetchNow; }
  }

  /* ---------- MENU & HIZLI GECIS ---------- */
  function openSection(secId) {
    if (!secId) { return; }
    var secs = document.getElementsByClassName("section");
    var items = document.getElementsByClassName("menu-item");
    var j;
    for (j = 0; j < secs.length; j++) { secs[j].style.display = "none"; }
    var sec = byId(secId);
    if (sec) { sec.style.display = "block"; }
    for (j = 0; j < items.length; j++) {
      items[j].className = (items[j].getAttribute("data-section") === secId)
        ? "menu-item active" : "menu-item";
    }
    if (secId === "sec-themes") { try { renderThemesSection(); } catch (e) {} }
    if (secId === "sec-datacenter") { try { syncDataCenterUi(false); } catch (e) {} }
    if (secId === "sec-conn") { try { renderConn(); } catch (e) {} }
    if (secId === "sec-users") { try { renderAccountInfo(); } catch (e) {} }
    if (secId === "sec-ads" && !adsLoaded) { try { loadAdsOnce(); } catch (e) {} }
    if (secId === "sec-branding" && !brandingLoaded) { try { loadBrandingOnce(); } catch (e) {} }
    if (secId === "sec-logs") { try { ensureLogsLoaded(); } catch (e) {} }
    try { window.scrollTo(0, 0); } catch (e) {}
  }

  function setupMenu() {
    var items = document.getElementsByClassName("menu-item");
    var i;
    for (i = 0; i < items.length; i++) {
      items[i].onclick = function () {
        openSection(this.getAttribute("data-section"));
      };
    }
    var jumps = document.getElementsByClassName("quick-btn");
    for (i = 0; i < jumps.length; i++) {
      jumps[i].onclick = function () {
        openSection(this.getAttribute("data-jump"));
      };
    }
  }

  function bindEditModalEvents() {
    var eSave = byId("edit-save"), eCancel = byId("edit-cancel"), eModal = byId("edit-modal");
    if (eSave) { eSave.onclick = saveEdit; }
    if (eCancel) { eCancel.onclick = closeEdit; }
    if (eModal) { eModal.onclick = function (ev) { if (ev && ev.target === eModal) { closeEdit(); } }; }
    var editInputs = ["edit-name", "edit-buy", "edit-sell"];
    var idx, el;
    for (idx = 0; idx < editInputs.length; idx++) {
      el = byId(editInputs[idx]);
      if (!el) { continue; }
      el.oninput = renderEditPreview;
      el.onkeydown = function (ev) {
        if (ev && (ev.keyCode === 13 || ev.key === "Enter")) {
          try { ev.preventDefault(); } catch (e) {}
          saveEdit();
        } else if (ev && (ev.keyCode === 27 || ev.key === "Escape")) {
          closeEdit();
        }
      };
    }
  }

  /* ---------- ONAY MODALI (window.confirm yerine Mobil/PWA uyumlu) ---------- */
  var pendingConfirmCb = null;
  function openConfirmModal(title, msg, okLabel, isDanger, onConfirm) {
    var m = byId("confirm-modal");
    var t = byId("confirm-title"), mg = byId("confirm-msg"), ok = byId("confirm-ok");
    if (!m || !ok) {
      if (typeof onConfirm === "function") { onConfirm(); }
      return;
    }
    pendingConfirmCb = typeof onConfirm === "function" ? onConfirm : null;
    if (t) { t.innerHTML = escapeHtml(title || "Onay"); }
    if (mg) { mg.innerHTML = escapeHtml(msg || ""); }
    ok.innerHTML = escapeHtml(okLabel || "ONAYLA");
    ok.className = isDanger ? "btn btn-danger" : "btn";
    m.style.display = "flex";
    try { ok.focus(); } catch (e) {}
  }
  function closeConfirmModal() {
    pendingConfirmCb = null;
    var m = byId("confirm-modal");
    if (m) { m.style.display = "none"; }
  }
  function bindConfirmModalEvents() {
    var m = byId("confirm-modal"), ok = byId("confirm-ok"), cancel = byId("confirm-cancel");
    if (ok) {
      ok.onclick = function () {
        var cb = pendingConfirmCb;
        closeConfirmModal();
        if (cb) { try { cb(); } catch (e) { toast("İşlem hatası: " + e.message); } }
      };
    }
    if (cancel) { cancel.onclick = closeConfirmModal; }
    if (m) {
      m.onclick = function (ev) {
        ev = ev || window.event;
        var target = ev ? (ev.target || ev.srcElement) : null;
        if (target === m) { closeConfirmModal(); }
      };
    }
    if (document.addEventListener) {
      document.addEventListener("keydown", function (ev) {
        if (ev && (ev.keyCode === 27 || ev.key === "Escape") && pendingConfirmCb) {
          closeConfirmModal();
        }
      });
    }
  }

  function bindAllControls() {
    var btnLogout = byId("btn-logout");
    if (btnLogout) {
      btnLogout.onclick = function () {
        /* PostHog oturum kimligini sifirla: sonraki kullaniciya karismasin. */
        try { if (window.AppAnalytics) { window.AppAnalytics.reset(); } } catch (e) {}
        AppDb.logout(function () { window.location.href = "login.html"; });
      };
    }
    var btnAddProd = byId("btn-add-product");
    if (btnAddProd) { btnAddProd.onclick = addProduct; }
    var btnAddAd = byId("btn-add-ad");
    if (btnAddAd) { btnAddAd.onclick = addAd; }
    var btnSaveTv = byId("btn-save-tvview");
    if (btnSaveTv) { btnSaveTv.onclick = saveTvView; }
    var btnSaveBrand = byId("btn-save-branding");
    if (btnSaveBrand) { btnSaveBrand.onclick = saveBranding; }
    var btnUsersLogout = byId("btn-users-logout");
    if (btnUsersLogout) {
      btnUsersLogout.onclick = function () {
        try { if (window.AppAnalytics) { window.AppAnalytics.reset(); } } catch (e) {}
        AppDb.logout(function () { window.location.href = "login.html"; });
      };
    }
    var btnAddIban = byId("btn-add-iban");
    if (btnAddIban) {
      btnAddIban.onclick = function () {
        var box = byId("iban-editor-list");
        if (!box) { return; }
        tvViewDirty = true;
        var r = makeIbanRowEl({ bank: "", holder: "", iban: "" });
        box.appendChild(r);
        var firstInp = r.getElementsByTagName("input")[0];
        if (firstInp) { try { firstInp.focus(); } catch (e) {} }
      };
    }
    var tvDirtyIds = [
      "gold-mode", "gold-round-step", "cur-section-hide", "tv-note-input",
      "tv-theme-select", "theme-switch-show", "wa-enable", "wa-number", "wa-message",
      "store-phone-input", "store-address-input", "store-map-input"
    ];
    var tdIdx, tdEl;
    for (tdIdx = 0; tdIdx < tvDirtyIds.length; tdIdx++) {
      tdEl = byId(tvDirtyIds[tdIdx]);
      if (tdEl) {
        tdEl.oninput = function () { tvViewDirty = true; };
        tdEl.onchange = function () { tvViewDirty = true; };
      }
    }
    try { bindDataCenterSection(); } catch (e) {}
    var seedBtn = byId("btn-run-seed");
    if (seedBtn) { seedBtn.onclick = runSeed; }

    /* Gorsel yukleme baglayicilari (Storage yapilandirilmadiysa hata verir, cokmez) */
    try {
      bindUpload("btn-ad-upload", "ad-file", "ad-img", "ads", "ad-upload-status");
      bindUpload("btn-logo-upload", "brand-logo-file", "brand-logo-input", "branding", "logo-upload-status");
    } catch (e) {}

    var grBuy = byId("gr-buy"), grSell = byId("gr-sell");
    if (grBuy) { grBuy.onchange = function () { if (this.checked) { setGoldReference("has_buy"); } }; }
    if (grSell) { grSell.onchange = function () { if (this.checked) { setGoldReference("has_sell"); } }; }

    /* USD/EUR alanlari: acik KAYDET / SIFIRLA dugmeleri, yazarken canli onizleme ve Enter ile kaydet */
    function bindCurInput(id, isUsd) {
      var el = byId(id);
      if (!el) { return; }
      el.oninput = function () {
        if (isUsd) { usdDirty = true; } else { eurDirty = true; }
        renderCurPreviews();
      };
      el.onkeydown = function (ev) {
        if ((ev && (ev.keyCode === 13 || ev.key === "Enter"))) {
          try { ev.preventDefault(); } catch (e) {}
          if (isUsd) { saveUsd(); } else { saveEur(); }
        }
      };
    }
    bindCurInput("usd-buy-adj", true);
    bindCurInput("usd-sell-adj", true);
    bindCurInput("eur-buy-adj", false);
    bindCurInput("eur-sell-adj", false);
    var btnSaveUsd = byId("btn-save-usd"); if (btnSaveUsd) { btnSaveUsd.onclick = saveUsd; }
    var btnResetUsd = byId("btn-reset-usd"); if (btnResetUsd) { btnResetUsd.onclick = resetUsd; }
    var btnSaveEur = byId("btn-save-eur"); if (btnSaveEur) { btnSaveEur.onclick = saveEur; }
    var btnResetEur = byId("btn-reset-eur"); if (btnResetEur) { btnResetEur.onclick = resetEur; }
    var btnHasPlus = byId("has-offset-plus"); if (btnHasPlus) { btnHasPlus.onclick = function () { setHasOffsetSign("+"); }; }
    var btnHasMinus = byId("has-offset-minus"); if (btnHasMinus) { btnHasMinus.onclick = function () { setHasOffsetSign("-"); }; }
    var hasOffInput = byId("has-offset-amount");
    if (hasOffInput) {
      hasOffInput.oninput = function () {
        var v = String(hasOffInput.value || "").replace(/^\s+/, "");
        if (v.charAt(0) === "-") {
          hasOffsetSign = "-";
          updateHasOffsetSignBtns();
        }
        hasOffsetDirty = true;
        renderHasPreview();
      };
      hasOffInput.onkeydown = function (ev) {
        if (ev && (ev.keyCode === 13 || ev.key === "Enter")) {
          try { ev.preventDefault(); } catch (e) {}
          saveHasOffset();
        }
      };
    }
    var btnSaveHasOff = byId("btn-save-has-offset"); if (btnSaveHasOff) { btnSaveHasOff.onclick = saveHasOffset; }
    var btnResetHasOff = byId("btn-reset-has-offset"); if (btnResetHasOff) { btnResetHasOff.onclick = resetHasOffset; }
    var usdShow = byId("usd-show"); if (usdShow) { usdShow.onchange = saveUsd; }
    var usdMode = byId("usd-mode"); if (usdMode) { usdMode.onchange = saveUsd; }
    var eurShow = byId("eur-show"); if (eurShow) { eurShow.onchange = saveEur; }
    var eurMode = byId("eur-mode"); if (eurMode) { eurMode.onchange = saveEur; }
  }

  /* ---------- MAIN ---------- */
  function main() {
    try { setupMenu(); } catch (e) {}
    try { bindEditModalEvents(); } catch (e) {}
    try { bindConfirmModalEvents(); } catch (e) {}
    try { bindThemeSection(); } catch (e) {}
    try { bindAllControls(); } catch (e) {}
    renderAdminFromCache();
    requireAuth(function () {
      initAdminFallbackManager();
      try { subscribeAll(); } catch (e) { toast("Abonelik hatası: " + e.message); }

      /* Fallback manager: Cloud Run fiyatı taze ise Harem bağlantısı AÇILMAZ.
       * Yalnızca bulut fiyatı bayatlarsa kontrollü olarak başlar. */
      try {
        if (fallbackAdminMgr) {
          fallbackAdminMgr.startCheckLoop();
        }
      } catch (e) {}
      try {
        if (typeof window !== "undefined" && window.addEventListener) {
          window.addEventListener("beforeunload", function () {
            if (fallbackAdminMgr) { fallbackAdminMgr.destroy(); }
          });
          window.addEventListener("pagehide", function () {
            if (fallbackAdminMgr) { fallbackAdminMgr.destroy(); }
          });
        }
      } catch (e) {}
      /* Kurulum dugmesi yalnizca urun yoksa renderProducts icinde gosterilir */
    });
  }

  function bindAutoSave(id, fn) {
    var el = byId(id);
    if (el) {
      el.onblur = function () { try { fn(); } catch (e) {} };
    }
  }

  /* İstemci taraflı görsel seçimi: FileReader + canvas küçültme (Firebase Storage gerektirmez) */
  function uploadStatus(id, txt) {
    var el = byId(id);
    if (el) { el.innerHTML = escapeHtml(txt); }
  }
  function bindUpload(btnId, fileId, targetInputId, folder, statusId) {
    var btn = byId(btnId), file = byId(fileId);
    if (!btn || !file) { return; }
    btn.onclick = function () { try { file.click(); } catch (e) {} };
    file.onchange = function () {
      var f = file.files && file.files[0];
      if (!f) { return; }
      if (f.type && f.type.indexOf("image/") !== 0) {
        uploadStatus(statusId, "Hata");
        toast("Lütfen geçerli bir görsel dosyası seçin");
        return;
      }
      uploadStatus(statusId, "İşleniyor...");
      var maxDim = folder === "branding" ? 280 : 800;
      var reader = new FileReader();
      reader.onerror = function () {
        uploadStatus(statusId, "Hata");
        toast("Dosya okunamadı");
      };
      reader.onload = function (ev) {
        var img = new Image();
        img.onerror = function () {
          uploadStatus(statusId, "Hata");
          toast("Görsel yüklenemedi");
        };
        img.onload = function () {
          try {
            var w = img.width || 1, h = img.height || 1;
            var scale = Math.min(1, maxDim / Math.max(w, h));
            var tw = Math.max(1, Math.round(w * scale));
            var th = Math.max(1, Math.round(h * scale));
            var canvas = document.createElement("canvas");
            canvas.width = tw;
            canvas.height = th;
            var ctx = canvas.getContext("2d");
            ctx.drawImage(img, 0, 0, tw, th);
            var dataUrl = "";
            if (folder === "branding") {
              dataUrl = canvas.toDataURL("image/png");
              if (dataUrl.length > 120000) {
                dataUrl = canvas.toDataURL("image/jpeg", 0.85);
              }
            } else {
              dataUrl = canvas.toDataURL("image/jpeg", 0.78);
            }
            if (dataUrl.length > 240000) {
              uploadStatus(statusId, "Çok büyük");
              toast("Görsel boyutu çok büyük — lütfen daha küçük bir görsel seçin veya URL girin.");
              return;
            }
            var target = byId(targetInputId);
            if (target) { target.value = dataUrl; }
            uploadStatus(statusId, "Hazır ✓ (Kaydet'e basın)");
            toast("Görsel hazırlandı — kaydetmek için KAYDET/EKLE butonuna basın");
          } catch (e) {
            uploadStatus(statusId, "Hata");
            toast("Görsel işlenemedi: " + e.message);
          }
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(f);
    };
  }

  try {
    if (document.addEventListener) {
      document.addEventListener("DOMContentLoaded", function () {
        try { main(); } catch (e) {
          try { toast("Başlatma hatası: " + e.message); } catch (e2) {}
          if (window.console && console.error) { console.error(e); }
        }
      });
    } else { window.onload = main; }
  } catch (e) {}
})();
