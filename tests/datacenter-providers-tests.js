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

  // Cloud Run da anlik_altin'a geçip taze veri yazarsa tarayıcı soketi kapanır
  mgr.onCloudMarket({
    hasBuy: 6310,
    hasSell: 6330,
    updatedAt: Date.now(),
    source: "harem",
    provider: "anlik_altin"
  });
  assert.strictEqual(socketInstances[1].disconnectCalled, true);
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

if (failed > 0) {
  console.error("\nBASARISIZ: " + failed + " test kaldi.");
  process.exit(1);
}
console.log("\nTOPLAM: " + passed + " veri merkezi testi gecti.");
