/* =====================================================================
 * ALTUĞ KUYUMCULUK - Veri Merkezi (Yedek 1-2-3) Testleri
 * =====================================================================
 * Çalıştırma: node tests/datacenter-providers-tests.js
 * ===================================================================== */

"use strict";

const assert = require("assert");
const FallbackManager = require("../public/js/fallback-manager.js");
const PriceValidator = require("../public/js/price-validator.js");
const PriceFormatter = require("../public/js/price-formatter.js");
const BackupProviders = require("../cloud/price-ingestion/backup-providers.js");

global.PriceValidator = PriceValidator;
global.PriceFormatter = PriceFormatter;

let passed = 0;
let failed = 0;

function t(name, fn) {
  try {
    fn();
    passed++;
    console.log("PASS  " + name);
  } catch (e) {
    failed++;
    console.error("FAIL  " + name + " :: " + (e && e.message ? e.message : e));
  }
}

function createMockIo() {
  const instances = [];
  function mockIo(url, opts) {
    const handlers = {};
    const instance = {
      url,
      opts,
      handlers,
      connected: false,
      disconnectCalled: false,
      emitted: [],
      on(event, cb) { handlers[event] = cb; return instance; },
      emit(event, data) { instance.emitted.push({ event, data }); },
      removeAllListeners() {},
      disconnect() {
        instance.connected = false;
        instance.disconnectCalled = true;
      },
      close() { instance.disconnect(); },
      simulateConnect() {
        instance.connected = true;
        if (handlers.connect) handlers.connect();
      },
      simulateEvent(ev, data) {
        if (handlers[ev]) handlers[ev](data);
      }
    };
    instances.push(instance);
    return instance;
  }
  return { mockIo, instances };
}

function createMockLocalStorage() {
  const store = {};
  return {
    getItem(k) { return store[k] !== undefined ? store[k] : null; },
    setItem(k, v) { store[k] = String(v); },
    removeItem(k) { delete store[k]; },
    clear() { for (const k of Object.keys(store)) delete store[k]; }
  };
}

function createMockXhr(responses) {
  const requests = [];
  function MockXHR() {
    this.readyState = 0;
    this.status = 0;
    this.responseText = "";
    this.aborted = false;
  }
  MockXHR.prototype.open = function (method, url) {
    this.method = method;
    this.url = url;
  };
  MockXHR.prototype.abort = function () {
    this.aborted = true;
  };
  MockXHR.prototype.send = function () {
    requests.push(this);
    const body = responses[this.url];
    if (body !== undefined) {
      this.readyState = 4;
      this.status = 200;
      this.responseText = body;
      if (this.onreadystatechange) this.onreadystatechange();
    } else {
      this.readyState = 4;
      this.status = 500;
      if (this.onreadystatechange) this.onreadystatechange();
    }
  };
  return { MockXHR, requests };
}

const mockStorage = createMockLocalStorage();
const { mockIo, instances: socketInstances } = createMockIo();

global.window = {
  localStorage: mockStorage,
  io: mockIo,
  APP_CONFIG: {
    staleLimitMs: 180000,
    fallbackCheckIntervalMs: 10000,
    allowBrowserFallback: true,
    maxJumpRatio: 0.30
  }
};

t("1. Yedek 1 (Altin.app) ayrıştırma ve socket akışı", () => {
  socketInstances.length = 0;
  mockStorage.clear();
  let lastMarket = null;

  const mgr = FallbackManager.create({
    role: "admin",
    dataCenter: "altin_app",
    staleLimitMs: 180000,
    onPrice(m) { lastMarket = m; }
  });

  mgr.maybeStartFallback(Date.now());
  assert.strictEqual(socketInstances.length, 1);
  assert.strictEqual(socketInstances[0].url, "https://s.altin.app");

  socketInstances[0].simulateConnect();
  assert.strictEqual(socketInstances[0].emitted[0].event, "us");

  socketInstances[0].simulateEvent("c", "1186|6310.50|6330.25,1114|42.10|42.30,1194|45.50|45.80");
  assert.ok(lastMarket);
  assert.strictEqual(lastMarket.hasBuy, 6310.5);
  assert.strictEqual(lastMarket.hasSell, 6330.25);
  assert.strictEqual(lastMarket.usdBuy, 42.1);
  assert.strictEqual(lastMarket.usdSell, 42.3);
  assert.strictEqual(lastMarket.eurBuy, 45.5);
  assert.strictEqual(lastMarket.eurSell, 45.8);
  assert.strictEqual(lastMarket.provider, "altin_app");
  assert.strictEqual(lastMarket.source, "browser-fallback");

  // Fiyat artışı yön okunu üretmeli
  socketInstances[0].simulateEvent("c", "1186|6320.00|6340.00");
  assert.strictEqual(lastMarket.hasBuyDir, "up");
  assert.strictEqual(lastMarket.hasSellDir, "up");

  mgr.destroy();
});

t("2. Yedek 2 (Canlı Döviz HTTP/HTML) ayrıştırma ve polling akışı", () => {
  socketInstances.length = 0;
  mockStorage.clear();
  const hasHtml = '<div><span cid="1186" dt="bA">6.315,40</span><span cid="1186" dt="amount">6.340,80</span></div>';
  const curHtml = '<div><span cid="1114" dt="bA">42,1250</span><span cid="1114" dt="amount">42,3500</span>' +
    '<span cid="50" dt="bA">45,6000</span><span cid="50" dt="amount">45,9000</span></div>';

  const onsHtml = '<div><span cid="12" dt="bA">3.604,25</span><span cid="12" dt="amount">3.604,78</span></div>';

  const { MockXHR, requests } = createMockXhr({
    "https://canlidoviz.com/altin-fiyatlari/kapali-carsi/has-altin": hasHtml,
    "https://canlidoviz.com/doviz-kurlari/kapali-carsi": curHtml,
    "https://canlidoviz.com/altin-fiyatlari": onsHtml
  });
  global.XMLHttpRequest = MockXHR;

  let lastMarket = null;
  const mgr = FallbackManager.create({
    role: "admin",
    dataCenter: "canlidoviz",
    canlidovizIntervalSec: 60,
    onPrice(m) { lastMarket = m; }
  });

  mgr.maybeStartFallback(Date.now());
  assert.strictEqual(requests.length, 3);
  assert.ok(lastMarket);
  assert.strictEqual(lastMarket.hasBuy, 6315.4);
  assert.strictEqual(lastMarket.hasSell, 6340.8);
  assert.strictEqual(lastMarket.usdBuy, 42.125);
  assert.strictEqual(lastMarket.usdSell, 42.35);
  assert.strictEqual(lastMarket.eurBuy, 45.6);
  assert.strictEqual(lastMarket.eurSell, 45.9);
  assert.strictEqual(lastMarket.onsBuy, 3604.25);
  assert.strictEqual(lastMarket.onsSell, 3604.78);
  assert.strictEqual(lastMarket.provider, "canlidoviz");
  assert.strictEqual(mgr.isSocketActive(), true);

  mgr.destroy();
  delete global.XMLHttpRequest;
});

t("3. Yedek 3 (Anlık Altın / Kapalıçarşı) socket ve JSON ayrıştırma", () => {
  socketInstances.length = 0;
  mockStorage.clear();
  let lastMarket = null;

  const mgr = FallbackManager.create({
    role: "tv",
    dataCenter: "anlik_altin",
    onPrice(m) { lastMarket = m; }
  });

  mgr.maybeStartFallback(Date.now());
  assert.strictEqual(socketInstances.length, 1);
  assert.strictEqual(socketInstances[0].url, "https://socket.anlikaltinfiyatlari.com");
  assert.strictEqual(socketInstances[0].opts.path, "/sio/p7013/socket.io");

  socketInstances[0].simulateConnect();
  socketInstances[0].simulateEvent("kapalicarsi", JSON.stringify({
    HAS: { alis: "6.305,00", satis: "6.325,50" },
    USDTRY: { alis: "42.05", satis: "42.25" },
    EURTRY: { alis: "45.40", satis: "45.70" }
  }));

  assert.ok(lastMarket);
  assert.strictEqual(lastMarket.hasBuy, 6305);
  assert.strictEqual(lastMarket.hasSell, 6325.5);
  assert.strictEqual(lastMarket.usdBuy, 42.05);
  assert.strictEqual(lastMarket.usdSell, 42.25);
  assert.strictEqual(lastMarket.eurBuy, 45.4);
  assert.strictEqual(lastMarket.eurSell, 45.7);
  assert.strictEqual(lastMarket.provider, "anlik_altin");

  mgr.destroy();
});

t("4. Veri merkezi geçişi: Cloud Harem taze olsa bile Yedek 1 seçilince hemen geçer", () => {
  socketInstances.length = 0;
  mockStorage.clear();
  const now = Date.now();

  const mgr = FallbackManager.create({
    role: "tv",
    staleLimitMs: 180000
  });

  // Cloud Run Harem'den taze veri geliyor -> soket açılmaz
  mgr.onCloudMarket({
    hasBuy: 6300,
    hasSell: 6320,
    updatedAt: now - 5000,
    source: "harem",
    provider: "harem"
  });
  assert.strictEqual(socketInstances.length, 0);

  // Admin Yedek 1'i (altin_app) seçti
  mgr.setDataCenter("altin_app");
  assert.strictEqual(mgr.getDataCenter(), "altin_app");
  assert.strictEqual(socketInstances.length, 1);
  assert.strictEqual(socketInstances[0].url, "https://s.altin.app");

  // Admin Yedek 3'e (anlik_altin) geçti -> eski soket kapanır, yeni soket açılır
  mgr.setDataCenter("anlik_altin");
  assert.strictEqual(socketInstances[0].disconnectCalled, true);
  assert.strictEqual(socketInstances.length, 2);
  assert.strictEqual(socketInstances[1].url, "https://socket.anlikaltinfiyatlari.com");

  // Admin Yedek 4'e (elazig_sarrafiye) geçti -> eski soket kapanır, yeni soket açılır
  mgr.setDataCenter("elazig_sarrafiye");
  assert.strictEqual(socketInstances[1].disconnectCalled, true);
  assert.strictEqual(socketInstances.length, 3);
  assert.strictEqual(socketInstances[2].url, "wss://socket-kv.sarrafiye.net");

  // Cloud Run da elazig_sarrafiye'ye geçip taze veri yazarsa tarayıcı soketi kapanır
  mgr.onCloudMarket({
    hasBuy: 6310,
    hasSell: 6330,
    updatedAt: Date.now(),
    source: "harem",
    provider: "elazig_sarrafiye"
  });
  assert.strictEqual(socketInstances[2].disconnectCalled, true);
  assert.strictEqual(mgr.getActiveSource(), "cloud");

  mgr.destroy();
});

t("5. Cloud backup-providers.js ayrıştırıcı eşliği", () => {
  const a = BackupProviders.parseAltinAppPayload("1186|6310|6330,1114|42.1|42.3,1194|45.5|45.8,12|3604.25|3604.78");
  assert.strictEqual(a.hasBuy, 6310);
  assert.strictEqual(a.usdSell, 42.3);
  assert.strictEqual(a.eurBuy, 45.5);
  assert.strictEqual(a.onsBuy, 3604.25);
  assert.strictEqual(a.onsSell, 3604.78);

  const b = BackupProviders.parseCanlidovizHasHtml('<span dt="bA" cid="1186">6.320,50</span><span dt="amount" cid="1186">6.345,00</span><span dt="bA" cid="12">3.604,25</span><span dt="amount" cid="12">3.604,78</span>');
  assert.strictEqual(b.hasBuy, 6320.5);
  assert.strictEqual(b.hasSell, 6345);
  assert.strictEqual(b.onsBuy, 3604.25);
  assert.strictEqual(b.onsSell, 3604.78);

  const c = BackupProviders.parseAnlikAltinPayload({ HAS: { alis: "6300", satis: "6320" }, USDTRY: { alis: "42,00", satis: "42,20" }, ONS: { alis: "3604.95", satis: "3605.10" } });
  assert.strictEqual(c.hasBuy, 6300);
  assert.strictEqual(c.usdBuy, 42);
  assert.strictEqual(c.onsBuy, 3604.95);
  assert.strictEqual(c.onsSell, 3605.10);
});

t("6. FallbackManager ONS ayrıştırıcıları (Altın.app, Canlı Döviz, Anlık Altın)", () => {
  const a = FallbackManager.parseAltinAppPayload("1186|6000|6020,12|3604.10|3604.90");
  assert.strictEqual(a.onsBuy, 3604.1);
  assert.strictEqual(a.onsSell, 3604.9);

  const b = FallbackManager.parseCanlidovizHasHtml('<span cid="12" dt="amount">3.605,79</span>');
  assert.strictEqual(b.onsBuy, 3605.79);
  assert.strictEqual(b.onsSell, 3605.79);

  const c = FallbackManager.parseAnlikAltinPayload({ ONS: { alis: "3604.95", satis: "3604.95" } });
  assert.strictEqual(c.onsBuy, 3604.95);
  assert.strictEqual(c.onsSell, 3604.95);
});

t("7. Yedek 3 (Elazığ Sarrafiye / KUR) socket, yön okları ve price_changed/price_changes akışı", () => {
  socketInstances.length = 0;
  mockStorage.clear();
  let lastMarket = null;

  assert.strictEqual(FallbackManager.normalizeDataCenter("4"), "elazig_sarrafiye");
  assert.strictEqual(FallbackManager.normalizeDataCenter("elazig_sarrafiye"), "elazig_sarrafiye");
  assert.strictEqual(BackupProviders.normalizeDataCenter("4"), "elazig_sarrafiye");
  assert.strictEqual(BackupProviders.normalizeDataCenter("elazig_sarrafiye"), "elazig_sarrafiye");

  const mgr = FallbackManager.create({
    role: "tv",
    dataCenter: "elazig_sarrafiye",
    onPrice(m) { lastMarket = m; }
  });

  mgr.maybeStartFallback(Date.now());
  assert.strictEqual(socketInstances.length, 1);
  assert.strictEqual(socketInstances[0].url, "wss://socket-kv.sarrafiye.net");
  assert.deepStrictEqual(socketInstances[0].opts.transports, ["websocket"]);

  socketInstances[0].simulateConnect();
  const ts1 = Date.now() - 2000;
  socketInstances[0].simulateEvent("price_changed", {
    meta: { time: ts1 },
    data: {
      ALTIN: { alis: "6033.400", satis: "6052.390", dir: { alis_dir: "up", satis_dir: "up" } },
      ONS: { alis: "3597.00", satis: "3597.40", dir: { alis_dir: "up", satis_dir: "up" } },
      USDTRY: { alis: "51.4830", satis: "51.5440", dir: { alis_dir: "up", satis_dir: "down" } },
      EURTRY: { alis: "54.845", satis: "54.987", dir: { alis_dir: "up", satis_dir: "up" } }
    }
  });

  assert.ok(lastMarket);
  assert.strictEqual(lastMarket.hasBuy, 6033.4);
  assert.strictEqual(lastMarket.hasSell, 6052.39);
  assert.strictEqual(lastMarket.onsBuy, 3597);
  assert.strictEqual(lastMarket.onsSell, 3597.4);
  assert.strictEqual(lastMarket.usdBuy, 51.483);
  assert.strictEqual(lastMarket.usdSell, 51.544);
  assert.strictEqual(lastMarket.eurBuy, 54.845);
  assert.strictEqual(lastMarket.eurSell, 54.987);
  assert.strictEqual(lastMarket.hasBuyDir, "up");
  assert.strictEqual(lastMarket.usdSellDir, "down");
  assert.strictEqual(lastMarket.provider, "elazig_sarrafiye");
  assert.strictEqual(lastMarket.source, "browser-fallback");
  assert.strictEqual(lastMarket.marketTime, ts1);

  const ts2 = Date.now();
  socketInstances[0].simulateEvent("price_changes", JSON.stringify({
    meta: { time: ts2 },
    data: {
      ALTIN: { alis: "6035.100", satis: "6054.200", dir: { alis_dir: "up", satis_dir: "down" } }
    }
  }));
  assert.strictEqual(lastMarket.hasBuy, 6035.1);
  assert.strictEqual(lastMarket.hasSell, 6054.2);
  assert.strictEqual(lastMarket.hasSellDir, "down");
  assert.strictEqual(lastMarket.marketTime, ts2);

  mgr.destroy();
});

t("8. Cloud backup-providers.js parseElazigSarrafiyePayload eşliği", () => {
  const wrapped = BackupProviders.parseElazigSarrafiyePayload({
    meta: { time: Date.now() },
    data: {
      ALTIN: { alis: "6037.170", satis: "6055.320" },
      USDTRY: { alis: "51.084", satis: "51.954" },
      EURTRY: { alis: "54.436", satis: "55.383" },
      ONS: { alis: "3600.00", satis: "3600.40" }
    }
  });
  assert.strictEqual(wrapped.hasBuy, 6037.17);
  assert.strictEqual(wrapped.hasSell, 6055.32);
  assert.strictEqual(wrapped.usdBuy, 51.084);
  assert.strictEqual(wrapped.usdSell, 51.954);
  assert.strictEqual(wrapped.eurBuy, 54.436);
  assert.strictEqual(wrapped.eurSell, 55.383);
  assert.strictEqual(wrapped.onsBuy, 3600);
  assert.strictEqual(wrapped.onsSell, 3600.4);

  const directJson = BackupProviders.parseElazigSarrafiyePayload(JSON.stringify({
    ALTIN: { alis: "6.030,50", satis: "6.050,75" },
    ONS: { alis: "3601.20" }
  }));
  assert.strictEqual(directJson.hasBuy, 6030.5);
  assert.strictEqual(directJson.hasSell, 6050.75);
  assert.strictEqual(directJson.onsBuy, 3601.2);
  assert.strictEqual(directJson.onsSell, 3601.2);
});

t("9. PWA pause/resume döngüsü: pause soketi kapatır, resume yeniden açar ve çift tetiklemeyi önler", () => {
  socketInstances.length = 0;
  mockStorage.clear();

  const mgr = FallbackManager.create({
    role: "tv",
    dataCenter: "altin_app",
    staleLimitMs: 180000
  });

  mgr.maybeStartFallback(Date.now());
  assert.strictEqual(socketInstances.length, 1);
  assert.strictEqual(mgr.isSocketActive(), true);

  socketInstances[0].simulateConnect();
  assert.strictEqual(mgr.getSocketState(), "connected");

  // PWA arka plana/BFCache'e alındığında pause() soketi kapatmalı ama kalıcı olarak yok etmemeli
  mgr.pause();
  assert.strictEqual(socketInstances[0].disconnectCalled, true);
  assert.strictEqual(mgr.isSocketActive(), false);
  assert.strictEqual(mgr.getSocketState(), "disconnected");

  // PWA tekrar açıldığında resume() hemen yeni soket açmalı
  mgr.resume();
  assert.strictEqual(socketInstances.length, 2);
  assert.strictEqual(mgr.getSocketState(), "connecting");

  // Aynı anda gelen ikinci resume() çağrısı connecting durumundaki soketi kesmemeli
  mgr.resume();
  assert.strictEqual(socketInstances.length, 2);
  assert.strictEqual(socketInstances[1].disconnectCalled, false);

  mgr.destroy();
  // Kalıcı destroy() sonrası resume() artık yeni soket açmamalı
  mgr.resume();
  assert.strictEqual(socketInstances.length, 2);
});

t("10. Çoklu sekme fiyat paylaşımı: lider sekme fiyatı takipçi sekmeye soket açmadan aktarılır", () => {
  socketInstances.length = 0;
  mockStorage.clear();

  let followerMarket = null;
  const leader = FallbackManager.create({
    role: "admin",
    dataCenter: "altin_app",
    staleLimitMs: 180000
  });
  const follower = FallbackManager.create({
    role: "tv",
    dataCenter: "altin_app",
    staleLimitMs: 180000,
    onPrice(m) { followerMarket = m; }
  });

  // Lider sekme soket açıp bağlanır ve fiyat alır
  leader.maybeStartFallback(Date.now());
  assert.strictEqual(socketInstances.length, 1);
  socketInstances[0].simulateConnect();
  socketInstances[0].simulateEvent("c", "1186|6110.00|6135.00,1114|51.40|51.78,1194|55.00|55.20");

  // Paylaşılan anahtar localStorage'a yazılmış olmalı
  const rawShared = mockStorage.getItem("altug_fallback_shared_market");
  assert.ok(rawShared);

  // Takipçi sekme lider aktif olduğu için 2. soket açmamalı, paylaşılan fiyatı almalı
  follower.checkFreshness(Date.now());
  assert.strictEqual(socketInstances.length, 1);
  assert.ok(followerMarket);
  assert.strictEqual(followerMarket.hasBuy, 6110);
  assert.strictEqual(followerMarket.hasSell, 6135);
  assert.strictEqual(followerMarket.usdBuy, 51.4);
  assert.strictEqual(followerMarket.eurBuy, 55);

  follower.destroy();
  leader.destroy();
});

if (failed > 0) {
  console.error("\nBASARISIZ: " + failed + " test kaldi.");
  process.exit(1);
}
console.log("\nTOPLAM: " + passed + " veri merkezi testi gecti.");
