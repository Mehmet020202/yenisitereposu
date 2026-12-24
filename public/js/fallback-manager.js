/* =====================================================================
 * ALTUĞ KUYUMCULUK - Tarayıcı Fiyat ve Veri Merkezi Yöneticisi (FallbackManager)
 * (ES5 uyumlu, Toshiba Smart TV & Modern Tarayıcılar)
 * =====================================================================
 * MİMARİ:
 *   Ana Akış:  Cloud Run -> Firebase RTDB -> TV & Admin
 *   Veri Merkezleri:
 *     - harem       (Ana)     : Harem Altın WebSocket (socket.haremaltin.com)
 *     - altin_app   (Yedek 1) : Altın.app WebSocket (s.altin.app)
 *     - canlidoviz  (Yedek 2) : Canlı Döviz HTTP/HTML (canlidoviz.com)
 *     - anlik_altin      (Yedek 3) : Anlık Altın / Kapalıçarşı WebSocket (socket.anlikaltinfiyatlari.com)
 *     - elazig_sarrafiye (Yedek 4) : Elazığ Sarrafiye / KUR WebSocket (wss://socket-kv.sarrafiye.net)
 *
 * KURALLAR:
 *   - Seçili veri merkezi için Cloud Run fiyatı taze ise tarayıcı yedeği ASLA başlatılmaz.
 *   - Cloud Run fiyatı bayatlarsa veya farklı bir veri merkezinden geliyorsa
 *     kontrollü tarayıcı akışı seçili veri merkezine bağlanır.
 *   - Cloud Run seçili veri merkezinden taze veri yazmaya başlarsa yedek derhal KAPATILIR.
 *   - Çoklu sekmede gereksiz çift bağlantı açılmaz (liderlik mekanizması).
 *   - Sekme kapanınca bağlantılar ve zamanlayıcılar temizlenir.
 *   - Yedek fiyatlar "harem" değil açıkça "browser-fallback" olarak işaretlenir.
 *   - Eski bir fiyat daha yeni bir fiyatın üzerine yazılamaz.
 * ===================================================================== */

var FallbackManager = (function () {
  "use strict";

  var DATA_CENTERS = {
    harem: {
      id: "harem",
      code: "0",
      badge: "Ana",
      name: "Harem Altın",
      shortLabel: "Ana: Harem Altın",
      label: "Ana - Harem Altın (WebSocket)",
      subtitle: "Canlı WebSocket akışı (socket.haremaltin.com) • Bulut servisi + tarayıcı yedeği",
      type: "websocket"
    },
    altin_app: {
      id: "altin_app",
      code: "1",
      badge: "Ana",
      name: "Altın.app",
      shortLabel: "1 - Altın.app (Ana)",
      label: "1 - Altın.app (Ana - WebSocket)",
      subtitle: "Canlı WebSocket akışı (s.altin.app) • Has Altın + USD/EUR",
      type: "websocket"
    },
    canlidoviz: {
      id: "canlidoviz",
      code: "2",
      badge: "Yedek 1",
      name: "Canlı Döviz - Kapalı Çarşı",
      shortLabel: "2 - Canlı Döviz (Yedek 1)",
      label: "2 - Canlı Döviz / Kapalı Çarşı (Yedek 1 - HTTP)",
      subtitle: "HTML/HTTP veri çekme (canlidoviz.com) • Periyodik güncelleme",
      type: "http"
    },
    anlik_altin: {
      id: "anlik_altin",
      code: "3",
      badge: "Yedek 2",
      name: "Anlık Altın Fiyatları - Kapalıçarşı",
      shortLabel: "3 - Kapalıçarşı (Yedek 2)",
      label: "3 - Anlık Altın / Kapalıçarşı (Yedek 2 - WebSocket)",
      subtitle: "Canlı WebSocket akışı (socket.anlikaltinfiyatlari.com) • Has Altın + USD/EUR",
      type: "websocket"
    },
    elazig_sarrafiye: {
      id: "elazig_sarrafiye",
      code: "4",
      badge: "Yedek 3",
      name: "Elazığ Sarrafiye (KUR)",
      shortLabel: "4 - Elazığ Sarrafiye (Yedek 3)",
      label: "4 - Elazığ Sarrafiye / KUR (Yedek 3 - WebSocket)",
      subtitle: "Canlı WebSocket akışı (socket-kv.sarrafiye.net) • Has Altın (KUR) + USD/EUR + ONS",
      type: "websocket"
    }
  };

  var DATA_CENTER_ORDER = ["altin_app", "canlidoviz", "anlik_altin", "elazig_sarrafiye"];

  function normalizeDataCenter(val) {
    var s = String(val || "").replace(/^\s+|\s+$/g, "");
    if (s === "1") { return "altin_app"; }
    if (s === "2") { return "canlidoviz"; }
    if (s === "3") { return "anlik_altin"; }
    if (s === "4") { return "elazig_sarrafiye"; }
    if (s === "0" || !s) { return "harem"; }
    return DATA_CENTERS.hasOwnProperty(s) ? s : "harem";
  }

  function getDataCenterInfo(val) {
    return DATA_CENTERS[normalizeDataCenter(val)];
  }

  function safeGet(key) {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        return window.localStorage.getItem(key);
      }
    } catch (e) {}
    return null;
  }

  function safeSet(key, val) {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem(key, val);
      }
    } catch (e) {}
  }

  function safeRemove(key) {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem(key);
      }
    } catch (e) {}
  }

  function isFiniteNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  /* Türkçe ve uluslararası sayı ayrıştırıcı (fiyat listesi.html uyumlu) */
  function parsePriceNumber(val) {
    if (typeof val === "number") { return isFinite(val) ? val : NaN; }
    if (val === null || typeof val === "undefined") { return NaN; }
    var cleaned = String(val).replace(/^\s+|\s+$/g, "").replace(/[^\d.,-]/g, "");
    if (!cleaned) { return NaN; }
    var lastComma = cleaned.lastIndexOf(",");
    var lastDot = cleaned.lastIndexOf(".");
    var n;
    if (lastComma !== -1 && lastDot !== -1) {
      if (lastComma > lastDot) {
        n = parseFloat(cleaned.replace(/\./g, "").replace(",", "."));
      } else {
        n = parseFloat(cleaned.replace(/,/g, ""));
      }
    } else if (lastComma !== -1) {
      n = parseFloat(cleaned.replace(",", "."));
    } else {
      n = parseFloat(cleaned);
    }
    return isFinite(n) ? n : NaN;
  }

  /* =====================================================================
   * VERİ AYRIŞTIRICILAR (3 Yedek Veri Merkezi)
   * ===================================================================== */

  /* Yedek 1: Altın.app (s.altin.app) - "c" olayı CSV/pipe ayrıştırıcı */
  function parseAltinAppPayload(payload) {
    var out = {};
    if (payload === null || typeof payload === "undefined") { return out; }
    var raw = String(payload || "");
    if (!raw) { return out; }
    var rows = raw.split(",");
    var i, parts, code, buy, sell;
    for (i = 0; i < rows.length; i++) {
      parts = rows[i].split("|");
      if (parts.length < 3) { continue; }
      code = parts[0];
      if (code === "1186") {
        buy = parsePriceNumber(parts[1]);
        sell = parsePriceNumber(parts[2]);
        if (isFiniteNum(buy) && buy > 0) { out.hasBuy = buy; }
        if (isFiniteNum(sell) && sell > 0) { out.hasSell = sell; }
      } else if (code === "1114") {
        buy = parsePriceNumber(parts[1]);
        sell = parsePriceNumber(parts[2]);
        if (isFiniteNum(buy) && buy > 0) { out.usdBuy = buy; }
        if (isFiniteNum(sell) && sell > 0) { out.usdSell = sell; }
      } else if (code === "1194") {
        buy = parsePriceNumber(parts[1]);
        sell = parsePriceNumber(parts[2]);
        if (isFiniteNum(buy) && buy > 0) { out.eurBuy = buy; }
        if (isFiniteNum(sell) && sell > 0) { out.eurSell = sell; }
      } else if (code === "12") {
        buy = parsePriceNumber(parts[1]);
        sell = parsePriceNumber(parts[2]);
        if (isFiniteNum(buy) && buy > 0) { out.onsBuy = buy; }
        if (isFiniteNum(sell) && sell > 0) { out.onsSell = sell; }
      }
    }
    return out;
  }

  /* Yedek 2: Canlı Döviz (canlidoviz.com) - HTML'den span[cid][dt] okuma */
  function extractCanlidovizSpan(html, doc, cid, dt) {
    var el, text;
    if (doc && doc.querySelector) {
      try {
        el = doc.querySelector('span[cid="' + cid + '"][dt="' + dt + '"]');
        if (el && el.textContent) {
          return parsePriceNumber(el.textContent);
        }
      } catch (e) {}
    }
    if (html) {
      /* Eski TV tarayıcılarında DOMParser yoksa veya Node.js ortamında regex yedeği */
      var re1 = new RegExp('<span[^>]*\\bcid=["\']' + cid + '["\'][^>]*\\bdt=["\']' + dt + '["\'][^>]*>([^<]+)<\\/span>', "i");
      var m1 = re1.exec(html);
      if (m1 && m1[1]) { return parsePriceNumber(m1[1]); }
      var re2 = new RegExp('<span[^>]*\\bdt=["\']' + dt + '["\'][^>]*\\bcid=["\']' + cid + '["\'][^>]*>([^<]+)<\\/span>', "i");
      var m2 = re2.exec(html);
      if (m2 && m2[1]) { return parsePriceNumber(m2[1]); }
    }
    return NaN;
  }

  function parseCanlidovizHasHtml(html) {
    var out = {};
    if (!html || typeof html !== "string") { return out; }
    var doc = null;
    try {
      if (typeof DOMParser !== "undefined") {
        doc = new DOMParser().parseFromString(html, "text/html");
      }
    } catch (e) {}
    var buy = extractCanlidovizSpan(html, doc, "1186", "bA");
    var sell = extractCanlidovizSpan(html, doc, "1186", "amount");
    if (isFiniteNum(buy) && buy > 0) { out.hasBuy = buy; }
    if (isFiniteNum(sell) && sell > 0) { out.hasSell = sell; }
    var onsBuy = extractCanlidovizSpan(html, doc, "12", "bA");
    var onsSell = extractCanlidovizSpan(html, doc, "12", "amount");
    if (isFiniteNum(onsBuy) && onsBuy > 0) { out.onsBuy = onsBuy; }
    if (isFiniteNum(onsSell) && onsSell > 0) { out.onsSell = onsSell; }
    if (!out.onsBuy && out.onsSell) { out.onsBuy = out.onsSell; }
    if (!out.onsSell && out.onsBuy) { out.onsSell = out.onsBuy; }
    return out;
  }

  function parseCanlidovizCurrenciesHtml(html) {
    var out = {};
    if (!html || typeof html !== "string") { return out; }
    var doc = null;
    try {
      if (typeof DOMParser !== "undefined") {
        doc = new DOMParser().parseFromString(html, "text/html");
      }
    } catch (e) {}
    var usdBuy = extractCanlidovizSpan(html, doc, "1114", "bA");
    if (!isFiniteNum(usdBuy)) { usdBuy = extractCanlidovizSpan(html, doc, "1", "bA"); }
    var usdSell = extractCanlidovizSpan(html, doc, "1114", "amount");
    if (!isFiniteNum(usdSell)) { usdSell = extractCanlidovizSpan(html, doc, "1", "amount"); }
    var eurBuy = extractCanlidovizSpan(html, doc, "1194", "bA");
    if (!isFiniteNum(eurBuy)) { eurBuy = extractCanlidovizSpan(html, doc, "50", "bA"); }
    var eurSell = extractCanlidovizSpan(html, doc, "1194", "amount");
    if (!isFiniteNum(eurSell)) { eurSell = extractCanlidovizSpan(html, doc, "50", "amount"); }

    if (isFiniteNum(usdBuy) && usdBuy > 0) { out.usdBuy = usdBuy; }
    if (isFiniteNum(usdSell) && usdSell > 0) { out.usdSell = usdSell; }
    if (isFiniteNum(eurBuy) && eurBuy > 0) { out.eurBuy = eurBuy; }
    if (isFiniteNum(eurSell) && eurSell > 0) { out.eurSell = eurSell; }
    return out;
  }

  /* Yedek 3: Anlık Altın Fiyatları - Kapalıçarşı (socket.anlikaltinfiyatlari.com) */
  function parseAnlikAltinPayload(response) {
    var out = {};
    if (!response) { return out; }
    var data = response;
    if (typeof response === "string") {
      try { data = JSON.parse(response); } catch (e) { return out; }
    }
    if (!data || typeof data !== "object") { return out; }
    var b, s;
    if (data.HAS && typeof data.HAS === "object") {
      b = parsePriceNumber(data.HAS.alis);
      s = parsePriceNumber(data.HAS.satis);
      if (isFiniteNum(b) && b > 0) { out.hasBuy = b; }
      if (isFiniteNum(s) && s > 0) { out.hasSell = s; }
    }
    if (data.USDTRY && typeof data.USDTRY === "object") {
      b = parsePriceNumber(data.USDTRY.alis);
      s = parsePriceNumber(data.USDTRY.satis);
      if (isFiniteNum(b) && b > 0) { out.usdBuy = b; }
      if (isFiniteNum(s) && s > 0) { out.usdSell = s; }
    }
    if (data.EURTRY && typeof data.EURTRY === "object") {
      b = parsePriceNumber(data.EURTRY.alis);
      s = parsePriceNumber(data.EURTRY.satis);
      if (isFiniteNum(b) && b > 0) { out.eurBuy = b; }
      if (isFiniteNum(s) && s > 0) { out.eurSell = s; }
    }
    if (data.ONS && typeof data.ONS === "object") {
      b = parsePriceNumber(data.ONS.alis);
      s = parsePriceNumber(data.ONS.satis);
      if (isFiniteNum(b) && b > 0) { out.onsBuy = b; }
      if (isFiniteNum(s) && s > 0) { out.onsSell = s; }
      if (!out.onsBuy && out.onsSell) { out.onsBuy = out.onsSell; }
      if (!out.onsSell && out.onsBuy) { out.onsSell = out.onsBuy; }
    }
    return out;
  }

  /* Yedek 4: Elazığ Sarrafiye - KUR (wss://socket-kv.sarrafiye.net) */
  function parseElazigSarrafiyePayload(payload) {
    var out = {};
    if (!payload) { return out; }
    var data = payload;
    if (typeof payload === "string") {
      try { data = JSON.parse(payload); } catch (e) { return out; }
    }
    if (!data || typeof data !== "object") { return out; }
    var root = (data.data && typeof data.data === "object") ? data.data : data;
    var b, s;
    if (root.ALTIN && typeof root.ALTIN === "object") {
      b = parsePriceNumber(root.ALTIN.alis);
      s = parsePriceNumber(root.ALTIN.satis);
      if (isFiniteNum(b) && b > 0) { out.hasBuy = b; }
      if (isFiniteNum(s) && s > 0) { out.hasSell = s; }
    }
    if (root.USDTRY && typeof root.USDTRY === "object") {
      b = parsePriceNumber(root.USDTRY.alis);
      s = parsePriceNumber(root.USDTRY.satis);
      if (isFiniteNum(b) && b > 0) { out.usdBuy = b; }
      if (isFiniteNum(s) && s > 0) { out.usdSell = s; }
    }
    if (root.EURTRY && typeof root.EURTRY === "object") {
      b = parsePriceNumber(root.EURTRY.alis);
      s = parsePriceNumber(root.EURTRY.satis);
      if (isFiniteNum(b) && b > 0) { out.eurBuy = b; }
      if (isFiniteNum(s) && s > 0) { out.eurSell = s; }
    }
    if (root.ONS && typeof root.ONS === "object") {
      b = parsePriceNumber(root.ONS.alis);
      s = parsePriceNumber(root.ONS.satis);
      if (isFiniteNum(b) && b > 0) { out.onsBuy = b; }
      if (isFiniteNum(s) && s > 0) { out.onsSell = s; }
      if (!out.onsBuy && out.onsSell) { out.onsBuy = out.onsSell; }
      if (!out.onsSell && out.onsBuy) { out.onsSell = out.onsBuy; }
    }
    return out;
  }

  /* Cloud Run verisinin güncellik kontrolü */
  function isCloudFresh(market, nowMs, staleLimitMs) {
    if (!market || typeof market !== "object") { return false; }
    var limit = staleLimitMs || (typeof window !== "undefined" && window.APP_CONFIG && window.APP_CONFIG.staleLimitMs) || 180000;
    var now = typeof nowMs === "number" ? nowMs : Date.now();
    var isCloud = market.source === "harem";
    var ts = Number(market.updatedAt || market.marketTime);
    if (!isFiniteNum(ts) || ts <= 0) { return false; }
    var age = now - ts;
    /* İstemci saati sunucudan hafif gerideyse (saat sapması < limit) taze kabul et */
    if (age < 0 && age > -limit) { age = 0; }
    return isCloud && age >= 0 && age < limit;
  }

  /* Seçili veri merkezi için Cloud Run taze mi? */
  function isCloudFreshForSelection(market, nowMs, staleLimitMs, selectedDc) {
    if (!isCloudFresh(market, nowMs, staleLimitMs)) { return false; }
    var target = normalizeDataCenter(selectedDc || "harem");
    var marketProvider = normalizeDataCenter(market.provider || "harem");
    return marketProvider === target;
  }

  /* FallbackManager Örnek Üreticisi */
  function create(opts) {
    /* Benzersiz sekme/örnek kimliği (çoklu sekme koordinasyonu için) */
    var TAB_ID = "tab_" + Math.random().toString(36).substring(2, 9) + "_" + Date.now() + "_" + Math.floor(Math.random() * 100000);

    var options = opts || {};
    var role = options.role || "tv"; // "tv" veya "admin"
    var staleLimitMs = options.staleLimitMs || 180000;
    var checkIntervalMs = options.checkIntervalMs || 10000;
    var allowFallback = options.allowFallback !== false;
    var onPrice = typeof options.onPrice === "function" ? options.onPrice : function () {};
    var onStatus = typeof options.onStatus === "function" ? options.onStatus : function () {};

    /* Seçili veri merkezi durumu */
    var selectedDataCenter = normalizeDataCenter(options.dataCenter || "harem");
    var activeProvider = selectedDataCenter;
    var FAILOVER_ORDER = ["altin_app", "anlik_altin", "elazig_sarrafiye", "canlidoviz"];
    var consecutiveErrors = 0;
    var canlidovizIntervalSec = Math.max(5, Math.min(3600, parseInt(options.canlidovizIntervalSec, 10) || 60));

    /* Durum Değişkenleri */
    var currentMarket = null;
    var activeSource = "none"; // "cloud" | "browser-fallback" | "none"
    var socket = null;
    var socketState = "disconnected"; // "disconnected" | "connecting" | "connected"
    var httpPollTimer = null;
    var activeXhrs = [];
    var checkTimer = null;
    var leaderHeartbeatTimer = null;
    var retryTimer = null;
    var retryDelayMs = 2000;
    var lastEventTime = 0;
    var lastReceivedAt = 0;
    var lastConnectAt = 0;
    var lastError = "";
    var onVisibilityChange = null;
    var onPageShow = null;
    var onOnline = null;
    var onStorageEvent = null;
    var isDestroyed = false;

    /* Lider Sekme Kontrolü (aynı tarayıcıda çoklu sekme açıldığında gereksiz soketleri önler) */
    var LEADER_KEY = "altug_fallback_leader";
    var SHARED_PRICE_KEY = "altug_fallback_shared_market";
    var LEADER_HEARTBEAT_MS = 12000;

    function publishSharedMarket(merged, now) {
      try {
        safeSet(SHARED_PRICE_KEY, JSON.stringify({
          tab: TAB_ID,
          provider: merged.provider,
          at: now,
          market: merged
        }));
      } catch (e) {}
    }

    function applySharedMarket(raw, now) {
      if (!raw || isDestroyed) { return false; }
      var parsed = null;
      try { parsed = JSON.parse(raw); } catch (e) { return false; }
      if (!parsed || parsed.tab === TAB_ID || !parsed.market || typeof parsed.market !== "object") { return false; }
      var inc = parsed.market;
      var incProv = normalizeDataCenter(parsed.provider || inc.provider || selectedDataCenter);
      if (incProv !== selectedDataCenter && currentMarket && normalizeDataCenter(currentMarket.provider || selectedDataCenter) === selectedDataCenter) {
        return false;
      }
      var curTs = currentMarket ? Number(currentMarket.updatedAt || 0) : 0;
      var incTs = Number(inc.updatedAt || parsed.at || 0);
      if (currentMarket && incTs <= curTs && normalizeDataCenter(currentMarket.provider || selectedDataCenter) === incProv) {
        return false;
      }
      currentMarket = inc;
      lastReceivedAt = now;
      activeSource = "browser-fallback";
      lastError = "";
      onPrice(inc, "browser-fallback");
      onStatus({
        source: activeSource,
        socket: socketState,
        provider: incProv,
        error: lastError
      });
      return true;
    }

    function isLeaderActive(now) {
      var raw = safeGet(LEADER_KEY);
      if (!raw) { return false; }
      var parts = raw.split(":");
      if (parts.length < 2) { return false; }
      var leaderTab = parts[0];
      var leaderTime = Number(parts[1]);
      if (!isFiniteNum(leaderTime)) { return false; }
      /* Başka sekme lider ve son 12 sn içinde canlı kalmışsa aktif sayılır */
      return (leaderTab !== TAB_ID) && (now - leaderTime < LEADER_HEARTBEAT_MS);
    }

    function claimLeadership(now) {
      safeSet(LEADER_KEY, TAB_ID + ":" + (now || Date.now()));
    }

    function releaseLeadership() {
      var raw = safeGet(LEADER_KEY);
      if (raw && raw.indexOf(TAB_ID + ":") === 0) {
        safeRemove(LEADER_KEY);
      }
    }

    /* Çoklu sekme kontrolü: Başka bir sekme zaten yedek bağlantıyı yürütüyor mu? */
    function canOpenFallbackConnection(now, ignoreLeader) {
      if (!allowFallback) { return false; }
      if (isCloudFreshForSelection(currentMarket, now, staleLimitMs, selectedDataCenter)) { return false; }
      if (socket && (socketState === "connected" || socketState === "connecting")) {
        return false;
      }
      if (httpPollTimer && activeProvider === "canlidoviz") {
        return false;
      }
      if (!ignoreLeader && isLeaderActive(now)) {
        return false; // Başka sekme yedek bağlantıyı zaten yürütüyor
      }
      return true;
    }

    function abortActiveXhrs() {
      var i;
      for (i = 0; i < activeXhrs.length; i++) {
        try { activeXhrs[i].abort(); } catch (e) {}
      }
      activeXhrs = [];
    }

    /* Bağlantı / Polling Kapatma */
    function stopFallback(reason) {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (httpPollTimer) {
        clearInterval(httpPollTimer);
        httpPollTimer = null;
      }
      abortActiveXhrs();
      if (leaderHeartbeatTimer) {
        clearInterval(leaderHeartbeatTimer);
        leaderHeartbeatTimer = null;
      }
      releaseLeadership();

      if (socket) {
        var s = socket;
        socket = null;
        socketState = "disconnected";
        try {
          if (typeof s.removeAllListeners === "function") { s.removeAllListeners(); }
          if (typeof s.disconnect === "function") { s.disconnect(); }
          else if (typeof s.close === "function") { s.close(); }
        } catch (e) {}
      } else {
        socketState = "disconnected";
      }

      onStatus({
        source: activeSource,
        socket: socketState,
        provider: activeProvider,
        reason: reason || "stopped",
        error: lastError
      });
    }

    /* Doğrulanmış alanları mevcut piyasa nesnesine güvenle uygulama */
    function commitNormalizedPrices(rawFields, rawDirs, sourceTime, providerId) {
      if (isDestroyed) { return; }
      var now = Date.now();

      /* Eğer seçili veri merkezi için Cloud Run bu esnada geri geldiyse yedeği kapat ve ezme! */
      if (isCloudFreshForSelection(currentMarket, now, staleLimitMs, selectedDataCenter)) {
        stopFallback("cloud-recovered");
        return;
      }

      var PAIRS = [
        { buy: "hasBuy", sell: "hasSell", buyDir: "hasBuyDir", sellDir: "hasSellDir" },
        { buy: "usdBuy", sell: "usdSell", buyDir: "usdBuyDir", sellDir: "usdSellDir" },
        { buy: "eurBuy", sell: "eurSell", buyDir: "eurBuyDir", sellDir: "eurSellDir" },
        { buy: "onsBuy", sell: "onsSell", buyDir: "onsBuyDir", sellDir: "onsSellDir" }
      ];

      var out = {};
      var maxJump = (typeof window !== "undefined" && window.APP_CONFIG && window.APP_CONFIG.maxJumpRatio) || 0.30;
      var i, p, b, s, bOk, sOk, vRes, prevB, prevS;

      for (i = 0; i < PAIRS.length; i++) {
        p = PAIRS[i];
        b = rawFields.hasOwnProperty(p.buy) ? rawFields[p.buy] : NaN;
        s = rawFields.hasOwnProperty(p.sell) ? rawFields[p.sell] : NaN;

        /* Ters çift (alış > satış) kontrolü */
        if (isFiniteNum(b) && b > 0 && isFiniteNum(s) && s > 0 && b > s) {
          continue;
        }

        prevB = currentMarket ? currentMarket[p.buy] : null;
        prevS = currentMarket ? currentMarket[p.sell] : null;
        var prevIsFresh = currentMarket && isFiniteNum(currentMarket.updatedAt) && (now - currentMarket.updatedAt < staleLimitMs);

        /* Bayatlamış eski fiyatlara karşı sıçrama engeli uygulama (yine de >0, isFinite ve alis<=satis zorunlu) */
        bOk = false;
        sOk = false;
        if (isFiniteNum(b) && b > 0) {
          if (typeof PriceValidator !== "undefined" && PriceValidator.validatePrice) {
            vRes = PriceValidator.validatePrice(b, prevIsFresh ? prevB : null, maxJump);
            bOk = !!(vRes && vRes.ok);
          } else {
            bOk = true;
          }
        }
        if (isFiniteNum(s) && s > 0) {
          if (typeof PriceValidator !== "undefined" && PriceValidator.validatePrice) {
            vRes = PriceValidator.validatePrice(s, prevIsFresh ? prevS : null, maxJump);
            sOk = !!(vRes && vRes.ok);
          } else {
            sOk = true;
          }
        }

        if (bOk) {
          out[p.buy] = b;
          if (rawDirs && (rawDirs[p.buyDir] === "up" || rawDirs[p.buyDir] === "down")) {
            out[p.buyDir] = rawDirs[p.buyDir];
          } else if (isFiniteNum(prevB) && prevB > 0 && b !== prevB) {
            out[p.buyDir] = b > prevB ? "up" : "down";
          }
        }
        if (sOk) {
          out[p.sell] = s;
          if (rawDirs && (rawDirs[p.sellDir] === "up" || rawDirs[p.sellDir] === "down")) {
            out[p.sellDir] = rawDirs[p.sellDir];
          } else if (isFiniteNum(prevS) && prevS > 0 && s !== prevS) {
            out[p.sellDir] = s > prevS ? "up" : "down";
          }
        }
      }

      if (!out.hasBuy && !out.hasSell && !out.usdBuy && !out.usdSell && !out.eurBuy && !out.eurSell && !out.onsBuy && !out.onsSell) { return; }

      /* Zaman Damgası Kontrolü (Eski veri yeni veriyi ezemez) */
      var srcTs = isFiniteNum(sourceTime) ? sourceTime : 0;
      var t = typeof PriceFormatter !== "undefined"
        ? PriceFormatter.normalizeMarketTime(srcTs, now, staleLimitMs)
        : (srcTs > 0 ? srcTs : now);

      if (lastEventTime && t < lastEventTime) { return; }
      lastEventTime = Math.max(lastEventTime, t);

      /* Mevcut piyasa nesnesiyle birleştir (kısmi alanlar korunur) */
      var merged = {};
      var k;
      if (currentMarket) {
        for (k in currentMarket) {
          if (currentMarket.hasOwnProperty(k)) { merged[k] = currentMarket[k]; }
        }
      }
      for (k in out) {
        if (out.hasOwnProperty(k)) { merged[k] = out[k]; }
      }

      /* Kaynağı açıkça "browser-fallback" olarak işaretle (asla "harem" Cloud gibi değil) */
      merged.updatedAt = now;
      merged.marketTime = t;
      merged.receivedAt = now;
      merged.source = "browser-fallback";
      merged.provider = normalizeDataCenter(providerId || activeProvider);

      currentMarket = merged;
      lastReceivedAt = now;
      activeSource = "browser-fallback";
      lastError = "";
      consecutiveErrors = 0;
      publishSharedMarket(merged, now);

      onPrice(merged, "browser-fallback");
      onStatus({
        source: activeSource,
        socket: socketState,
        provider: merged.provider,
        error: lastError
      });
    }

    /* Harem Mesajını Güvenle Uygulama */
    function handleHaremPayload(payload) {
      if (isDestroyed || !socket) { return; }
      if (!payload || !payload.data || typeof payload.data !== "object") { return; }

      var MAPF = {
        ALTIN: { buy: "hasBuy", sell: "hasSell", buyDir: "hasBuyDir", sellDir: "hasSellDir" },
        USDTRY: { buy: "usdBuy", sell: "usdSell", buyDir: "usdBuyDir", sellDir: "usdSellDir" },
        EURTRY: { buy: "eurBuy", sell: "eurSell", buyDir: "eurBuyDir", sellDir: "eurSellDir" }
      };

      var rawFields = {};
      var rawDirs = {};
      var sym, rec, b, s, map;
      for (sym in MAPF) {
        if (!MAPF.hasOwnProperty(sym)) { continue; }
        rec = payload.data[sym];
        if (!rec || typeof rec !== "object") { continue; }
        map = MAPF[sym];
        b = typeof PriceValidator !== "undefined" ? PriceValidator.toNumber(rec.alis) : Number(rec.alis);
        s = typeof PriceValidator !== "undefined" ? PriceValidator.toNumber(rec.satis) : Number(rec.satis);
        if (isFiniteNum(b)) { rawFields[map.buy] = b; }
        if (isFiniteNum(s)) { rawFields[map.sell] = s; }
        if (rec.dir && typeof rec.dir === "object") {
          if (rec.dir.alis_dir === "up" || rec.dir.alis_dir === "down") {
            rawDirs[map.buyDir] = rec.dir.alis_dir;
          }
          if (rec.dir.satis_dir === "up" || rec.dir.satis_dir === "down") {
            rawDirs[map.sellDir] = rec.dir.satis_dir;
          }
        }
      }

      var rawMetaTime = payload.meta ? Number(payload.meta.time) : NaN;
      commitNormalizedPrices(rawFields, rawDirs, rawMetaTime, "harem");
    }

    /* Bağlantı hatasında otomatik sonraki veri merkezine geç (Harem tarayıcıda 403 döndürdüğü için ilk hatada geç) */
    function handleProviderFailure(reason, errMsg) {
      lastError = errMsg || "Bağlantı hatası";
      consecutiveErrors++;
      if (activeProvider === "harem" || consecutiveErrors >= 2) {
        var idx = FAILOVER_ORDER.indexOf(activeProvider);
        var nextProvider = FAILOVER_ORDER[(idx >= 0 ? idx + 1 : 0) % FAILOVER_ORDER.length];
        activeProvider = nextProvider;
        consecutiveErrors = 0;
        retryDelayMs = 500;
      }
      stopFallback(reason || "connect_error");
      scheduleRetry();
    }

    /* Lider kalp atışını başlat */
    function startLeaderHeartbeat(checkFn) {
      if (leaderHeartbeatTimer) {
        clearInterval(leaderHeartbeatTimer);
      }
      leaderHeartbeatTimer = setInterval(function () {
        if (checkFn() && (typeof document === "undefined" || !document.hidden)) {
          claimLeadership(Date.now());
        }
      }, 5000);
    }

    /* =====================================================================
     * BAĞLANTI 0 (ANA): HAREM ALTIN (socket.haremaltin.com)
     * ===================================================================== */
    function connectHaremSocket(ioFn) {
      socket = ioFn("https://socket.haremaltin.com", {
        transports: ["websocket", "polling"],
        upgrade: true,
        reconnection: false,
        timeout: 15000,
        forceNew: true
      });

      var s = socket;

      s.on("connect", function () {
        if (socket !== s) { return; }
        socketState = "connected";
        retryDelayMs = 2000;
        lastError = "";
        consecutiveErrors = 0;
        claimLeadership(Date.now());
        startLeaderHeartbeat(function () { return socket === s && socketState === "connected"; });
        try { s.emit("subscribe", ["ALTIN", "USDTRY", "EURTRY"]); } catch (e) {}
        onStatus({ source: activeSource, socket: socketState, provider: "harem", error: lastError });
      });

      s.on("price_changed", function (data) {
        if (socket === s) { handleHaremPayload(data); }
      });

      s.on("price", function (data) {
        if (socket === s) { handleHaremPayload(data); }
      });

      s.on("disconnect", function () {
        if (socket !== s) { return; }
        stopFallback("disconnect");
        scheduleRetry();
      });

      s.on("connect_error", function (err) {
        if (socket !== s) { return; }
        handleProviderFailure("connect_error", (err && err.message) ? String(err.message) : "Bağlantı hatası");
      });
    }

    /* =====================================================================
     * BAĞLANTI 1 (YEDEK 1): ALTIN.APP (s.altin.app)
     * ===================================================================== */
    function connectAltinAppSocket(ioFn) {
      socket = ioFn("https://s.altin.app", {
        transports: ["websocket", "polling"],
        reconnection: false,
        timeout: 15000,
        forceNew: true
      });

      var s = socket;

      s.on("connect", function () {
        if (socket !== s) { return; }
        socketState = "connected";
        retryDelayMs = 2000;
        lastError = "";
        consecutiveErrors = 0;
        claimLeadership(Date.now());
        startLeaderHeartbeat(function () { return socket === s && socketState === "connected"; });
        try {
          s.emit("us", {
            t: ["CURRENCY", "GOLD", "PARITY", "INDEX", "EMTIA"],
            c: [
              "EUR/USD", "DXY", "XBRUSD", "XU100", "NDX", "SPX", "GDAXI", "DJI", "N225",
              "VIX", "RUT", "BTC", "ETH", "XRP", "DOGE", "SOL", "AVAX", "ADA", "BNB",
              "DOT", "LTC", "GRPLTN"
            ],
            m: false
          });
        } catch (e) {}
        /* Altın.app USD/EUR verisi gecikirse Canlı Döviz'den bir kerelik tazele */
        var nowTs = Date.now();
        var curFresh = currentMarket && isFiniteNum(currentMarket.updatedAt) &&
          (nowTs - currentMarket.updatedAt < staleLimitMs) &&
          isFiniteNum(currentMarket.usdBuy) && isFiniteNum(currentMarket.eurBuy);
        if (!curFresh && typeof XMLHttpRequest !== "undefined") {
          httpGetText("https://canlidoviz.com/doviz-kurlari/kapali-carsi", function (err, html) {
            if (isDestroyed || activeProvider !== "altin_app" || err || !html) { return; }
            var curFields = parseCanlidovizCurrenciesHtml(html);
            if (curFields.usdBuy || curFields.usdSell || curFields.eurBuy || curFields.eurSell) {
              commitNormalizedPrices(curFields, null, 0, "altin_app");
            }
          });
        }
        var onsFresh = currentMarket && isFiniteNum(currentMarket.updatedAt) &&
          (nowTs - currentMarket.updatedAt < staleLimitMs) &&
          isFiniteNum(currentMarket.onsBuy) && currentMarket.onsBuy > 0;
        if (!onsFresh && typeof XMLHttpRequest !== "undefined") {
          httpGetText("https://canlidoviz.com/altin-fiyatlari", function (err, html) {
            if (isDestroyed || activeProvider !== "altin_app" || err || !html) { return; }
            var onsFields = parseCanlidovizHasHtml(html);
            var patch = {};
            if (onsFields.onsBuy) { patch.onsBuy = onsFields.onsBuy; }
            if (onsFields.onsSell) { patch.onsSell = onsFields.onsSell; }
            if (patch.onsBuy || patch.onsSell) {
              commitNormalizedPrices(patch, null, 0, "altin_app");
            }
          });
        }
        var hasFresh = currentMarket && isFiniteNum(currentMarket.updatedAt) &&
          (nowTs - currentMarket.updatedAt < staleLimitMs) &&
          isFiniteNum(currentMarket.hasBuy) && currentMarket.hasBuy > 0;
        if (!hasFresh && typeof XMLHttpRequest !== "undefined") {
          httpGetText("https://canlidoviz.com/altin-fiyatlari/kapali-carsi/has-altin", function (err, html) {
            if (isDestroyed || activeProvider !== "altin_app" || err || !html) { return; }
            var hasFields = parseCanlidovizHasHtml(html);
            var hasPatch = {};
            if (hasFields.hasBuy) { hasPatch.hasBuy = hasFields.hasBuy; }
            if (hasFields.hasSell) { hasPatch.hasSell = hasFields.hasSell; }
            if (hasPatch.hasBuy || hasPatch.hasSell) {
              commitNormalizedPrices(hasPatch, null, 0, "altin_app");
            }
          });
        }
        onStatus({ source: activeSource, socket: socketState, provider: "altin_app", error: lastError });
      });

      s.on("c", function (payload) {
        if (socket !== s || activeProvider !== "altin_app") { return; }
        try {
          var parsed = parseAltinAppPayload(payload);
          commitNormalizedPrices(parsed, null, 0, "altin_app");
        } catch (e) {}
      });

      s.on("disconnect", function () {
        if (socket !== s) { return; }
        stopFallback("disconnect");
        scheduleRetry();
      });

      s.on("connect_error", function (err) {
        if (socket !== s) { return; }
        handleProviderFailure("connect_error", (err && err.message) ? String(err.message) : "Bağlantı hatası");
      });
    }

    /* =====================================================================
     * BAĞLANTI 2 (YEDEK 2): CANLI DÖVİZ - KAPALI ÇARŞI (HTTP/HTML)
     * ===================================================================== */
    function httpGetText(url, cb) {
      try {
        var xhr = new XMLHttpRequest();
        activeXhrs.push(xhr);
        var done = false;
        function finish(err, text) {
          if (done) { return; }
          done = true;
          var idx = activeXhrs.indexOf(xhr);
          if (idx >= 0) { activeXhrs.splice(idx, 1); }
          cb(err, text);
        }
        xhr.open("GET", url, true);
        if (xhr.timeout !== undefined) { try { xhr.timeout = 10000; } catch (e) {} }
        xhr.onreadystatechange = function () {
          if (xhr.readyState !== 4) { return; }
          if (xhr.status >= 200 && xhr.status < 300) {
            finish(null, xhr.responseText || "");
          } else {
            finish(new Error("HTTP " + xhr.status), null);
          }
        };
        try { xhr.ontimeout = function () { finish(new Error("Zaman asimi"), null); }; } catch (e) {}
        try { xhr.onerror = function () { finish(new Error("Ag hatasi"), null); }; } catch (e) {}
        xhr.send();
      } catch (e) {
        cb(e, null);
      }
    }

    function fetchCanlidovizOnce() {
      if (isDestroyed || activeProvider !== "canlidoviz") { return; }
      socketState = "connecting";
      onStatus({ source: activeSource, socket: socketState, provider: "canlidoviz" });

      var combined = {};
      var pending = 3;
      var hasError = false;

      function onPartDone() {
        pending--;
        if (pending > 0 || isDestroyed || activeProvider !== "canlidoviz") { return; }
        if (combined.hasBuy || combined.hasSell || combined.usdBuy || combined.usdSell || combined.eurBuy || combined.eurSell || combined.onsBuy || combined.onsSell) {
          socketState = "connected";
          lastError = "";
          consecutiveErrors = 0;
          claimLeadership(Date.now());
          commitNormalizedPrices(combined, null, 0, "canlidoviz");
        } else {
          socketState = "disconnected";
          handleProviderFailure(hasError ? "http_error" : "parse_error", "HTTP/HTML veri çekme hatası");
        }
      }

      httpGetText("https://canlidoviz.com/altin-fiyatlari/kapali-carsi/has-altin", function (err, html) {
        if (err || !html) {
          hasError = true;
        } else {
          var hasFields = parseCanlidovizHasHtml(html);
          if (hasFields.hasBuy) { combined.hasBuy = hasFields.hasBuy; }
          if (hasFields.hasSell) { combined.hasSell = hasFields.hasSell; }
          if (hasFields.onsBuy && !combined.onsBuy) { combined.onsBuy = hasFields.onsBuy; }
          if (hasFields.onsSell && !combined.onsSell) { combined.onsSell = hasFields.onsSell; }
        }
        onPartDone();
      });

      httpGetText("https://canlidoviz.com/doviz-kurlari/kapali-carsi", function (err, html) {
        if (!err && html) {
          var curFields = parseCanlidovizCurrenciesHtml(html);
          if (curFields.usdBuy) { combined.usdBuy = curFields.usdBuy; }
          if (curFields.usdSell) { combined.usdSell = curFields.usdSell; }
          if (curFields.eurBuy) { combined.eurBuy = curFields.eurBuy; }
          if (curFields.eurSell) { combined.eurSell = curFields.eurSell; }
        }
        onPartDone();
      });

      httpGetText("https://canlidoviz.com/altin-fiyatlari", function (err, html) {
        if (!err && html) {
          var onsFields = parseCanlidovizHasHtml(html);
          if (onsFields.onsBuy) { combined.onsBuy = onsFields.onsBuy; }
          if (onsFields.onsSell) { combined.onsSell = onsFields.onsSell; }
        }
        onPartDone();
      });
    }

    function startCanlidovizPolling(now) {
      claimLeadership(now);
      startLeaderHeartbeat(function () { return !!httpPollTimer && activeProvider === "canlidoviz"; });
      fetchCanlidovizOnce();
      httpPollTimer = setInterval(function () {
        if (isDestroyed || activeProvider !== "canlidoviz") { return; }
        if (isCloudFreshForSelection(currentMarket, Date.now(), staleLimitMs, selectedDataCenter)) {
          stopFallback("cloud-recovered");
          return;
        }
        fetchCanlidovizOnce();
      }, canlidovizIntervalSec * 1000);
    }

    /* =====================================================================
     * BAĞLANTI 3 (YEDEK 3): ANLIK ALTIN - KAPALIÇARŞI (socket.anlikaltinfiyatlari.com)
     * ===================================================================== */
    function connectAnlikAltinSocket(ioFn) {
      socket = ioFn("https://socket.anlikaltinfiyatlari.com", {
        path: "/sio/p7013/socket.io",
        transports: ["websocket"],
        reconnection: false,
        timeout: 15000,
        forceNew: true
      });

      var s = socket;

      s.on("connect", function () {
        if (socket !== s) { return; }
        socketState = "connected";
        retryDelayMs = 2000;
        lastError = "";
        consecutiveErrors = 0;
        claimLeadership(Date.now());
        startLeaderHeartbeat(function () { return socket === s && socketState === "connected"; });
        onStatus({ source: activeSource, socket: socketState, provider: "anlik_altin", error: lastError });
      });

      s.on("kapalicarsi", function (response) {
        if (socket !== s || activeProvider !== "anlik_altin") { return; }
        try {
          var parsed = parseAnlikAltinPayload(response);
          commitNormalizedPrices(parsed, null, 0, "anlik_altin");
        } catch (e) {}
      });

      s.on("disconnect", function () {
        if (socket !== s) { return; }
        stopFallback("disconnect");
        scheduleRetry();
      });

      s.on("connect_error", function (err) {
        if (socket !== s) { return; }
        handleProviderFailure("connect_error", (err && err.message) ? String(err.message) : "Bağlantı hatası");
      });
    }

    /* =====================================================================
     * BAĞLANTI 4 (YEDEK 3): ELAZIĞ SARRAFİYE - KUR (wss://socket-kv.sarrafiye.net)
     * ===================================================================== */
    function connectElazigSarrafiyeSocket(ioFn) {
      socket = ioFn("wss://socket-kv.sarrafiye.net", {
        transports: ["websocket"],
        reconnection: false,
        timeout: 15000,
        forceNew: true
      });

      var s = socket;

      function onPricePayload(payload) {
        if (socket !== s || activeProvider !== "elazig_sarrafiye") { return; }
        try {
          var data = payload;
          if (typeof payload === "string") {
            data = JSON.parse(payload);
          }
          var parsed = parseElazigSarrafiyePayload(data);
          var rawDirs = {};
          var root = (data && data.data && typeof data.data === "object") ? data.data : data;
          var dirMap = [
            { sym: "ALTIN", buyDir: "hasBuyDir", sellDir: "hasSellDir" },
            { sym: "USDTRY", buyDir: "usdBuyDir", sellDir: "usdSellDir" },
            { sym: "EURTRY", buyDir: "eurBuyDir", sellDir: "eurSellDir" },
            { sym: "ONS", buyDir: "onsBuyDir", sellDir: "onsSellDir" }
          ];
          var i, dm, rec;
          if (root && typeof root === "object") {
            for (i = 0; i < dirMap.length; i++) {
              dm = dirMap[i];
              rec = root[dm.sym];
              if (rec && rec.dir && typeof rec.dir === "object") {
                if (rec.dir.alis_dir === "up" || rec.dir.alis_dir === "down") {
                  rawDirs[dm.buyDir] = rec.dir.alis_dir;
                }
                if (rec.dir.satis_dir === "up" || rec.dir.satis_dir === "down") {
                  rawDirs[dm.sellDir] = rec.dir.satis_dir;
                }
              }
            }
          }
          var rawMetaTime = (data && data.meta) ? Number(data.meta.time) : 0;
          commitNormalizedPrices(parsed, rawDirs, rawMetaTime, "elazig_sarrafiye");
        } catch (e) {}
      }

      s.on("connect", function () {
        if (socket !== s) { return; }
        socketState = "connected";
        retryDelayMs = 2000;
        lastError = "";
        consecutiveErrors = 0;
        claimLeadership(Date.now());
        startLeaderHeartbeat(function () { return socket === s && socketState === "connected"; });
        onStatus({ source: activeSource, socket: socketState, provider: "elazig_sarrafiye", error: lastError });
      });

      s.on("price_changed", onPricePayload);
      s.on("price_changes", onPricePayload);

      s.on("disconnect", function () {
        if (socket !== s) { return; }
        stopFallback("disconnect");
        scheduleRetry();
      });

      s.on("connect_error", function (err) {
        if (socket !== s) { return; }
        handleProviderFailure("connect_error", (err && err.message) ? String(err.message) : "Bağlantı hatası");
      });
    }

    /* Seçili Veri Merkezine Bağlanma */
    function connectProvider(nowMs, ignoreLeader) {
      if (isDestroyed) { return; }
      var now = typeof nowMs === "number" ? nowMs : Date.now();
      if (!canOpenFallbackConnection(now, ignoreLeader)) { return; }

      if (activeProvider === "canlidoviz") {
        startCanlidovizPolling(now);
        return;
      }

      var ioFn = typeof window !== "undefined" ? window.io : null;
      if (typeof ioFn !== "function") { return; }

      claimLeadership(now);
      socketState = "connecting";
      lastConnectAt = now;
      onStatus({ source: activeSource, socket: socketState, provider: activeProvider });

      try {
        if (activeProvider === "altin_app") {
          connectAltinAppSocket(ioFn);
        } else if (activeProvider === "anlik_altin") {
          connectAnlikAltinSocket(ioFn);
        } else if (activeProvider === "elazig_sarrafiye") {
          connectElazigSarrafiyeSocket(ioFn);
        } else {
          connectHaremSocket(ioFn);
        }
      } catch (e) {
        stopFallback("init_error");
        scheduleRetry();
      }
    }

    function scheduleRetry() {
      if (isDestroyed || retryTimer) { return; }
      var now = Date.now();
      if (isCloudFreshForSelection(currentMarket, now, staleLimitMs, selectedDataCenter)) { return; }
      retryTimer = setTimeout(function () {
        retryTimer = null;
        maybeStartFallback();
      }, retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 30000);
    }

    /* Yedek Başlatma Kararı */
    function maybeStartFallback(nowMs, ignoreLeader) {
      var now = typeof nowMs === "number" ? nowMs : Date.now();
      if (!allowFallback) { return; }
      if (isCloudFreshForSelection(currentMarket, now, staleLimitMs, selectedDataCenter)) {
        if (socket || httpPollTimer) { stopFallback("cloud-fresh"); }
        return;
      }
      connectProvider(now, ignoreLeader);
    }

    /* Veri Merkezini Değiştirme (Admin/TV ayarlarından anlık çağrılır) */
    function setDataCenter(dcId, dcOpts) {
      if (isDestroyed) { return; }
      var nextDc = normalizeDataCenter(dcId);
      var nextInterval = canlidovizIntervalSec;
      if (dcOpts && typeof dcOpts.pollIntervalSec !== "undefined") {
        var parsedInt = parseInt(dcOpts.pollIntervalSec, 10);
        if (isFiniteNum(parsedInt) && parsedInt >= 5) {
          nextInterval = Math.max(5, Math.min(3600, parsedInt));
        }
      }
      var forceTakeover = !!(dcOpts && dcOpts.forceTakeover);
      var changed = (nextDc !== selectedDataCenter) || (nextInterval !== canlidovizIntervalSec);
      if (!changed && !forceTakeover) { return; }

      selectedDataCenter = nextDc;
      activeProvider = nextDc;
      consecutiveErrors = 0;
      canlidovizIntervalSec = nextInterval;
      retryDelayMs = 2000;

      /* Farklı veri merkezleri arasında saat farkı yüzünden yeni veri reddedilmesin */
      lastEventTime = 0;
      lastError = "";

      stopFallback("datacenter-changed");
      if (isCloudFreshForSelection(currentMarket, Date.now(), staleLimitMs, selectedDataCenter)) {
        activeSource = "cloud";
        onStatus({ source: "cloud", socket: socketState, provider: selectedDataCenter });
      } else {
        maybeStartFallback(Date.now(), forceTakeover);
      }
    }

    /* Şimdi Veri Çek (manuel tetikleme) */
    function triggerFetchNow() {
      if (isDestroyed) { return; }
      activeProvider = selectedDataCenter;
      consecutiveErrors = 0;
      if (activeProvider === "canlidoviz") {
        if (httpPollTimer) {
          fetchCanlidovizOnce();
        } else {
          stopFallback("manual-fetch");
          connectProvider(Date.now(), true);
        }
      } else {
        stopFallback("manual-reconnect");
        retryDelayMs = 2000;
        connectProvider(Date.now(), true);
      }
    }

    /* Firebase'den Cloud Market Verisi Geldiğinde */
    function onCloudMarket(market) {
      if (!market || typeof market !== "object" || isDestroyed) { return; }
      var now = Date.now();
      var isFresh = isCloudFreshForSelection(market, now, staleLimitMs, selectedDataCenter);

      if (isFresh) {
        /* Cloud Run seçili veri merkezinden sağlıklı yazıyor: Yedek derhal kapatılır! */
        activeSource = "cloud";
        if (socket || httpPollTimer || retryTimer) {
          stopFallback("cloud-recovered");
        }
        currentMarket = market;
        lastEventTime = Math.max(lastEventTime, Number(market.marketTime || market.updatedAt || 0));
        onPrice(market, "cloud");
        onStatus({ source: "cloud", socket: socketState, provider: selectedDataCenter });
      } else {
        /* Gelen veri bayat veya farklı veri merkezinden:
         * Eğer şu anki piyasa boşsa veya gelen veri daha yeniyse ve aktif yedek yoksa göster */
        var curTs = currentMarket ? Number(currentMarket.updatedAt || 0) : 0;
        var incTs = Number(market.updatedAt || 0);
        var marketProvider = normalizeDataCenter(market.provider || "harem");
        var providerMatches = marketProvider === selectedDataCenter;
        if (!currentMarket || (providerMatches && incTs >= curTs) || (activeSource !== "browser-fallback" && incTs >= curTs)) {
          currentMarket = market;
          onPrice(market, "cloud-stale");
        }
        /* Seçili veri merkezi için tarayıcı akışını devreye al */
        maybeStartFallback(now);
      }
    }

    /* Periyodik Tazelik Kontrol Döngüsü */
    function checkFreshness(nowMs) {
      var now = typeof nowMs === "number" ? nowMs : Date.now();
      if (isCloudFreshForSelection(currentMarket, now, staleLimitMs, selectedDataCenter)) {
        if (socket || httpPollTimer) {
          stopFallback("cloud-fresh");
        }
        activeSource = "cloud";
      } else if (!socket && !httpPollTimer && isLeaderActive(now)) {
        var sharedRaw = safeGet(SHARED_PRICE_KEY);
        var sharedParsed = null;
        if (sharedRaw) {
          try { sharedParsed = JSON.parse(sharedRaw); } catch (e) {}
          applySharedMarket(sharedRaw, now);
        }
        var sharedFresh = !!(sharedParsed && isFiniteNum(sharedParsed.at) && (now - sharedParsed.at < 30000));
        if (sharedFresh) {
          return;
        }
        if (lastReceivedAt === 0 || (now - lastReceivedAt >= 30000)) {
          maybeStartFallback(now, true);
        }
      } else if (
        socket && socketState === "connected" && activeProvider !== "canlidoviz" &&
        lastReceivedAt > 0 && (now - lastReceivedAt > 90000) &&
        (typeof document === "undefined" || !document.hidden)
      ) {
        stopFallback("silent-socket");
        maybeStartFallback(now, true);
      } else {
        maybeStartFallback(now);
      }
    }

    function pause() {
      if (checkTimer) {
        clearInterval(checkTimer);
        checkTimer = null;
      }
      stopFallback("pagehide");
    }

    function resume() {
      if (isDestroyed) { return; }
      startCheckLoop();
      var now = Date.now();
      if (isCloudFreshForSelection(currentMarket, now, staleLimitMs, selectedDataCenter)) {
        activeSource = "cloud";
        return;
      }
      if (socketState === "connecting" && (now - lastConnectAt < 15000)) {
        return;
      }
      if ((!socket && !httpPollTimer) || lastReceivedAt === 0 || (now - lastReceivedAt > 25000)) {
        triggerFetchNow();
      }
    }

    function startCheckLoop() {
      if (!checkTimer) {
        checkTimer = setInterval(function () {
          try { checkFreshness(); } catch (e) {}
        }, checkIntervalMs);
      }
      if (!onVisibilityChange && typeof document !== "undefined" && document.addEventListener) {
        onVisibilityChange = function () {
          try {
            if (isDestroyed) { return; }
            if (document.hidden) {
              releaseLeadership();
            } else {
              resume();
            }
          } catch (e) {}
        };
        document.addEventListener("visibilitychange", onVisibilityChange);
      }
      if (!onPageShow && typeof window !== "undefined" && window.addEventListener) {
        onPageShow = function () {
          try { resume(); } catch (e) {}
        };
        window.addEventListener("pageshow", onPageShow);
      }
      if (!onOnline && typeof window !== "undefined" && window.addEventListener) {
        onOnline = function () {
          try { resume(); } catch (e) {}
        };
        window.addEventListener("online", onOnline);
      }
      if (!onStorageEvent && typeof window !== "undefined" && window.addEventListener) {
        onStorageEvent = function (ev) {
          try {
            if (!isDestroyed && ev && ev.key === SHARED_PRICE_KEY && ev.newValue) {
              applySharedMarket(ev.newValue, Date.now());
            }
          } catch (e) {}
        };
        window.addEventListener("storage", onStorageEvent);
      }
    }

    function destroy() {
      isDestroyed = true;
      if (checkTimer) {
        clearInterval(checkTimer);
        checkTimer = null;
      }
      if (onVisibilityChange && typeof document !== "undefined" && document.removeEventListener) {
        try { document.removeEventListener("visibilitychange", onVisibilityChange); } catch (e) {}
        onVisibilityChange = null;
      }
      if (onPageShow && typeof window !== "undefined" && window.removeEventListener) {
        try { window.removeEventListener("pageshow", onPageShow); } catch (e) {}
        onPageShow = null;
      }
      if (onOnline && typeof window !== "undefined" && window.removeEventListener) {
        try { window.removeEventListener("online", onOnline); } catch (e) {}
        onOnline = null;
      }
      if (onStorageEvent && typeof window !== "undefined" && window.removeEventListener) {
        try { window.removeEventListener("storage", onStorageEvent); } catch (e) {}
        onStorageEvent = null;
      }
      stopFallback("destroyed");
    }

    return {
      tabId: TAB_ID,
      role: role,
      isCloudFresh: function (now) { return isCloudFreshForSelection(currentMarket, now, staleLimitMs, selectedDataCenter); },
      isSocketActive: function () { return socketState === "connected" || socketState === "connecting" || !!httpPollTimer; },
      getSocketState: function () { return socketState; },
      getActiveSource: function () { return activeSource; },
      getActiveProvider: function () { return activeProvider; },
      getDataCenter: function () { return selectedDataCenter; },
      getPollIntervalSec: function () { return canlidovizIntervalSec; },
      getCurrentMarket: function () { return currentMarket; },
      getLastError: function () { return lastError; },
      setDataCenter: setDataCenter,
      triggerFetchNow: triggerFetchNow,
      onCloudMarket: onCloudMarket,
      maybeStartFallback: maybeStartFallback,
      stopFallback: stopFallback,
      checkFreshness: checkFreshness,
      startCheckLoop: startCheckLoop,
      pause: pause,
      resume: resume,
      destroy: destroy,
      /* Test ve simülasyon amaçlı iç fonksiyonlar */
      _handleHaremPayload: handleHaremPayload,
      _commitNormalizedPrices: commitNormalizedPrices,
      _claimLeadership: claimLeadership,
      _isLeaderActive: isLeaderActive
    };
  }

  return {
    DATA_CENTERS: DATA_CENTERS,
    DATA_CENTER_ORDER: DATA_CENTER_ORDER,
    normalizeDataCenter: normalizeDataCenter,
    getDataCenterInfo: getDataCenterInfo,
    parsePriceNumber: parsePriceNumber,
    parseAltinAppPayload: parseAltinAppPayload,
    parseCanlidovizHasHtml: parseCanlidovizHasHtml,
    parseCanlidovizCurrenciesHtml: parseCanlidovizCurrenciesHtml,
    parseAnlikAltinPayload: parseAnlikAltinPayload,
    parseElazigSarrafiyePayload: parseElazigSarrafiyePayload,
    isCloudFresh: isCloudFresh,
    isCloudFreshForSelection: isCloudFreshForSelection,
    create: create
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = FallbackManager;
}
