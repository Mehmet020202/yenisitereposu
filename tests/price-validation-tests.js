/* =====================================================================
 * ALTUĞ KUYUMCULUK - Fiyat doğrulama ve MAX_JUMP_RATIO güvenlik testleri
 * =====================================================================
 * Çalıştırma:  node tests/price-validation-tests.js
 *
 * ÖNEMLİ: Bu testler GERÇEK Firebase, GERÇEK Harem bağlantısı veya GERÇEK
 * Cloud Run AÇMAZ.
 *   - socket.io-client sahte socket ile,
 *   - firebase-writer sahte (in-memory) yazıcı ile,
 *   - http.createServer sahte sunucu ile değiştirilir,
 *   - startup testleri ayrı süreçte (child process) koşulur.
 * ===================================================================== */

"use strict";

const assert = require("assert");
const path = require("path");
const Module = require("module");
const http = require("http");
const { spawnSync } = require("child_process");

const HaremMap = require("../cloud/price-ingestion/harem-map.js");
const INDEX_PATH = path.resolve(__dirname, "../cloud/price-ingestion/index.js");

/* Gerçek bulut kimlik bilgileriyle yanlışlıkla bağlantı kurulmasını engelle. */
["FB_PROJECT_ID", "FB_CLIENT_EMAIL", "FB_PRIVATE_KEY", "FB_DATABASE_URL", "FB_API_KEY"]
  .forEach((name) => { delete process.env[name]; });

process.env.PORT = "0";
process.env.MAX_JUMP_RATIO = "0.30";
process.env.HAREM_SOCKET_URL = "http://127.0.0.1:9";
process.env.HAREM_SUBSCRIBE_PROTOCOL = "none";
process.env.LOG_LEVEL = "debug";

/* ---------------- Sahte Firebase yazıcısı (ağ yok) ---------------- */
const writes = [];
let fbStubUsed = false;

const storedBaseline = {
  hasBuy: 6300, hasSell: 6320,
  usdBuy: 50, usdSell: 50.2,
  eurBuy: 55, eurSell: 55.2
};

const fakeFb = {
  validateConfig() { fbStubUsed = true; },
  async readCurrentMarket() { return Object.assign({}, storedBaseline); },
  async writeMarketPrices(partial, serverTime) {
    writes.push({ partial: partial, serverTime: serverTime, at: Date.now() });
  },
  async writeConnectionStatus() {}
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
    on(event, cb) { handlers[event] = cb; return socket; },
    onAny(cb) { socket.anyHandler = cb; },
    emit() {},
    removeAllListeners() {},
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

/* ---------------- Sahte zamanlayıcılar ---------------- */
const originalSetTimeout = global.setTimeout;
const originalSetInterval = global.setInterval;
const originalClearTimeout = global.clearTimeout;
const originalClearInterval = global.clearInterval;
global.setTimeout = function () { return { unref() {} }; };
global.setInterval = function () { return { unref() {} }; };
global.clearTimeout = function () {};
global.clearInterval = function () {};

/* ---------------- Log yakalama ---------------- */
const appLogs = [];
const out = { log: console.log, warn: console.warn, error: console.error };
console.log = (...args) => appLogs.push(args.map(String).join(" "));
console.warn = (...args) => appLogs.push(args.map(String).join(" "));
console.error = (...args) => appLogs.push(args.map(String).join(" "));

/* ---------------- Modül yönlendirme ---------------- */
const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (parent && path.resolve(parent.filename) === INDEX_PATH) {
    if (request === "./firebase-writer") { return fakeFb; }
    if (request === "socket.io-client") { return { io: fakeIo }; }
  }
  return originalLoad.apply(this, arguments);
};

require(INDEX_PATH);
http.createServer = originalCreateServer;

/* ---------------- Test altyapısı ---------------- */
const tick = () => new Promise((resolve) => setImmediate(resolve))
  .then(() => new Promise((resolve) => setImmediate(resolve)));

let passed = 0;
let failed = 0;

function ok(name, fn) {
  try {
    const res = fn();
    if (res && typeof res.then === "function") {
      return res.then(() => { passed++; out.log("PASS  " + name); },
        (e) => { failed++; out.error("FAIL  " + name + " :: " + (e && e.message ? e.message : e)); });
    }
    passed++;
    out.log("PASS  " + name);
    return Promise.resolve();
  } catch (e) {
    failed++;
    out.error("FAIL  " + name + " :: " + (e && e.message ? e.message : e));
    return Promise.resolve();
  }
}

function parsedLogs() {
  return appLogs.map((line) => {
    try { return JSON.parse(line); } catch (e) { return null; }
  });
}
function logsWith(text) {
  return parsedLogs().filter((entry) => entry && String(entry.message || "").includes(text));
}

let virtualTime = Date.now();
const nextTime = () => (virtualTime += 1000);

function send(payload) {
  sockets[sockets.length - 1].handlers.price_changed(payload);
}
function altinMessage(buy, sell, time) {
  return { meta: { time: time }, data: { ALTIN: { alis: buy, satis: sell } } };
}

function rejects(fn, pattern, label) {
  let thrown = null;
  try { fn(); } catch (e) { thrown = e; }
  assert.ok(thrown, label + ": hata firlatilmadi (koruma devre disi kalabilir)");
  assert.ok(pattern.test(thrown.message),
    label + ": beklenmeyen mesaj -> " + thrown.message);
}

async function run() {
  await tick();
  assert.strictEqual(sockets.length, 1, "socket olusturulmadi");
  await sockets[0].handlers.connect();
  await tick();

  /* =====================================================================
   * 1) MAX_JUMP_RATIO doğrulama (harem-map saf fonksiyon)
   * ===================================================================== */
  await ok("MAX_JUMP_RATIO normal deger kabul edilir", () => {
    assert.strictEqual(HaremMap.parseMaxJumpRatio("0.30"), 0.30);
    assert.strictEqual(HaremMap.parseMaxJumpRatio("0.5"), 0.5);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(0.3), 0.3);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(".4"), 0.4);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(undefined), HaremMap.DEFAULT_MAX_JUMP_RATIO);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(null), HaremMap.DEFAULT_MAX_JUMP_RATIO);
    assert.strictEqual(HaremMap.parseMaxJumpRatio(""), HaremMap.DEFAULT_MAX_JUMP_RATIO);
    assert.strictEqual(HaremMap.parseMaxJumpRatio("   "), HaremMap.DEFAULT_MAX_JUMP_RATIO);
    assert.strictEqual(HaremMap.parseMaxJumpRatio("1"), 1);
  });

  await ok("MAX_JUMP_RATIO 'abc' servisi durdurur, korumayi devre disi birakmaz", () => {
    rejects(() => HaremMap.parseMaxJumpRatio("abc"), /sayisal degil/, "abc");
  });

  await ok("MAX_JUMP_RATIO 'NaN' reddedilir", () => {
    rejects(() => HaremMap.parseMaxJumpRatio("NaN"), /sayisal degil/, "NaN");
    rejects(() => HaremMap.parseMaxJumpRatio(NaN), /sayisal degil|sonlu/, "NaN sayi");
  });

  await ok("MAX_JUMP_RATIO 'Infinity' reddedilir", () => {
    rejects(() => HaremMap.parseMaxJumpRatio("Infinity"), /sayisal degil/, "Infinity");
    rejects(() => HaremMap.parseMaxJumpRatio("1e309"), /sayisal degil/, "1e309");
    rejects(() => HaremMap.parseMaxJumpRatio(Infinity), /sonlu/, "Infinity sayi");
  });

  await ok("MAX_JUMP_RATIO sifir reddedilir", () => {
    rejects(() => HaremMap.parseMaxJumpRatio("0"), /sifir veya negatif/, "0");
    rejects(() => HaremMap.parseMaxJumpRatio("0.000"), /sifir veya negatif/, "0.000");
  });

  await ok("MAX_JUMP_RATIO negatif reddedilir", () => {
    rejects(() => HaremMap.parseMaxJumpRatio("-0.15"), /sifir veya negatif/, "-0.15");
    rejects(() => HaremMap.parseMaxJumpRatio("-1"), /sifir veya negatif/, "-1");
  });

  await ok("MAX_JUMP_RATIO yarari ve aralik disi degerler reddedilir", () => {
    rejects(() => HaremMap.parseMaxJumpRatio("0.3abc"), /sayisal degil/, "0.3abc");
    rejects(() => HaremMap.parseMaxJumpRatio("1e2"), /sayisal degil/, "1e2");
    rejects(() => HaremMap.parseMaxJumpRatio("0x10"), /sayisal degil/, "0x10");
    rejects(() => HaremMap.parseMaxJumpRatio("1.5"), /en fazla 1/, "1.5");
    rejects(() => HaremMap.parseMaxJumpRatio("2"), /en fazla 1/, "2");
  });

  /* =====================================================================
   * 2) Gecersiz esik, dogrulamayi asla atlamaz (savunma katmani)
   * ===================================================================== */
  await ok("Gecersiz maxJumpRatio ile bile sicrama kontrolu calisir", () => {
    const badLimits = [NaN, undefined, null, "abc", Infinity, -Infinity, 0, -1, 2, "1.5"];
    for (const limit of badLimits) {
      const res = HaremMap.validateFieldPair("hasBuy", 10000, 6000, limit);
      assert.strictEqual(res.ok, false,
        "limit=" + String(limit) + " icin %66'lik sicrama kabul edildi");
      assert.ok(String(res.reason).includes("s"),
        "limit=" + String(limit) + " neden eksik: " + res.reason);
      /* Kucuk, normal hareket reddedilmemeli. */
      const normal = HaremMap.validateFieldPair("hasBuy", 6300, 6300 * 1.01, limit);
      assert.strictEqual(normal.ok, true,
        "limit=" + String(limit) + " icin %1'lik normal hareket reddedildi");
    }
  });

  await ok("Gecerli maxJumpRatio esigi dogru calisir", () => {
    assert.strictEqual(HaremMap.resolveJumpLimit(0.30), 0.30);
    assert.strictEqual(HaremMap.resolveJumpLimit("0.30"), 0.30);
    assert.strictEqual(HaremMap.resolveJumpLimit(NaN), HaremMap.DEFAULT_MAX_JUMP_RATIO);
    assert.strictEqual(HaremMap.resolveJumpLimit(0), HaremMap.DEFAULT_MAX_JUMP_RATIO);
    assert.strictEqual(HaremMap.resolveJumpLimit(5), HaremMap.DEFAULT_MAX_JUMP_RATIO);
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", 9000, 6000, 0.3).ok, false);
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", 7500, 6000, 0.3).ok, true);
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", 7800, 6000, 0.3).ok, true);
  });

  /* =====================================================================
   * 3) Fiyat doğrulama çekirdeği
   * ===================================================================== */
  await ok("Fiyat dogrulama: sifir/negatif/NaN/Infinity reddedilir", () => {
    for (const bad of [0, -0.01, -100, NaN, Infinity, -Infinity]) {
      const res = HaremMap.validateFieldPair("hasBuy", bad, 6000, 0.3);
      assert.strictEqual(res.ok, false, "deger " + String(bad) + " kabul edildi");
      assert.ok(typeof res.reason === "string" && res.reason.length > 0,
        "reddetme nedeni eksik: " + String(bad));
    }
    assert.strictEqual(HaremMap.validateFieldPair("hasBuy", 6000.5, 5990, 0.3).ok, true);
  });

  await ok("Sayisal donusumler NaN uretir, Infinity uretmez", () => {
    assert.ok(Number.isNaN(HaremMap.toNumber("abc")));
    assert.ok(Number.isNaN(HaremMap.toNumber("")));
    assert.ok(Number.isNaN(HaremMap.toNumber(null)));
    assert.ok(Number.isNaN(HaremMap.toNumber(undefined)));
    assert.ok(Number.isNaN(HaremMap.toNumber(true)));
    assert.strictEqual(HaremMap.toNumber("5.600,00"), 5600);
    assert.strictEqual(HaremMap.toNumber("6.369.490"), 6369490);
    assert.strictEqual(HaremMap.toNumber("6369,49"), 6369.49);
    assert.strictEqual(HaremMap.toNumber(50.07), 50.07);
    for (const raw of ["abc", "", "  ", null, undefined, {}, []]) {
      const value = HaremMap.toNumber(raw);
      assert.ok(Number.isNaN(value),
        "gecersiz girdi icin NaN bekleniyordu: " + JSON.stringify(raw) + " -> " + value);
      assert.ok(!Number.isFinite(value), "Infinity/sonlu kabul edildi");
    }
    /* mapPriceMessage NaN/Infinity uretmez; yalnizca sonlu degerler cikar. */
    const mapped = HaremMap.mapPriceMessage("ALTIN", { alis: "abc", satis: Infinity });
    assert.strictEqual(mapped, null, "gecersiz ciftten cikti uretildi: " + JSON.stringify(mapped));
    const partial = HaremMap.mapPriceMessage("ALTIN", { alis: "6369,49", satis: "abc" });
    assert.deepStrictEqual(partial, { hasBuy: 6369.49 });
  });

  /* =====================================================================
   * 4) Uc-tan-uc akış (sahte socket + sahte Firebase)
   * ===================================================================== */
  assert.strictEqual(fbStubUsed, true, "sahte firebase-writer devreye girmedi");
  assert.strictEqual(ioStubUsed, true, "sahte socket.io-client devreye girmedi");
  assert.strictEqual(httpStubUsed, true, "sahte HTTP sunucusu devreye girmedi");

  await ok("Servis maxJumpRatio'yi yukardi ve logladi", () => {
    const conf = logsWith("Fiyat sicrama korumasi aktif").pop();
    assert.ok(conf, "yapilandirma logu yok");
    assert.strictEqual(conf.maxJumpRatio, 0.30);
    assert.strictEqual(conf.maxJumpPercent, 30);
  });

  let t = nextTime();

  await ok("Normal fiyat degisimi kabul edilir", async () => {
    const before = writes.length;
    send(altinMessage("6369.490", "6391.270", t));
    await tick();
    assert.strictEqual(writes.length, before + 1, "gecerli fiyat yazilmadi");
    assert.strictEqual(writes[before].partial.hasBuy, 6369.49);
    assert.strictEqual(writes[before].partial.hasSell, 6391.27);

    t = nextTime();
    send(altinMessage("6400", "6420", t));
    await tick();
    assert.strictEqual(writes.length, before + 2, "kucuk normal degisim reddedildi");
    assert.strictEqual(writes[writes.length - 1].partial.hasBuy, 6400);
  });

  await ok("Asiri fiyat sicramasi reddedilir ve nedeni loglanir", async () => {
    const before = writes.length;
    t = nextTime();
    send(altinMessage("13000", "13500", t));
    await tick();

    assert.strictEqual(writes.length, before, "sicramis fiyat Firebase'e yazildi");
    const rejection = logsWith("Gecersiz fiyat alani reddedildi")
      .filter((entry) => entry.field === "hasBuy" || entry.field === "hasSell");
    const latest = rejection[rejection.length - 1];
    assert.ok(latest, "sicrama reddetme logu yok");
    assert.strictEqual(latest.severity, "WARNING");
    assert.ok(/%\d+/.test(String(latest.reason)),
      "neden yuzde icermiyor: " + latest.reason);
    const all = logsWith("Tum fiyat alanlari reddedildi").pop();
    assert.ok(all, "tamamen reddedilen mesaj icin ozet logu yok");
  });

  await ok("Alis satisin ustunde: par cifti yazilmaz ve nedeni loglanir", async () => {
    const before = writes.length;
    t = nextTime();
    send(altinMessage("7000", "6900", t));
    await tick();

    assert.strictEqual(writes.length, before, "ters par (alis > satis) Firebase'e yazildi");
    const bad = logsWith("Bozuk yayin: alis satisin ustunde").pop();
    assert.ok(bad, "ters par red logu yok");
    assert.strictEqual(bad.severity, "WARNING");
    assert.strictEqual(bad.symbol, "ALTIN");
    assert.ok(String(bad.reason).includes("alis (7000) > satis (6900)"),
      "ters par nedeni eksik: " + bad.reason);
    assert.ok(logsWith("Mesajda gecerli fiyat kalmadi").length >= 1,
      "tamamen bosalan mesaj loglanmadi");
  });

  await ok("Tek taraf gelen kismi guncelleme bozuk sayilmaz", async () => {
    const before = writes.length;
    const invertedLogs = logsWith("Bozuk yayin: alis satisin ustunde").length;
    t = nextTime();
    send({ meta: { time: t }, data: { ALTIN: { alis: "6440" } } });
    await tick();

    assert.strictEqual(writes.length, before + 1, "kismi guncelleme reddedildi");
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasBuy"]);
    assert.strictEqual(writes[before].partial.hasBuy, 6440);
    assert.strictEqual(logsWith("Bozuk yayin: alis satisin ustunde").length, invertedLogs,
      "tek tarafli mesaj bozuk yayin sayildi");
  });

  await ok("Bozuk par diger sembolleri engellemez", async () => {
    const before = writes.length;
    t = nextTime();
    send({
      meta: { time: t },
      data: {
        ALTIN: { alis: "6450", satis: "6460" },
        USDTRY: { alis: "51.5", satis: "51.0" }
      }
    });
    await tick();

    assert.strictEqual(writes.length, before + 1, "saglam sembol yazilmadi");
    assert.deepStrictEqual(Object.keys(writes[before].partial).sort(), ["hasBuy", "hasSell"],
      "bozuk USDTRY parinin yanlisi yazildi: " + JSON.stringify(writes[before].partial));
    const bad = logsWith("Bozuk yayin: alis satisin ustunde").pop();
    assert.ok(bad && bad.symbol === "USDTRY", "USDTRY ters par loglanmadi");
  });

  await ok("Gecersiz alis fiyati: yalniz satis yazilir, neden loglanir", async () => {
    const before = writes.length;
    t = nextTime();
    send(altinMessage(0, "6430", t));
    await tick();

    assert.strictEqual(writes.length, before + 1, "kismi gecersiz mesaj yazilmadi");
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasSell"]);
    assert.strictEqual(writes[before].partial.hasSell, 6430);

    const rejection = logsWith("Gecersiz fiyat alani reddedildi")
      .filter((entry) => entry.field === "hasBuy").pop();
    assert.ok(rejection, "alis reddetme logu yok");
    assert.ok(String(rejection.reason).includes("sifir/negatif"),
      "alis reddetme nedeni eksik: " + rejection.reason);
  });

  await ok("Sifir satis, gecerli alisi engellemez (ters par kontrolu tetiklenmez)", async () => {
    const before = writes.length;
    const invertedLogs = logsWith("Bozuk yayin: alis satisin ustunde").length;
    t = nextTime();
    send(altinMessage("6420", 0, t));
    await tick();

    assert.strictEqual(writes.length, before + 1,
      "sifir satis gecerli alisi de engelledi");
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasBuy"]);
    assert.strictEqual(writes[before].partial.hasBuy, 6420);
    assert.strictEqual(logsWith("Bozuk yayin: alis satisin ustunde").length, invertedLogs,
      "sifir satis icin ters par uyarisi uretildi");
  });

  await ok("Gecersiz satis fiyati: yalniz alis yazilir, neden loglanir", async () => {
    const before = writes.length;
    t = nextTime();
    const payload = { meta: { time: t }, data: { ALTIN: { alis: "6410", satis: Infinity } } };
    send(payload);
    await tick();

    assert.strictEqual(writes.length, before + 1, "gecersiz satisli mesaj yazilmadi");
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasBuy"]);
    assert.strictEqual(writes[before].partial.hasBuy, 6410);

    const rejection = logsWith("Gecersiz fiyat alani; alan atlandi")
      .filter((entry) => entry.field === "hasSell").pop();
    assert.ok(rejection, "satis reddetme logu yok");
    assert.strictEqual(rejection.symbol, "ALTIN");
    assert.ok(String(rejection.reason).length > 0,
      "satis reddetme nedeni eksik");
  });

  await ok("Sayisal olmayan ('abc') alis fiyati loglanir ve yazilmaz", async () => {
    const before = writes.length;
    t = nextTime();
    send({ meta: { time: t }, data: { ALTIN: { alis: "abc", satis: "6440" } } });
    await tick();

    assert.strictEqual(writes.length, before + 1);
    assert.deepStrictEqual(Object.keys(writes[before].partial), ["hasSell"]);
    const rejection = logsWith("Gecersiz fiyat alani; alan atlandi")
      .filter((entry) => entry.field === "hasBuy").pop();
    assert.ok(rejection, "abc alis reddetme logu yok");
    assert.strictEqual(rejection.reason, "sayisal olmayan deger");
  });

  await ok("Ayni mesaj tekrar gelirse Firebase'e yeniden yazilmaz", async () => {
    const before = writes.length;
    const time = nextTime();
    send(altinMessage("6450", "6460", time));
    await tick();
    assert.strictEqual(writes.length, before + 1, "ilk yazim yapilmadi");

    send(altinMessage("6450", "6460", time));
    await tick();

    assert.strictEqual(writes.length, before + 1,
      "ayni mesaj ikinci kez yazildi (updatedAt tazelendi)");
    const dup = logsWith("Ayni fiyat mesaji tekrar geldi").pop();
    assert.ok(dup, "tekrar mesaji loglanmadi");
    assert.deepStrictEqual(dup.fields, ["hasBuy", "hasSell"]);
  });

  await ok("Eski zaman damgali mesaj yoksayilir", async () => {
    const before = writes.length;
    /* Degerler gecerli (sicrama yok); yalnizca zaman damgasi eski. */
    const oldTime = virtualTime - 10000;
    send(altinMessage("6455", "6465", oldTime));
    await tick();

    assert.strictEqual(writes.length, before, "eski fiyat yazildi");
    const log = logsWith("Eski fiyat olayi yoksayildi").pop();
    assert.ok(log, "eski olay loglanmadi");
    assert.strictEqual(log.via, "price_changed");
    assert.ok(log.lastMarketTime >= log.serverTime,
      "eski olay kontrolu calismiyor: " + JSON.stringify(log));
  });

  await ok("Hatali mesaj sonrasi onceki fiyat korunur", async () => {
    /* Basariyla yazilan en son deger: hasBuy = 6450. Sıçrama denemesi
     * (13000) kabul edilmediyse taban hala 6450'dir; 6500 normal bir
     * hareket olur. Taban 13000 olsaydi %50'lik dusus reddedilirdi. */
    const before = writes.length;
    t = nextTime();
    send(altinMessage("6500", "6520", t));
    await tick();

    assert.strictEqual(writes.length, before + 1,
      "onceki fiyat korunmadi (taban bozulmus olabilir)");
    assert.strictEqual(writes[before].partial.hasBuy, 6500);
    assert.strictEqual(writes[before].partial.hasSell, 6520);
  });

  /* =====================================================================
   * 5) Servis başlangıcı: geçersiz env değerlerinde başlamaz
   * ===================================================================== */
  const childScript = `
const Module = require("module");
const orig = Module._load;
Module._load = function (request) {
  if (request === "./firebase-writer") {
    return {
      validateConfig: function () {},
      readCurrentMarket: function () { return Promise.resolve({}); },
      writeMarketPrices: function () { return Promise.resolve(); },
      writeConnectionStatus: function () { return Promise.resolve(); }
    };
  }
  if (request === "socket.io-client") {
    return { io: function () { throw new Error("socket acilmamali"); } };
  }
  return orig.apply(this, arguments);
};
try {
  require(${JSON.stringify(INDEX_PATH)});
  process.stdout.write("STARTED");
  process.exit(0);
} catch (e) {
  process.stdout.write("BLOCKED:" + (e && e.message ? e.message : e));
  process.exit(3);
}
`;

  function startup(value) {
    return spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      timeout: 20000,
      env: Object.assign({}, process.env, {
        MAX_JUMP_RATIO: value,
        PORT: "0",
        LOG_LEVEL: "info"
      })
    });
  }

  const invalidValues = [
    ["abc", "sayisal degil"],
    ["NaN", "sayisal degil"],
    ["Infinity", "sayisal degil"],
    ["0", "sifir veya negatif"],
    ["-0.15", "sifir veya negatif"]
  ];

  for (const [value, expected] of invalidValues) {
    const label = "Servis MAX_JUMP_RATIO=" + value + " ile BASLATILMAZ";
    await ok(label, () => {
      const res = startup(value);
      const output = String(res.stdout || "") + String(res.stderr || "");
      assert.ok(String(res.stdout || "").indexOf("BLOCKED:") === 0,
        "servis basladi (guard yok): " + output.slice(0, 300));
      assert.ok(String(res.stdout).includes(expected),
        "beklenmeyen hata mesaji: " + String(res.stdout).slice(0, 300));
      assert.notStrictEqual(res.status, 0, "cikis kodu 0 olmamali");
      assert.ok(output.includes("MAX_JUMP_RATIO"),
        "yapilandirma degiskeni loglanmadi");
      assert.ok(output.includes('"severity":"ERROR"'),
        "ERROR logu yok: " + output.slice(0, 300));
      assert.ok(!output.includes("socket acilmamali"),
        "socket acilmaya calisildi");
    });
  }

  await ok("Servis gecerli MAX_JUMP_RATIO ile baslar", () => {
    const res = startup("0.45");
    const output = String(res.stdout || "") + String(res.stderr || "");
    assert.ok(String(res.stdout).includes("STARTED"),
      "gecerli degerle baslatilamadi: " + output.slice(0, 300));
    assert.ok(output.includes('"maxJumpRatio":0.45') || output.includes('"maxJumpRatio":0.450'),
      "yapilandirma logu eksik: " + output.slice(0, 300));
    assert.strictEqual(res.status, 0, "cikis kodu 0 olmali");
  });

  await ok("Kalan hicbir logda sirl ve acik hata yigi", () => {
    for (const line of appLogs) { JSON.parse(line); }
    const all = appLogs.join("\n");
    for (const secret of ["PRIVATE KEY", "apiKey=", "Bearer "]) {
      assert.ok(!all.includes(secret), secret + " loglarda bulundu");
    }
  });
}

run()
  .then(() => {
    console.log = out.log;
    console.warn = out.warn;
    console.error = out.error;
    global.setTimeout = originalSetTimeout;
    global.setInterval = originalSetInterval;
    global.clearTimeout = originalClearTimeout;
    global.clearInterval = originalClearInterval;
    Module._load = originalLoad;

    if (failed === 0) {
      out.log("\nTOPLAM: " + passed + " fiyat dogrulama/guvenlik testi gecti.");
    } else {
      out.error("\nTOPLAM: " + passed + " gecti, " + failed + " basarisiz.");
      out.error("Servis loglari (son 8):\n" + appLogs.slice(-8).join("\n"));
    }
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch((error) => {
    console.log = out.log;
    console.warn = out.warn;
    console.error = out.error;
    global.setTimeout = originalSetTimeout;
    global.setInterval = originalSetInterval;
    global.clearTimeout = originalClearTimeout;
    global.clearInterval = originalClearInterval;
    Module._load = originalLoad;
    out.error("TEST HARNESS FAIL", error);
    process.exit(1);
  });
