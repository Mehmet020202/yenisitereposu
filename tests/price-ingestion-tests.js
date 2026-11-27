/* =====================================================================
 * ALTUĞ KUYUMCULUK - Bulut Fiyat Toplama (Cloud Run) çevrimdışı testleri
 * =====================================================================
 * Çalıştırma:  node tests/price-ingestion-tests.js
 *
 * ÖNEMLİ: Bu testler GERÇEK Firebase veya Cloud Run'a BAĞLANMAZ.
 *   - ./firebase-writer modülü sahte (in-memory) bir yazıcıyla değiştirilir.
 *   - socket.io-client sahte bir socket ile değiştirilir; ağa çıkılmaz.
 *   - http.createServer sahte sunucuya çevrilir; port açılmaz.
 *   - FB_* ortam değişkenleri silinir; sahte modül devreye girmezse
 *     index.js "Eksik Firebase yapılandırması" ile erken durur (güvenli).
 * ===================================================================== */

"use strict";

const assert = require("assert");
const path = require("path");
const Module = require("module");
const http = require("http");

const HaremMap = require("../cloud/price-ingestion/harem-map.js");
const INDEX_PATH = path.resolve(__dirname, "../cloud/price-ingestion/index.js");

/* Gerçek bulut kimlik bilgileriyle yanlışlıkla bağlantı kurulmasını engelle. */
["FB_PROJECT_ID", "FB_CLIENT_EMAIL", "FB_PRIVATE_KEY", "FB_DATABASE_URL", "FB_API_KEY"]
  .forEach((name) => { delete process.env[name]; });
process.env.PORT = "0";
process.env.HAREM_SOCKET_URL = "http://127.0.0.1:9";

/* ---------------- Sahte Firebase yazıcısı (ağ yok) ---------------- */
const writes = [];
const statuses = [];
let failNextWrite = false;
let fbStubUsed = false;

const fakeFb = {
  validateConfig() { fbStubUsed = true; },
  async readCurrentMarket() {
    return {
      hasBuy: 6300, hasSell: 6320,
      usdBuy: 50, usdSell: 50.2,
      eurBuy: 55, eurSell: 55.2
    };
  },
  async writeMarketPrices(partial, serverTime) {
    const failed = failNextWrite;
    failNextWrite = false;
    writes.push({ partial: partial, serverTime: serverTime, failed: failed });
    if (failed) { throw new Error("simulated firebase failure"); }
  },
  async writeConnectionStatus(state) { statuses.push(state); }
};

/* ---------------- Sahte Socket.IO (ağ yok) ---------------- */
const sockets = [];
let ioStubUsed = false;

function fakeIo() {
  ioStubUsed = true;
  const handlers = {};
  const socket = {
    handlers: handlers,
    anyHandler: null,
    on(event, cb) { handlers[event] = cb; },
    onAny(cb) { socket.anyHandler = cb; },
    emit() {},
    disconnect() {}
  };
  sockets.push(socket);
  return socket;
}

/* ---------------- Sahte HTTP sunucusu (port yok) ---------------- */
let httpStubUsed = false;
const originalCreateServer = http.createServer;
http.createServer = function () {
  httpStubUsed = true;
  return {
    on() { return this; },
    listen(port, cb) { if (typeof cb === "function") { cb(); } return this; },
    close(cb) { if (typeof cb === "function") { cb(); } }
  };
};

/* ---------------- Modül yönlendirme ---------------- */
const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (parent && path.resolve(parent.filename) === INDEX_PATH) {
    if (request === "./firebase-writer") { return fakeFb; }
    if (request === "socket.io-client") { return { io: fakeIo }; }
  }
  return originalLoad.apply(this, arguments);
};

/* ---------------- Zamanlayıcılar ---------------- */
const originalSetInterval = global.setInterval;
const originalSetTimeout = global.setTimeout;
const timers = [];
let heartbeat = null;

global.setInterval = function (fn, ms) {
  if (ms === 60000) { heartbeat = fn; }
  return { unref() {} };
};
global.setTimeout = function (fn, ms) {
  timers.push({ fn: fn, ms: ms });
  return { unref() {} };
};

/* ---------------- Uygulama loglarını test çıktısından ayır ---------------- */
const appLogs = [];
const out = { log: console.log, warn: console.warn, error: console.error };
console.log = (...args) => appLogs.push(args.map(String).join(" "));
console.warn = (...args) => appLogs.push(args.map(String).join(" "));
console.error = (...args) => appLogs.push(args.map(String).join(" "));

require(INDEX_PATH);
http.createServer = originalCreateServer;

/* ---------------- Test altyapısı ---------------- */
const tick = () => new Promise((resolve) => setImmediate(resolve))
  .then(() => new Promise((resolve) => setImmediate(resolve)));

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try {
    await fn();
    passed++;
    out.log("PASS  " + name);
  } catch (e) {
    failed++;
    out.error("FAIL  " + name + " :: " + (e && e.message ? e.message : e));
  }
}

function send(payload, via) {
  const socket = sockets[sockets.length - 1];
  return socket.handlers[via || "price_changed"](payload);
}

let virtualTime = Date.now();
const nextTime = () => (virtualTime += 1000);

async function run() {
  await tick();
  assert.strictEqual(sockets.length, 1, "Harem socket'i olusturulmadi");
  await sockets[0].handlers.connect();
  await tick();

  /* ---------- 1) HaremMap import ---------- */
  await t("HaremMap import testi: modul beklenen export'lari sunuyor", () => {
    assert.strictEqual(typeof HaremMap, "object");
    for (const name of ["normalizeMarketTime", "isFeedSilent", "mapPriceMessage",
      "validateFieldPair", "toNumber"]) {
      assert.strictEqual(typeof HaremMap[name], "function", name + " export edilmiyor");
    }
    assert.deepStrictEqual(Object.keys(HaremMap.FIELD_MAP).sort(), ["ALTIN", "EURTRY", "USDTRY"]);
    assert.strictEqual(HaremMap.FIELD_MAP.ALTIN.targetBuy, "hasBuy");
    assert.strictEqual(HaremMap.FIELD_MAP.USDTRY.targetSell, "usdSell");
    assert.strictEqual(HaremMap.FIELD_MAP.EURTRY.targetBuy, "eurBuy");
  });

  /* ---------- 2) normalizeMarketTime ---------- */
  await t("normalizeMarketTime testi: gecerli, sapan ve eksik zaman", () => {
    const now = Date.now();
    assert.strictEqual(HaremMap.normalizeMarketTime(now - 5000, now, 180000), now - 5000);
    assert.strictEqual(HaremMap.normalizeMarketTime(String(now - 5000), now, 180000), now - 5000);
    assert.strictEqual(HaremMap.normalizeMarketTime(now - 6 * 60 * 60 * 1000, now, 180000), now);
    assert.strictEqual(HaremMap.normalizeMarketTime(now + 10 * 60 * 1000, now, 180000), now);
    assert.strictEqual(HaremMap.normalizeMarketTime(undefined, now, 180000), now);
    assert.strictEqual(HaremMap.normalizeMarketTime("abc", now, 180000), now);
    /* maxSkewMs <= 0 -> varsayilan 180 sn kullanilir. */
    assert.strictEqual(HaremMap.normalizeMarketTime(now - 5000, now, 0), now - 5000);
    const fallback = HaremMap.normalizeMarketTime(now, NaN, 180000);
    assert.ok(Number.isFinite(fallback));
    assert.ok(Math.abs(fallback - Date.now()) < 1000);
  });

  /* ---------- 3) ALTIN ---------- */
  await t("ALTIN mesaji isleme testi: alis/satis + yon alanlari", async () => {
    const before = writes.length;
    const payload = {
      meta: { time: nextTime() },
      data: {
        ALTIN: {
          alis: "6369.490", satis: "6391.270",
          dir: { alis_dir: "up", satis_dir: "down" }
        }
      }
    };
    send(payload);
    await tick();

    assert.strictEqual(writes.length, before + 1, "ALTIN fiyati yazilmadi");
    const w = writes[before];
    assert.strictEqual(w.partial.hasBuy, 6369.49);
    assert.strictEqual(w.partial.hasSell, 6391.27);
    assert.strictEqual(w.partial.hasBuyDir, "up");
    assert.strictEqual(w.partial.hasSellDir, "down");
    assert.strictEqual(w.partial.usdBuy, undefined);
    assert.strictEqual(w.partial.eurBuy, undefined);
    assert.strictEqual(w.serverTime, payload.meta.time, "meta.time normalize edilmedi");
  });

  /* ---------- 4) USDTRY ---------- */
  await t("USDTRY mesaji isleme testi: yalniz usd alanlari", async () => {
    const before = writes.length;
    send({ meta: { time: nextTime() }, data: { USDTRY: { alis: "50.0700", satis: "50.1500" } } });
    await tick();

    assert.strictEqual(writes.length, before + 1, "USDTRY fiyati yazilmadi");
    const p = writes[before].partial;
    assert.deepStrictEqual(Object.keys(p).sort(), ["usdBuy", "usdSell"]);
    assert.strictEqual(p.usdBuy, 50.07);
    assert.strictEqual(p.usdSell, 50.15);
  });

  /* ---------- 5) EURTRY ---------- */
  await t("EURTRY mesaji isleme testi: yalniz eur alanlari", async () => {
    const before = writes.length;
    send({ meta: { time: nextTime() }, data: { EURTRY: { alis: "55.8530", satis: "56.0050" } } });
    await tick();

    assert.strictEqual(writes.length, before + 1, "EURTRY fiyati yazilmadi");
    const p = writes[before].partial;
    assert.deepStrictEqual(Object.keys(p).sort(), ["eurBuy", "eurSell"]);
    assert.strictEqual(p.eurBuy, 55.853);
    assert.strictEqual(p.eurSell, 56.005);
  });

  /* ---------- 6) Bozuk mesajlar ---------- */
  await t("bozuk mesaj testi: yazim uretmez, istisna firlatmaz", async () => {
    const before = writes.length;
    const badPayloads = [
      null, undefined, "metin", 42, true, [],
      {},
      { data: { BILINMEYEN: { alis: "1", satis: "2" } } },
      { data: { ALTIN: { alis: "abc", satis: Infinity } } },
      { data: { ALTIN: { alis: NaN, satis: -1 } } },
      { data: { ALTIN: { alis: "", satis: " " } } },
      { data: { ALTIN: null } },
      { data: { ALTIN: "bozuk" } }
    ];
    for (const payload of badPayloads) {
      assert.doesNotThrow(() => send(payload), "bozuk mesaj istisna firlatti");
    }

    /* Hata firlatan ust seviye getter da servisi durdurmamali. */
    const boomTop = {};
    Object.defineProperty(boomTop, "data", {
      enumerable: true,
      get() { throw new Error("data getter patladi"); }
    });
    assert.doesNotThrow(() => send(boomTop), "ust seviye getter istisnasi sizdi");

    await tick();
    assert.strictEqual(writes.length, before, "bozuk mesaj yazim uretti");

    /* Tamamen gecersiz mesaj lastMarketTime'i ilerletmemeli: sonraki
     * gecerli mesaj (daha kucuk meta.time ile) hala kabul edilmeli. */
    send({ meta: { time: nextTime() + 5000 }, data: { ALTIN: { alis: 0, satis: 0 } } });
    await tick();
    assert.strictEqual(writes.length, before);
    send({ meta: { time: nextTime() }, data: { ALTIN: { alis: "6360", satis: "6380" } } });
    await tick();
    assert.strictEqual(writes.length, before + 1, "gecersiz mesaj sonraki gecerli mesaji engelledi");
    assert.strictEqual(writes[before].partial.hasBuy, 6360);
  });

  /* ---------- 7) Eksik alis/satis ---------- */
  await t("eksik alis/satis testi: yalniz mevcut ve gecerli taraf yazilir", async () => {
    let before = writes.length;
    send({ meta: { time: nextTime() }, data: { ALTIN: { satis: "6395" } } });
    await tick();
    assert.strictEqual(writes.length, before + 1, "yalniz satis mesaji yazilmadi");
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasSell"]);
    assert.strictEqual(writes[before].partial.hasSell, 6395);

    before = writes.length;
    send({ meta: { time: nextTime() }, data: { ALTIN: { alis: "6315" } } });
    await tick();
    assert.strictEqual(writes.length, before + 1, "yalniz alis mesaji yazilmadi");
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasBuy"]);
    assert.strictEqual(writes[before].partial.hasBuy, 6315);

    /* Gecersiz alis, gecerli satisi engellememeli. */
    before = writes.length;
    send({ meta: { time: nextTime() }, data: { ALTIN: { alis: 0, satis: "6396" } } });
    await tick();
    assert.strictEqual(writes.length, before + 1);
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasSell"]);
    assert.strictEqual(writes[before].partial.hasSell, 6396);
  });

  /* ---------- 8) Hata sonrasi servis ---------- */
  await t("hata sonrasi servis testi: bozuk sembol/Firebase hatasi akisi durdurmaz", async () => {
    /* Bir sembolun getter'i patlasa bile diger semboller yazilir. */
    const boomUsd = {};
    Object.defineProperty(boomUsd, "alis", {
      enumerable: true,
      get() { throw new Error("getter patladi"); }
    });
    let before = writes.length;
    assert.doesNotThrow(() => send({
      meta: { time: nextTime() },
      data: {
        ALTIN: { alis: "6316", satis: "6336" },
        USDTRY: boomUsd,
        EURTRY: { alis: "55.90", satis: "56.05" }
      }
    }));
    await tick();
    assert.strictEqual(writes.length, before + 1, "saglam semboller yazilmadi");
    assert.deepStrictEqual(
      Object.keys(writes[before].partial).sort(),
      ["eurBuy", "eurSell", "hasBuy", "hasSell"]
    );

    /* Firebase yazimi hata firlatsa da servis devam etmeli. */
    failNextWrite = true;
    before = writes.length;
    send({ meta: { time: nextTime() }, data: { ALTIN: { alis: "6317", satis: "6337" } } });
    await tick();
    assert.strictEqual(writes.length, before + 1);
    assert.strictEqual(writes[before].failed, true, "Firebase hata simulasyonu calismadi");

    before = writes.length;
    send({ meta: { time: nextTime() }, data: { ALTIN: { alis: "6318", satis: "6338" } } });
    await tick();
    assert.strictEqual(writes.length, before + 1, "hata sonrasi fiyat akisi durdu");
    assert.strictEqual(writes[before].failed, false);
    assert.strictEqual(writes[before].partial.hasBuy, 6318);

    /* Socket ve dinleyiciler hala yerinde. */
    const socket = sockets[sockets.length - 1];
    assert.strictEqual(typeof socket.handlers.price_changed, "function");
    assert.strictEqual(typeof socket.handlers.price, "function");
    assert.strictEqual(typeof heartbeat, "function");
  });

  /* ---------- 9) İzolasyon kanıtı ---------- */
  await t("izolasyon testi: gercek Firebase/Cloud Run/socket kullanilmadi", () => {
    assert.strictEqual(fbStubUsed, true, "sahte firebase-writer devreye girmedi");
    assert.strictEqual(ioStubUsed, true, "sahte socket.io-client devreye girmedi");
    assert.strictEqual(httpStubUsed, true, "sahte HTTP sunucusu devreye girmedi");
    assert.ok(sockets.length >= 1);
    assert.ok(writes.length >= 1);
  });

  /* ===================================================================
   * FİYAT DOĞRULAMA VE MAX_JUMP_RATIO GÜVENLİK TESTLERİ (11 SENARYO)
   * =================================================================== */

  /* 1. MAX_JUMP_RATIO normal değer */
  await t("1. MAX_JUMP_RATIO normal değer: ondalık sayı ve varsayılan kabul edilir", () => {
    assert.strictEqual(HaremMap.parseMaxJumpRatio("0.30"), 0.30);
    assert.strictEqual(HaremMap.parseMaxJumpRatio("0.25"), 0.25);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(0.20), 0.20);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(undefined), 0.30);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(null), 0.30);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(""), 0.30);
    assert.strictEqual(HaremMap.resolveJumpLimit(0.25), 0.25);
    assert.strictEqual(HaremMap.resolveJumpLimit("0.25"), 0.25);
  });

  /* 2. MAX_JUMP_RATIO abc */
  await t("2. MAX_JUMP_RATIO abc: metin değerlerde RangeError fırlatılır, koruma asla devre dışı kalmaz", () => {
    assert.throws(() => HaremMap.parseMaxJumpRatio("abc"), /MAX_JUMP_RATIO sayisal degil/);
    assert.throws(() => HaremMap.parseMaxJumpRatio("0.3abc"), /MAX_JUMP_RATIO sayisal degil/);
    assert.throws(() => HaremMap.parseMaxJumpRatio("foo_bar"), /MAX_JUMP_RATIO sayisal degil/);
    /* Gecersiz esik degeri sicrama kontrolunu sessizce devre disi birakamaz; varsayilana doner */
    assert.strictEqual(HaremMap.resolveJumpLimit("abc"), 0.30);
    assert.strictEqual(HaremMap.resolveJumpLimit("0.3abc"), 0.30);
  });

  /* 3. MAX_JUMP_RATIO NaN */
  await t("3. MAX_JUMP_RATIO NaN: NaN kabul edilmez, RangeError fırlatılır", () => {
    assert.throws(() => HaremMap.parseMaxJumpRatio("NaN"), /MAX_JUMP_RATIO sayisal degil/);
    assert.throws(() => HaremMap.parseMaxJumpRatio(NaN), /MAX_JUMP_RATIO sonlu bir sayi degil/);
    assert.strictEqual(HaremMap.resolveJumpLimit(NaN), 0.30);
  });

  /* 4. MAX_JUMP_RATIO Infinity */
  await t("4. MAX_JUMP_RATIO Infinity: Infinity kabul edilmez, RangeError fırlatılır", () => {
    assert.throws(() => HaremMap.parseMaxJumpRatio("Infinity"), /MAX_JUMP_RATIO sayisal degil/);
    assert.throws(() => HaremMap.parseMaxJumpRatio(Infinity), /MAX_JUMP_RATIO sonlu bir sayi degil/);
    assert.throws(() => HaremMap.parseMaxJumpRatio("-Infinity"), /MAX_JUMP_RATIO sayisal degil/);
    assert.throws(() => HaremMap.parseMaxJumpRatio(-Infinity), /MAX_JUMP_RATIO sonlu bir sayi degil/);
    assert.strictEqual(HaremMap.resolveJumpLimit(Infinity), 0.30);
    assert.strictEqual(HaremMap.resolveJumpLimit(-Infinity), 0.30);
  });

  /* 5. MAX_JUMP_RATIO sıfır */
  await t("5. MAX_JUMP_RATIO sıfır: sıfır değeri kabul edilmez, RangeError fırlatılır", () => {
    assert.throws(() => HaremMap.parseMaxJumpRatio("0"), /MAX_JUMP_RATIO sifir veya negatif olamaz/);
    assert.throws(() => HaremMap.parseMaxJumpRatio(0), /MAX_JUMP_RATIO sifir veya negatif olamaz/);
    assert.strictEqual(HaremMap.resolveJumpLimit(0), 0.30);
  });

  /* 6. MAX_JUMP_RATIO negatif */
  await t("6. MAX_JUMP_RATIO negatif: negatif değer kabul edilmez, RangeError fırlatılır", () => {
    assert.throws(() => HaremMap.parseMaxJumpRatio("-0.1"), /MAX_JUMP_RATIO sifir veya negatif olamaz/);
    assert.throws(() => HaremMap.parseMaxJumpRatio(-0.1), /MAX_JUMP_RATIO sifir veya negatif olamaz/);
    assert.throws(() => HaremMap.parseMaxJumpRatio("-5"), /MAX_JUMP_RATIO sifir veya negatif olamaz/);
    assert.strictEqual(HaremMap.resolveJumpLimit(-0.1), 0.30);
  });

  /* 7. Aşırı fiyat sıçraması */
  await t("7. Aşırı fiyat sıçraması: %30 üzeri ani fiyat hareketi reddedilir ve Firebase'e yazılmaz", async () => {
    /* Doğrulama fonksiyonu seviyesinde test */
    const resJumpUp = HaremMap.validateFieldPair("hasBuy", 9500, 6300, 0.30);
    assert.strictEqual(resJumpUp.ok, false);
    assert.ok(resJumpUp.reason.includes("olagan dışi sıçrama"));

    const resJumpDown = HaremMap.validateFieldPair("hasBuy", 3000, 6300, 0.30);
    assert.strictEqual(resJumpDown.ok, false);
    assert.ok(resJumpDown.reason.includes("olagan dışi sıçrama"));

    /* End-to-end socket seviyesinde test: aşırı sıçrama Firebase'e yazılmaz */
    const before = writes.length;
    send({
      meta: { time: nextTime() },
      data: { ALTIN: { alis: "12000", satis: "12500" } } // %90+ sıçrama
    });
    await tick();
    assert.strictEqual(writes.length, before, "Asiri sicrama Firebase'e yazildi");
  });

  /* 8. Normal fiyat değişimi */
  await t("8. Normal fiyat değişimi: olağan piyasa hareketleri kabul edilir ve yazılır", async () => {
    const resNormal = HaremMap.validateFieldPair("hasBuy", 6325, 6300, 0.30);
    assert.strictEqual(resNormal.ok, true);
    assert.strictEqual(resNormal.value, 6325);

    const before = writes.length;
    send({
      meta: { time: nextTime() },
      data: { ALTIN: { alis: "6325", satis: "6345" } }
    });
    await tick();
    assert.strictEqual(writes.length, before + 1, "Normal fiyat degisimi yazilmadi");
    assert.strictEqual(writes[before].partial.hasBuy, 6325);
    assert.strictEqual(writes[before].partial.hasSell, 6345);
  });

  /* 9. Geçersiz alış fiyatı */
  await t("9. Geçersiz alış fiyatı: 0, negatif, NaN, Infinity ve abc alış fiyatları reddedilir", async () => {
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", 0, 6300, 0.30).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", -500, 6300, 0.30).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", NaN, 6300, 0.30).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", Infinity, 6300, 0.30).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", "abc", 6300, 0.30).ok, false);

    /* Geçersiz alış, geçerli satışı engellemez; yalnızca satış yazılır */
    const before = writes.length;
    send({
      meta: { time: nextTime() },
      data: { ALTIN: { alis: "-100", satis: "6350" } }
    });
    await tick();
    assert.strictEqual(writes.length, before + 1);
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasSell"]);
    assert.strictEqual(writes[before].partial.hasSell, 6350);
  });

  /* 10. Geçersiz satış fiyatı */
  await t("10. Geçersiz satış fiyatı: 0, negatif, NaN, Infinity ve abc satış fiyatları reddedilir", async () => {
    assert.strictEqual(HaremMap.validateFieldPair("hasSell", 0, 6320, 0.30).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasSell", -50, 6320, 0.30).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasSell", NaN, 6320, 0.30).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasSell", Infinity, 6320, 0.30).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasSell", "abc", 6320, 0.30).ok, false);

    /* Geçersiz satış, geçerli alışı engellemez; yalnızca alış yazılır */
    const before = writes.length;
    send({
      meta: { time: nextTime() },
      data: { ALTIN: { alis: "6330", satis: 0 } }
    });
    await tick();
    assert.strictEqual(writes.length, before + 1);
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasBuy"]);
    assert.strictEqual(writes[before].partial.hasBuy, 6330);
  });

  /* 11. Hatalı mesaj sonrası önceki fiyatın korunması */
  await t("11. Hatalı mesaj sonrası önceki fiyatın korunması: bozuk veri son geçerli fiyatı bozmaz veya silmez", async () => {
    /* Başlangıçta son yazılan geçerli hasBuy: 6330, hasSell: 6350 */
    const beforeCount = writes.length;

    /* 1. Aşama: Tamamen bozuk / sıçramış mesajlar gönder */
    send({
      meta: { time: nextTime() },
      data: { ALTIN: { alis: "abc", satis: "xyz" } }
    });
    send({
      meta: { time: nextTime() },
      data: { ALTIN: { alis: -9999, satis: 0 } }
    });
    send({
      meta: { time: nextTime() },
      data: { ALTIN: { alis: "50000", satis: "51000" } } // Aşırı sıçrama
    });
    await tick();

    /* Hiçbir bozuk mesaj Firebase'e yazılmamış olmalı */
    assert.strictEqual(writes.length, beforeCount, "Bozuk mesajlar Firebase'e yazilmamali");

    /* 2. Aşama: Ardından normal bir mesaj gönder */
    send({
      meta: { time: nextTime() },
      data: { ALTIN: { alis: "6335", satis: "6355" } }
    });
    await tick();

    /* Normal mesaj kabul edildi ve Firebase'e yazıldı */
    assert.strictEqual(writes.length, beforeCount + 1, "Gecerli mesaj yazilmaliydi");
    const lastWrite = writes[writes.length - 1];
    assert.strictEqual(lastWrite.partial.hasBuy, 6335);
    assert.strictEqual(lastWrite.partial.hasSell, 6355);
  });
}

run()
  .then(() => {
    console.log = out.log;
    console.warn = out.warn;
    console.error = out.error;
    global.setInterval = originalSetInterval;
    global.setTimeout = originalSetTimeout;
    if (failed === 0) {
      out.log("\nTOPLAM: " + passed + " fiyat toplama testi gecti.");
    } else {
      out.error("\nTOPLAM: " + passed + " gecti, " + failed + " basarisiz.");
      out.error("Uygulama loglari (son 5):\n" + appLogs.slice(-5).join("\n"));
      process.exitCode = 1;
    }
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch((error) => {
    console.log = out.log;
    console.warn = out.warn;
    console.error = out.error;
    out.error(error);
    process.exit(1);
  });
