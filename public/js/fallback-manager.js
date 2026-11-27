/* =====================================================================
 * ALTUĞ KUYUMCULUK - Tarayıcı Fiyat Yedek Yöneticisi (FallbackManager)
 * (ES5 uyumlu, Toshiba Smart TV & Modern Tarayıcılar)
 * =====================================================================
 * MİMARİ:
 *   Ana Akış:  Harem WebSocket -> Cloud Run -> Firebase RTDB -> TV & Admin
 *   Yedek Akış: Cloud fiyatları bayatladığında -> kontrollü tarayıcı yedeği
 *
 * KURALLAR:
 *   - Cloud Run fiyatı taze ise tarayıcı yedeği ASLA başlatılmaz.
 *   - Cloud Run fiyatı bayatlarsa (staleLimitMs) kontrollü yedek başlar.
 *   - Cloud Run fiyatı geri gelirse yedek derhal KAPATILIR.
 *   - Çoklu sekmede gereksiz çift Harem bağlantısı açılmaz (liderlik mekanizması).
 *   - Sekme kapanınca bağlantılar ve zamanlayıcılar temizlenir.
 *   - Yedek fiyatlar "harem" değil açıkça "browser-fallback" olarak işaretlenir.
 *   - Eski bir fiyat daha yeni bir fiyatın üzerine yazılamaz.
 * ===================================================================== */

var FallbackManager = (function () {
  "use strict";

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

  /* Cloud Run verisinin güncellik kontrolü */
  function isCloudFresh(market, nowMs, staleLimitMs) {
    if (!market || typeof market !== "object") { return false; }
    var limit = staleLimitMs || (typeof window !== "undefined" && window.APP_CONFIG && window.APP_CONFIG.staleLimitMs) || 180000;
    var now = typeof nowMs === "number" ? nowMs : Date.now();
    var isCloud = market.source === "harem";
    var ts = Number(market.updatedAt || market.marketTime);
    if (!Number.isFinite(ts) || ts <= 0) { return false; }
    var age = now - ts;
    return isCloud && age >= 0 && age < limit;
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

    /* Durum Değişkenleri */
    var currentMarket = null;
    var activeSource = "none"; // "cloud" | "browser-fallback" | "none"
    var socket = null;
    var socketState = "disconnected"; // "disconnected" | "connecting" | "connected"
    var checkTimer = null;
    var leaderHeartbeatTimer = null;
    var retryTimer = null;
    var retryDelayMs = 2000;
    var lastEventTime = 0;
    var isDestroyed = false;

    /* Lider Sekme Kontrolü (aynı tarayıcıda çoklu sekme açıldığında gereksiz soketleri önler) */
    var LEADER_KEY = "altug_fallback_leader";
    var LEADER_HEARTBEAT_MS = 12000;

    function isLeaderActive(now) {
      var raw = safeGet(LEADER_KEY);
      if (!raw) { return false; }
      var parts = raw.split(":");
      if (parts.length < 2) { return false; }
      var leaderTab = parts[0];
      var leaderTime = Number(parts[1]);
      if (!Number.isFinite(leaderTime)) { return false; }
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
    function canOpenFallbackSocket(now) {
      if (!allowFallback) { return false; }
      if (isCloudFresh(currentMarket, now, staleLimitMs)) { return false; }
      if (socket && (socketState === "connected" || socketState === "connecting")) {
        return false;
      }
      if (isLeaderActive(now)) {
        return false; // Başka sekme yedek soketini zaten yürütüyor
      }
      return true;
    }

    /* Soket Kapatma */
    function stopFallback(reason) {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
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
        reason: reason || "stopped"
      });
    }

    /* Harem Mesajını Güvenle Uygulama */
    function handleHaremPayload(payload) {
      if (isDestroyed || !socket) { return; }
      var now = Date.now();

      /* Eğer Cloud Run fiyatı bu esnada geri geldiyse yedeği kapat ve ezme! */
      if (isCloudFresh(currentMarket, now, staleLimitMs)) {
        stopFallback("cloud-recovered");
        return;
      }

      if (!payload || !payload.data || typeof payload.data !== "object") { return; }

      var MAPF = {
        ALTIN: { buy: "hasBuy", sell: "hasSell", buyDir: "hasBuyDir", sellDir: "hasSellDir" },
        USDTRY: { buy: "usdBuy", sell: "usdSell", buyDir: "usdBuyDir", sellDir: "usdSellDir" },
        EURTRY: { buy: "eurBuy", sell: "eurSell", buyDir: "eurBuyDir", sellDir: "eurSellDir" }
      };

      var out = {};
      var sym, rec, b, s, map;
      for (sym in MAPF) {
        if (!MAPF.hasOwnProperty(sym)) { continue; }
        rec = payload.data[sym];
        if (!rec || typeof rec !== "object") { continue; }
        map = MAPF[sym];

        b = typeof PriceValidator !== "undefined" ? PriceValidator.toNumber(rec.alis) : Number(rec.alis);
        s = typeof PriceValidator !== "undefined" ? PriceValidator.toNumber(rec.satis) : Number(rec.satis);

        if (Number.isFinite(b) && b > 0) { out[map.buy] = b; }
        if (Number.isFinite(s) && s > 0) { out[map.sell] = s; }

        if (rec.dir && typeof rec.dir === "object") {
          if (rec.dir.alis_dir === "up" || rec.dir.alis_dir === "down") {
            out[map.buyDir] = rec.dir.alis_dir;
          }
          if (rec.dir.satis_dir === "up" || rec.dir.satis_dir === "down") {
            out[map.sellDir] = rec.dir.satis_dir;
          }
        }
      }

      if (!out.hasBuy && !out.usdBuy && !out.eurBuy) { return; }

      /* Zaman Damgası Kontrolü (Eski veri yeni veriyi ezemez) */
      var sourceTime = payload.meta && Number.isFinite(Number(payload.meta.time))
        ? Number(payload.meta.time) : 0;
      var t = typeof PriceFormatter !== "undefined"
        ? PriceFormatter.normalizeMarketTime(sourceTime, now, staleLimitMs)
        : (sourceTime > 0 ? sourceTime : now);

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

      currentMarket = merged;
      activeSource = "browser-fallback";

      onPrice(merged, "browser-fallback");
      onStatus({
        source: activeSource,
        socket: socketState
      });
    }

    /* Harem Soketine Bağlanma */
    function connectSocket(nowMs) {
      if (isDestroyed) { return; }
      var now = typeof nowMs === "number" ? nowMs : Date.now();
      if (!canOpenFallbackSocket(now)) { return; }

      var ioFn = typeof window !== "undefined" ? window.io : null;
      if (typeof ioFn !== "function") { return; }

      claimLeadership(now);
      socketState = "connecting";
      onStatus({ source: activeSource, socket: socketState });

      try {
        socket = ioFn("https://socket.haremaltin.com", {
          transports: ["websocket", "polling"],
          upgrade: true,
          reconnection: false, // Yeniden bağlanma tekil mantıkla bu yöneticidedir
          timeout: 15000,
          forceNew: true
        });

        var s = socket;

        s.on("connect", function () {
          if (socket !== s) { return; }
          socketState = "connected";
          retryDelayMs = 2000;
          claimLeadership(Date.now());

          if (!leaderHeartbeatTimer) {
            leaderHeartbeatTimer = setInterval(function () {
              if (socket === s && socketState === "connected") {
                claimLeadership(Date.now());
              }
            }, 5000);
          }

          try {
            s.emit("subscribe", ["ALTIN", "USDTRY", "EURTRY"]);
          } catch (e) {}

          onStatus({ source: activeSource, socket: socketState });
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

        s.on("connect_error", function () {
          if (socket !== s) { return; }
          stopFallback("connect_error");
          scheduleRetry();
        });
      } catch (e) {
        stopFallback("init_error");
        scheduleRetry();
      }
    }

    function scheduleRetry() {
      if (isDestroyed || retryTimer) { return; }
      var now = Date.now();
      if (isCloudFresh(currentMarket, now, staleLimitMs)) { return; }
      retryTimer = setTimeout(function () {
        retryTimer = null;
        maybeStartFallback();
      }, retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 30000);
    }

    /* Yedek Başlatma Kararı */
    function maybeStartFallback(nowMs) {
      var now = typeof nowMs === "number" ? nowMs : Date.now();
      if (!allowFallback) { return; }
      if (isCloudFresh(currentMarket, now, staleLimitMs)) {
        if (socket) { stopFallback("cloud-fresh"); }
        return;
      }
      connectSocket(now);
    }

    /* Firebase'den Cloud Market Verisi Geldiğinde */
    function onCloudMarket(market) {
      if (!market || typeof market !== "object" || isDestroyed) { return; }
      var now = Date.now();
      var isFresh = isCloudFresh(market, now, staleLimitMs);

      if (isFresh) {
        /* Cloud Run ana akışı sağlıklı: Yedek soket derhal kapatılır! */
        if (socket) {
          stopFallback("cloud-recovered");
        }
        activeSource = "cloud";
        currentMarket = market;
        lastEventTime = Math.max(lastEventTime, Number(market.marketTime || market.updatedAt || 0));
        onPrice(market, "cloud");
        onStatus({ source: "cloud", socket: socketState });
      } else {
        /* Gelen veri bayat: Eğer şu anki piyasa boşsa veya gelen daha yeniyse al */
        var curTs = currentMarket ? Number(currentMarket.updatedAt || 0) : 0;
        var incTs = Number(market.updatedAt || 0);
        if (incTs >= curTs || !currentMarket) {
          currentMarket = market;
          onPrice(market, market.source === "harem" ? "cloud-stale" : (market.source || "stale"));
        }
        /* Bayatladığı için yedeği devreye al */
        maybeStartFallback(now);
      }
    }

    /* Periyodik Tazelik Kontrol Döngüsü */
    function checkFreshness(nowMs) {
      var now = typeof nowMs === "number" ? nowMs : Date.now();
      if (isCloudFresh(currentMarket, now, staleLimitMs)) {
        if (socket) {
          stopFallback("cloud-fresh");
        }
        activeSource = "cloud";
      } else {
        maybeStartFallback(now);
      }
    }

    function startCheckLoop() {
      if (checkTimer) { return; }
      checkTimer = setInterval(function () {
        try { checkFreshness(); } catch (e) {}
      }, checkIntervalMs);
    }

    function destroy() {
      isDestroyed = true;
      if (checkTimer) {
        clearInterval(checkTimer);
        checkTimer = null;
      }
      stopFallback("destroyed");
    }

    return {
      tabId: TAB_ID,
      role: role,
      isCloudFresh: function (now) { return isCloudFresh(currentMarket, now, staleLimitMs); },
      isSocketActive: function () { return socketState === "connected" || socketState === "connecting"; },
      getSocketState: function () { return socketState; },
      getActiveSource: function () { return activeSource; },
      getCurrentMarket: function () { return currentMarket; },
      onCloudMarket: onCloudMarket,
      maybeStartFallback: maybeStartFallback,
      stopFallback: stopFallback,
      checkFreshness: checkFreshness,
      startCheckLoop: startCheckLoop,
      destroy: destroy,
      /* Test ve simülasyon amaçlı iç fonksiyonlar */
      _handleHaremPayload: handleHaremPayload,
      _claimLeadership: claimLeadership,
      _isLeaderActive: isLeaderActive
    };
  }

  return {
    isCloudFresh: isCloudFresh,
    create: create
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = FallbackManager;
}
