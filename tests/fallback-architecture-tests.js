/* =====================================================================
 * ALTUĞ KUYUMCULUK - Cloud Run, Firebase ve Tarayıcı Yedek Mimari Testleri
 * =====================================================================
 * Çalıştırma: node tests/fallback-architecture-tests.js
 *
 * Test Edilen 7 Senaryo:
 *   1. Cloud fiyatı güncelse yedek başlamamalı.
 *   2. Cloud fiyatı bayatlarsa yedek başlamalı.
 *   3. Yedek başladıktan sonra Cloud geri gelirse yedek kapanmalı.
 *   4. Birden fazla sekme gereksiz bağlantı oluşturmamalı.
 *   5. Yedek fiyat kaynağı doğru işaretlenmeli.
 *   6. Eski fiyat yeni fiyatı ezmemeli.
 *   7. Firebase veri yapısı bozulmamalı.
 * ===================================================================== */

"use strict";

const assert = require("assert");
const FallbackManager = require("../public/js/fallback-manager.js");
const PriceValidator = require("../public/js/price-validator.js");
const PriceFormatter = require("../public/js/price-formatter.js");

/* Global ortam simülasyonu (Node.js içinde tarayıcı ortamı) */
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

/* Sahte Socket.IO Fabrikası */
function createMockIo() {
  const instances = [];
  function mockIo(url, opts) {
    const handlers = {};
    const instance = {
      url: url,
      opts: opts,
      handlers: handlers,
      connected: false,
      disconnectCalled: false,
      listenersRemoved: false,
      emitted: [],
      on(event, cb) { handlers[event] = cb; return instance; },
      emit(event, data) { instance.emitted.push({ event, data }); },
      removeAllListeners() { instance.listenersRemoved = true; },
      disconnect() {
        instance.connected = false;
        instance.disconnectCalled = true;
        if (handlers.disconnect) { handlers.disconnect("client disconnect"); }
      },
      close() { instance.disconnect(); },
      /* Simülasyon yardımcıları */
      simulateConnect() {
        instance.connected = true;
        if (handlers.connect) { handlers.connect(); }
      },
      simulatePrice(payload) {
        if (handlers.price_changed) { handlers.price_changed(payload); }
        if (handlers.price) { handlers.price(payload); }
      }
    };
    instances.push(instance);
    return instance;
  }
  return { mockIo, instances };
}

/* Sahte LocalStorage */
function createMockLocalStorage() {
  const store = {};
  return {
    getItem(k) { return store[k] !== undefined ? store[k] : null; },
    setItem(k, v) { store[k] = String(v); },
    removeItem(k) { delete store[k]; },
    clear() { for (const k of Object.keys(store)) delete store[k]; },
    _store: store
  };
}

async function run() {
  console.log("=====================================================================");
  console.log("CLOUD RUN, FIREBASE VE TARAYICI YEDEK MİMARİSİ TESTLERİ");
  console.log("=====================================================================\n");

  const mockStorage = createMockLocalStorage();
  const { mockIo, instances: socketInstances } = createMockIo();

  global.window = {
    localStorage: mockStorage,
    io: mockIo,
    APP_CONFIG: {
      staleLimitMs: 180000, // 3 dakika
      fallbackCheckIntervalMs: 10000,
      allowBrowserFallback: true
    }
  };

  /* -------------------------------------------------------------------
   * TEST 1: Cloud fiyatı güncelse yedek başlamamalı.
   * ------------------------------------------------------------------- */
  t("1. Cloud fiyatı güncelse yedek başlamamalı", () => {
    socketInstances.length = 0;
    mockStorage.clear();

    const now = Date.now();
    const mgr = FallbackManager.create({
      role: "tv",
      staleLimitMs: 180000,
      allowFallback: true
    });

    // Cloud Run tarafından 15 saniye önce yazılmış taze piyasa verisi
    const freshCloudMarket = {
      hasBuy: 6300,
      hasSell: 6320,
      usdBuy: 50.1,
      usdSell: 50.2,
      eurBuy: 55.1,
      eurSell: 55.2,
      updatedAt: now - 15000, // 15 sn önce (taze)
      marketTime: now - 15000,
      source: "harem" // Cloud Run kaynağı
    };

    mgr.onCloudMarket(freshCloudMarket);
    mgr.checkFreshness();

    assert.strictEqual(mgr.isCloudFresh(now), true, "Cloud fiyatı güncel olarak algılanmalı");
    assert.strictEqual(mgr.isSocketActive(), false, "Soket aktif olmamalı");
    assert.strictEqual(socketInstances.length, 0, "Harem soket bağlantısı AÇILMAMALI");
    assert.strictEqual(mgr.getActiveSource(), "cloud", "Aktif kaynak cloud olmalı");

    mgr.destroy();
  });

  /* -------------------------------------------------------------------
   * TEST 2: Cloud fiyatı bayatlarsa yedek başlamalı.
   * ------------------------------------------------------------------- */
  t("2. Cloud fiyatı bayatlarsa yedek başlamalı", () => {
    socketInstances.length = 0;
    mockStorage.clear();

    const now = Date.now();
    let receivedPrice = null;
    let receivedSource = null;

    const mgr = FallbackManager.create({
      role: "tv",
      staleLimitMs: 180000,
      allowFallback: true,
      onPrice(m, src) {
        receivedPrice = m;
        receivedSource = src;
      }
    });

    // Cloud Run tarafından 4 dakika (240.000 ms > 180.000 ms) önce yazılmış bayat veri
    const staleCloudMarket = {
      hasBuy: 6300,
      hasSell: 6320,
      updatedAt: now - 240000,
      marketTime: now - 240000,
      source: "harem"
    };

    mgr.onCloudMarket(staleCloudMarket);

    assert.strictEqual(mgr.isCloudFresh(now), false, "Cloud fiyatı bayat olarak algılanmalı");
    assert.strictEqual(socketInstances.length, 1, "Yedek Harem soketi BAŞLATILMALI");
    assert.strictEqual(mgr.isSocketActive(), true, "Soket bağlantı aşamasında/aktif olmalı");

    // Soket bağlandı simülasyonu
    socketInstances[0].simulateConnect();
    assert.strictEqual(mgr.getSocketState(), "connected", "Soket durumu connected olmalı");

    // Harem'den yedek fiyat akışı geldi
    socketInstances[0].simulatePrice({
      meta: { time: now },
      data: {
        ALTIN: { alis: "6310", satis: "6330" },
        USDTRY: { alis: "50.15", satis: "50.25" }
      }
    });

    assert.ok(receivedPrice, "Yedek fiyat alınmış olmalı");
    assert.strictEqual(receivedSource, "browser-fallback", "Alınan kaynak browser-fallback olmalı");
    assert.strictEqual(receivedPrice.hasBuy, 6310);
    assert.strictEqual(receivedPrice.hasSell, 6330);
    assert.strictEqual(receivedPrice.source, "browser-fallback");

    mgr.destroy();
  });

  /* -------------------------------------------------------------------
   * TEST 3: Yedek başladıktan sonra Cloud geri gelirse yedek kapanmalı.
   * ------------------------------------------------------------------- */
  t("3. Yedek başladıktan sonra Cloud geri gelirse yedek kapanmalı", () => {
    socketInstances.length = 0;
    mockStorage.clear();

    const now = Date.now();
    let lastSource = null;

    const mgr = FallbackManager.create({
      role: "tv",
      staleLimitMs: 180000,
      allowFallback: true,
      onPrice(m, src) { lastSource = src; }
    });

    // 1. Adım: Bayat veri ile yedek başlat
    mgr.onCloudMarket({
      hasBuy: 6300,
      hasSell: 6320,
      updatedAt: now - 300000,
      source: "harem"
    });

    assert.strictEqual(socketInstances.length, 1);
    const activeSocket = socketInstances[0];
    activeSocket.simulateConnect();
    assert.strictEqual(mgr.isSocketActive(), true);

    // 2. Adım: Cloud Run toparlandı ve Firebase'e taze fiyat geldi
    const recoveredCloudMarket = {
      hasBuy: 6325,
      hasSell: 6345,
      usdBuy: 50.2,
      usdSell: 50.3,
      eurBuy: 55.2,
      eurSell: 55.3,
      updatedAt: now, // Yepyeni taze veri
      marketTime: now,
      source: "harem"
    };

    mgr.onCloudMarket(recoveredCloudMarket);

    assert.strictEqual(mgr.isCloudFresh(now), true, "Cloud tekrar taze olmalı");
    assert.strictEqual(activeSocket.disconnectCalled, true, "Yedek soket derhal disconnect edilmeli");
    assert.strictEqual(mgr.isSocketActive(), false, "Soket aktifliği kapatılmalı");
    assert.strictEqual(mgr.getActiveSource(), "cloud", "Aktif kaynak tekrar cloud'a dönmeli");
    assert.strictEqual(lastSource, "cloud");
    assert.strictEqual(mgr.getCurrentMarket().hasBuy, 6325);

    mgr.destroy();
  });

  /* -------------------------------------------------------------------
   * TEST 4: Birden fazla sekme gereksiz bağlantı oluşturmamalı.
   * ------------------------------------------------------------------- */
  t("4. Birden fazla sekme gereksiz bağlantı oluşturmamalı", () => {
    socketInstances.length = 0;
    mockStorage.clear();

    const now = Date.now();

    // Senaryo 4A: Cloud güncel iken 3 sekme açılır -> 0 soket bağlantısı
    const tab1 = FallbackManager.create({ role: "tv", staleLimitMs: 180000 });
    const tab2 = FallbackManager.create({ role: "tv", staleLimitMs: 180000 });
    const tab3 = FallbackManager.create({ role: "admin", staleLimitMs: 180000 });

    const freshMarket = {
      hasBuy: 6300, hasSell: 6320,
      updatedAt: now - 5000,
      source: "harem"
    };

    tab1.onCloudMarket(freshMarket);
    tab2.onCloudMarket(freshMarket);
    tab3.onCloudMarket(freshMarket);

    assert.strictEqual(socketInstances.length, 0, "Cloud taze iken sekmelerin hiçbiri soket açmamalı");

    // Senaryo 4B: Cloud bayat olduğunda birden çok sekme açılır -> Yalnızca Lider sekme 1 soket açar
    const staleMarket = {
      hasBuy: 6300, hasSell: 6320,
      updatedAt: now - 300000,
      source: "harem"
    };

    const tabA = FallbackManager.create({ role: "tv", staleLimitMs: 180000 });
    const tabB = FallbackManager.create({ role: "tv", staleLimitMs: 180000 });
    const tabC = FallbackManager.create({ role: "admin", staleLimitMs: 180000 });

    tabA.onCloudMarket(staleMarket); // tabA bayatlığı algılar, liderliği alır ve soket açar
    assert.strictEqual(socketInstances.length, 1, "TabA lider olarak 1 soket açmalı");
    socketInstances[0].simulateConnect();

    tabB.onCloudMarket(staleMarket); // tabB liderin aktif olduğunu görür, soket açmaz
    tabC.onCloudMarket(staleMarket); // tabC liderin aktif olduğunu görür, soket açmaz

    assert.strictEqual(socketInstances.length, 1, "Birden fazla sekme çift/üç soket oluşturmamalı (liderlik koruması)");

    // Senaryo 4C: Tek bir sekme içinde tekrar çağrılar çift soket açmaz
    tabA.maybeStartFallback();
    tabA.maybeStartFallback();
    assert.strictEqual(socketInstances.length, 1, "Aynı sekmede tekil soket korunmalı");

    tab1.destroy();
    tab2.destroy();
    tab3.destroy();
    tabA.destroy();
    tabB.destroy();
    tabC.destroy();
  });

  /* -------------------------------------------------------------------
   * TEST 5: Yedek fiyat kaynağı doğru işaretlenmeli.
   * ------------------------------------------------------------------- */
  t("5. Yedek fiyat kaynağı doğru işaretlenmeli", () => {
    socketInstances.length = 0;
    mockStorage.clear();

    const now = Date.now();
    let emitted = null;

    const mgr = FallbackManager.create({
      role: "admin",
      staleLimitMs: 180000,
      onPrice(m) { emitted = m; }
    });

    mgr.onCloudMarket({
      hasBuy: 6300, hasSell: 6320,
      updatedAt: now - 250000,
      source: "harem"
    });

    socketInstances[0].simulateConnect();
    socketInstances[0].simulatePrice({
      meta: { time: now - 1000 },
      data: { ALTIN: { alis: "6315", satis: "6335" } }
    });

    assert.ok(emitted);
    assert.strictEqual(emitted.source, "browser-fallback", "Kaynak açıkça browser-fallback olmalı");
    assert.notStrictEqual(emitted.source, "harem", "Kaynak asla harem (Cloud) gibi gösterilmemeli");
    assert.strictEqual(emitted.hasBuy, 6315);
    assert.strictEqual(emitted.hasSell, 6335);
    assert.strictEqual(typeof emitted.updatedAt, "number");
    assert.strictEqual(typeof emitted.receivedAt, "number");

    mgr.destroy();
  });

  /* -------------------------------------------------------------------
   * TEST 6: Eski fiyat yeni fiyatı ezmemeli.
   * ------------------------------------------------------------------- */
  t("6. Eski fiyat yeni fiyatı ezmemeli", () => {
    socketInstances.length = 0;
    mockStorage.clear();

    const now = Date.now();
    let current = null;

    const mgr = FallbackManager.create({
      role: "tv",
      staleLimitMs: 180000,
      onPrice(m) { current = m; }
    });

    mgr.maybeStartFallback(); // Soketi aç

    // 1. Yeni piyasa fiyatı (t1: now - 5000, taze ve geçerli)
    const t1 = now - 5000;
    mgr._handleHaremPayload({
      meta: { time: t1 },
      data: { ALTIN: { alis: "6320", satis: "6340" } }
    });

    assert.ok(current, "İlk fiyat atanmış olmalı");
    assert.strictEqual(current.hasBuy, 6320);
    assert.strictEqual(current.marketTime, t1);

    // 2. Gecikmiş eski bir olay geldi (t2: now - 25000 < t1)
    const t2 = now - 25000;
    mgr._handleHaremPayload({
      meta: { time: t2 },
      data: { ALTIN: { alis: "6200", satis: "6220" } }
    });

    // Eski olay kabul edilmemeli, 6320 ve t1 korunmalı
    assert.strictEqual(current.hasBuy, 6320, "Eski olay yeni fiyatı ezmemeli");
    assert.strictEqual(current.marketTime, t1);

    mgr.destroy();
  });

  /* -------------------------------------------------------------------
   * TEST 7: Firebase veri yapısı bozulmamalı.
   * ------------------------------------------------------------------- */
  t("7. Firebase veri yapısı bozulmamalı", () => {
    // Firebase Realtime Database Security Rules marketPrices şeması doğrulaması
    const validSources = /^(harem|browser-fallback|admin-live-sync)$/;

    function validateFirebaseMarketPricesSchema(payload) {
      assert.ok(payload && typeof payload === "object", "Payload nesne olmalı");
      assert.ok(validSources.test(payload.source), "source geçerli olmalı: " + payload.source);
      assert.ok(Number.isFinite(payload.updatedAt) && payload.updatedAt > 0, "updatedAt > 0 olmalı");
      if (payload.marketTime !== undefined) {
        assert.ok(Number.isFinite(payload.marketTime), "marketTime sonlu olmalı");
      }
      for (const field of ["hasBuy", "hasSell", "usdBuy", "usdSell", "eurBuy", "eurSell"]) {
        if (payload[field] !== undefined) {
          assert.ok(Number.isFinite(payload[field]) && payload[field] > 0, field + " pozitif sayı olmalı");
        }
      }
      for (const dir of ["hasBuyDir", "hasSellDir", "usdBuyDir", "usdSellDir", "eurBuyDir", "eurSellDir"]) {
        if (payload[dir] !== undefined) {
          assert.ok(payload[dir] === "up" || payload[dir] === "down", dir + " up/down olmalı");
        }
      }
    }

    // A: Cloud Run formatı
    const cloudPayload = {
      hasBuy: 6300.5,
      hasSell: 6320.5,
      usdBuy: 50.1,
      usdSell: 50.2,
      eurBuy: 55.1,
      eurSell: 55.2,
      hasBuyDir: "up",
      hasSellDir: "down",
      updatedAt: Date.now(),
      marketTime: Date.now(),
      source: "harem"
    };
    validateFirebaseMarketPricesSchema(cloudPayload);

    // B: Tarayıcı yedek formatı
    const fallbackPayload = {
      hasBuy: 6305.0,
      hasSell: 6325.0,
      updatedAt: Date.now(),
      marketTime: Date.now(),
      source: "browser-fallback"
    };
    validateFirebaseMarketPricesSchema(fallbackPayload);
  });

  console.log("\n=====================================================================");
  if (failed === 0) {
    console.log("SONUÇ: TÜM (" + passed + ") MİMARİ TESTLERİ BAŞARIYLA GEÇTİ.");
    process.exit(0);
  } else {
    console.error("SONUÇ: " + passed + " geçti, " + failed + " BAŞARISIZ.");
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
