/* =====================================================================
 * ALTUĞ KUYUMCULUK - Harem WebSocket bağlantı & otomatik toparlanma testleri
 * =====================================================================
 * Çalıştırma:  node tests/websocket-reconnect-tests.js
 *
 * ÖNEMLİ: Bu testler GERÇEK Harem bağlantısı, GERÇEK Firebase veya GERÇEK
 * Cloud Run AÇMAZ.
 *   - socket.io-client sahte socket ile değiştirilir,
 *   - firebase-writer sahte (in-memory) yazıcı ile değiştirilir,
 *   - http.createServer sahte sunucuya çevrilir (port açılmaz),
 *   - setTimeout/setInterval sahte saat ile kontrol edilir.
 * ===================================================================== */

"use strict";

const assert = require("assert");
const path = require("path");
const Module = require("module");
const http = require("http");

/* Gerçek bulut kimlik bilgileriyle yanlışlıkla bağlantı kurulmasını engelle. */
["FB_PROJECT_ID", "FB_CLIENT_EMAIL", "FB_PRIVATE_KEY", "FB_DATABASE_URL", "FB_API_KEY"]
  .forEach((name) => { delete process.env[name]; });

process.env.PORT = "0";
process.env.HAREM_SOCKET_URL = "http://127.0.0.1:9";
process.env.HAREM_SILENCE_TIMEOUT_MS = String(5 * 60 * 1000);
process.env.HAREM_HEARTBEAT_INTERVAL_MS = String(60 * 1000);
process.env.HAREM_RECONNECT_BASE_MS = "2000";
process.env.HAREM_RECONNECT_MAX_MS = "30000";
process.env.HAREM_RECONNECT_STABLE_MS = "10000";
process.env.HAREM_SILENCE_RECONNECT_MS = "1000";
process.env.HAREM_SUBSCRIBE_PROTOCOL = "none";
process.env.LOG_LEVEL = "debug";

const INDEX_PATH = path.resolve(__dirname, "../cloud/price-ingestion/index.js");

/* ---------------- Sahte Firebase yazıcısı (ağ yok) ---------------- */
const writes = [];
const statuses = [];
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
    writes.push({ partial: partial, serverTime: serverTime, at: Date.now() });
  },
  async writeConnectionStatus(state) {
    statuses.push(Object.assign({}, state, { at: Date.now() }));
  }
};

/* ---------------- Sahte Socket.IO (ağ yok) ---------------- */
const sockets = [];
let ioStubUsed = false;

function fakeIo() {
  ioStubUsed = true;
  const handlers = {};
  const socket = {
    id: "socket-" + sockets.length,
    handlers: handlers,
    anyHandler: null,
    emitCalls: [],
    disconnectCalls: 0,
    listenersRemoved: false,
    on(event, cb) { handlers[event] = cb; return socket; },
    onAny(cb) { socket.anyHandler = cb; },
    emit(event, ...args) { socket.emitCalls.push({ event: event, args: args }); },
    removeAllListeners() { socket.listenersRemoved = true; },
    disconnect() { socket.disconnectCalls++; }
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

/* ---------------- Sahte zamanlayıcılar + sanal saat ---------------- */
const realSetTimeout = global.setTimeout;
const realSetInterval = global.setInterval;
const realClearTimeout = global.clearTimeout;
const realClearInterval = global.clearInterval;
const realDateNow = Date.now;

let timerSeq = 0;
const timers = [];
let heartbeatHandle = null;

function makeTimer(fn, ms, kind) {
  const timer = {
    id: ++timerSeq,
    fn: fn,
    ms: Number(ms),
    kind: kind,
    cleared: false,
    fired: false,
    unref() {}
  };
  timers.push(timer);
  return timer;
}

global.setTimeout = function (fn, ms) { return makeTimer(fn, ms, "timeout"); };
global.setInterval = function (fn, ms) {
  const timer = makeTimer(fn, ms, "interval");
  if (timer.ms === 60000) heartbeatHandle = timer;
  return timer;
};
global.clearTimeout = function (timer) {
  if (timer && typeof timer === "object") timer.cleared = true;
};
global.clearInterval = function (timer) {
  if (timer && typeof timer === "object") timer.cleared = true;
};

let clockOffset = 0;
Date.now = function () { return realDateNow() + clockOffset; };
function advance(ms) { clockOffset += ms; }

function pendingTimers(ms) {
  return timers.filter((timer) =>
    !timer.cleared && !timer.fired && (ms === undefined || timer.ms === ms));
}
function fireTimer(timer) {
  timer.fired = true;
  timer.fn();
}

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

const rejections = [];
process.on("unhandledRejection", (reason) => { rejections.push(reason); });

const originalExit = process.exit;
const exitCalls = [];
process.exit = function (code) { exitCalls.push(code); };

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

function parsedLogs() {
  return appLogs.map((line) => {
    try { return JSON.parse(line); } catch (e) { return null; }
  });
}
function logsWith(text) {
  return parsedLogs().filter((entry) => entry && String(entry.message || "").includes(text));
}
function latestStatus() {
  return statuses[statuses.length - 1];
}
function latestSocket() {
  return sockets[sockets.length - 1];
}
function sendPrice(payload) {
  latestSocket().handlers.price_changed(payload);
}
function pricePayload(symbol, buy, sell) {
  const record = {};
  record[symbol] = { alis: buy, satis: sell };
  return { meta: { time: Date.now() }, data: record };
}

async function run() {
  await tick();

  assert.strictEqual(ioStubUsed, true, "sahte socket.io-client devreye girmedi");
  assert.strictEqual(fbStubUsed, true, "sahte firebase-writer devreye girmedi");
  assert.strictEqual(httpStubUsed, true, "sahte HTTP sunucusu devreye girmedi");
  assert.strictEqual(sockets.length, 1, "ilk socket olusturulmadi");
  assert.strictEqual(heartbeatHandle && heartbeatHandle.ms, 60000, "heartbeat zamanlayicisi yok");

  const first = sockets[0];
  first.handlers.connect();
  await tick();

  /* ---------- 1) Normal mesaj canlilik zamanini gunceller ---------- */
  await t("1. Normal fiyat mesaji lastMessageAt'i gunceller", async () => {
    advance(1000);
    const before = writes.length;
    sendPrice(pricePayload("ALTIN", "6369.490", "6391.270"));
    await tick();

    assert.strictEqual(writes.length, before + 1, "fiyat yazilmadi");
    assert.strictEqual(writes[before].partial.hasBuy, 6369.49);

    advance(4 * 60 * 1000);
    heartbeatHandle.fn();
    await tick();

    assert.strictEqual(latestStatus().harem, "connected");
    assert.strictEqual(latestStatus().note, "kalp atisi",
      "4 dk sonra sessiz sayildi: " + JSON.stringify(latestStatus()));
    assert.strictEqual(pendingTimers().filter((x) => x.kind === "timeout").length, 1,
      "beklenmeyen ek zamanlayici var (sadece kararlilik timer'i olmali)");
  });

  /* ---------- 2) Sessizlik algilanir ---------- */
  await t("2. Mesaj gelmediginde sessizlik algilanir", async () => {
    const writesBefore = writes.length;
    advance(2 * 60 * 1000); // son mesajdan 6 dk sonra
    heartbeatHandle.fn();
    await tick();

    const silence = logsWith("Fiyat akisinda sessizlik").pop();
    assert.ok(silence, "sessizlik logu yok");
    assert.strictEqual(silence.severity, "WARNING");
    assert.ok(silence.silenceMs >= 5 * 60 * 1000, "sessizlik suresi yanlis");
    assert.strictEqual(latestStatus().harem, "reconnecting");
    assert.ok(pendingTimers(2000).length === 1, "yeniden baglanma zamanlanmadi");
    assert.strictEqual(writes.length, writesBefore,
      "sessizlikte eski fiyat yeniden yazildi (zaman damgasi tazelendi)");
  });

  /* ---------- 3) Sessizlikte yeniden baglanti baslatilir ---------- */
  await t("3. Sessizlikte yeniden baglanti baslatilir", async () => {
    const before = sockets.length;
    fireTimer(pendingTimers(2000)[0]);
    await tick();

    assert.strictEqual(sockets.length, before + 1, "yeni socket olusturulmadi");
    assert.ok(logsWith("Yeniden baglanti denemesi baslatiliyor").length >= 1,
      "yeniden baglanti denemesi loglanmadi");
    assert.strictEqual(latestSocket().listenersRemoved, false);
  });

  /* ---------- 4) Ayni anda ikinci baglanti baslatilmaz ---------- */
  await t("4. Yeniden baglanirken ikinci baglanti baslatilmaz", async () => {
    const socketCount = sockets.length;
    const timerCount = pendingTimers().length;
    const reconnecting = latestSocket();

    /* Bekleyen socket baglanmadan heartbeat iki kez calissa da yeni socket
     * veya yeni zamanlayici olusmamali. */
    heartbeatHandle.fn();
    heartbeatHandle.fn();
    await tick();
    assert.strictEqual(sockets.length, socketCount, "heartbeat ikinci socket acti");
    assert.strictEqual(pendingTimers().length, timerCount, "heartbeat yeni timer kurdu");

    /* Ayni socket'te cift connect_error: yalnizca tek zamanlayici kurulur. */
    reconnecting.handlers.connect_error(new Error("ECONNREFUSED"));
    await tick();
    const afterFirstError = pendingTimers().length;
    reconnecting.handlers.connect_error(new Error("ECONNREFUSED"));
    await tick();

    assert.strictEqual(pendingTimers().length, afterFirstError,
      "cift connect_error ikinci zamanlayici kurdu");
    assert.strictEqual(sockets.length, socketCount, "cift connect_error ikinci socket acti");
    assert.ok(pendingTimers(4000).length === 1, "beklenen 4 sn backoff zamanlayicisi yok");
  });

  /* ---------- 5) Artan bekleme + maksimum ---------- */
  await t("5. Baglanti hatasinda artan bekleme uygulanir ve maksimumda kalir", async () => {
    /* Simdiye kadar: sessizlik 2000, connect_error 4000. Kalan denemeler. */
    fireTimer(pendingTimers(4000)[0]);
    await tick();
    latestSocket().handlers.connect_error(new Error("ECONNREFUSED"));
    await tick();

    fireTimer(pendingTimers(8000)[0]);
    await tick();
    latestSocket().handlers.connect_error(new Error("ECONNREFUSED"));
    await tick();

    fireTimer(pendingTimers(16000)[0]);
    await tick();
    latestSocket().handlers.connect_error(new Error("ECONNREFUSED"));
    await tick();

    fireTimer(pendingTimers(30000)[0]);
    await tick();
    latestSocket().handlers.connect_error(new Error("ECONNREFUSED"));
    await tick();

    const delays = logsWith("Yeniden baglanma zamanlandi").map((entry) => entry.delayMs);
    assert.deepStrictEqual(delays, [2000, 4000, 8000, 16000, 30000, 30000],
      "backoff dizisi yanlis: " + JSON.stringify(delays));
    for (const delay of delays) {
      assert.ok(delay <= 30000, "maksimum bekleme asildi: " + delay);
    }
  });

  /* ---------- 6) Baglanti acik ama hic veri gelmezse ---------- */
  await t("6. Baglanti acikken hic fiyat gelmezse sessizlik algilanir", async () => {
    const writesBefore = writes.length;
    fireTimer(pendingTimers(30000)[0]);
    await tick();

    const socket = latestSocket();
    socket.handlers.connect();
    await tick();

    /* Yeni fiyat gelmeden eski fiyat yazilmamali ve durum notu bunu demeli. */
    assert.strictEqual(writes.length, writesBefore,
      "yeniden baglanti eski fiyati yeni zaman damgasiyla yazdi");
    assert.strictEqual(latestStatus().harem, "connected");
    assert.ok(String(latestStatus().note).includes("yeni fiyat bekleniyor"),
      "durum notu eski fiyatin guncel olmadigini belirtmiyor");

    /* Kararlilik suresi dolunca hata sayaci sifirlanir. */
    const stableTimer = pendingTimers(10000)[0];
    assert.ok(stableTimer, "kararlilik timer'i yok");
    fireTimer(stableTimer);
    await tick();
    assert.ok(logsWith("yeniden baglanma sayaci sifirlandi").length >= 1,
      "kararlilik sonrasi sayac sifirlanmadi");

    /* Baglantidan beri tek bir gecerli fiyat gelmedi: lastConnectAt referansi
     * ile sessizlik yakalanmali (lastMessageAt eski baglantidan kalma). */
    const silenceBefore = logsWith("Fiyat akisinda sessizlik").length;
    advance(6 * 60 * 1000);
    heartbeatHandle.fn();
    await tick();

    const silence = logsWith("Fiyat akisinda sessizlik")[silenceBefore];
    assert.ok(silence, "veri gelmeyen baglanti sessiz sayilmadi");
    assert.ok(silence.silenceMs >= 5 * 60 * 1000,
      "sessizlik suresi baglanti zamanindan hesaplanmadi: " + silence.silenceMs);
    assert.strictEqual(latestStatus().harem, "reconnecting");
    assert.strictEqual(pendingTimers(2000).length, 1, "yeniden baglanma zamanlanmadi");
    assert.strictEqual(socket.listenersRemoved, true, "sessiz socket dinleyicileri kaldirilmadi");
    assert.strictEqual(socket.disconnectCalls, 1, "sessiz socket kapatilmadi");
  });

  /* ---------- 7) Yeniden baglanti sonrasi akis devam eder ---------- */
  await t("7. Yeniden baglantidan sonra fiyat akisi devam eder", async () => {
    const writesBefore = writes.length;
    fireTimer(pendingTimers(2000)[0]);
    await tick();

    const socket = latestSocket();
    socket.handlers.connect();
    await tick();

    sendPrice(pricePayload("USDTRY", "50.0700", "50.1500"));
    await tick();
    assert.strictEqual(writes.length, writesBefore + 1, "yeniden baglanti sonrasi fiyat yazilmadi");
    assert.strictEqual(writes[writesBefore].partial.usdBuy, 50.07);

    advance(4 * 60 * 1000);
    heartbeatHandle.fn();
    await tick();
    assert.strictEqual(latestStatus().note, "kalp atisi",
      "yeni fiyattan sonra canlilik zamani guncellenmedi");
  });

  /* ---------- 8) Kapanista zamanlayicilar temizlenir ---------- */
  await t("8. Servis kapanirken zamanlayicilar temizlenir", async () => {
    const socket = latestSocket();
    socket.handlers.disconnect("transport close");
    await tick();

    const reconnectTimers = pendingTimers().filter((x) => x.kind === "timeout");
    assert.strictEqual(reconnectTimers.length, 1, "kapanma oncesi yeniden baglanma timer'i yok");
    const writesBefore = writes.length;

    const stabilityPending = pendingTimers(10000);
    assert.strictEqual(stabilityPending.length, 0,
      "kopma sonrasi kararlilik timer'i hala calisiyor");

    process.emit("SIGTERM");
    await tick();

    assert.deepStrictEqual(exitCalls, [0], "kapanista process.exit(0) cagrilmadi");
    assert.ok(logsWith("Kapatma sinyali alindi").length === 1, "kapanma logu yok");
    assert.strictEqual(reconnectTimers[0].cleared, true,
      "yeniden baglanma timer'i temizlenmedi");
    assert.strictEqual(heartbeatHandle.cleared, true,
      "heartbeat timer'i temizlenmedi");
    assert.strictEqual(pendingTimers().length, 0,
      "kapanistan sonra calisan timer kaldi");
    assert.strictEqual(writes.length, writesBefore, "kapanista fiyat yazildi");

    /* Kapanistan sonra gec gelen socket olayi yeni dongu baslatmamali. */
    const socketCount = sockets.length;
    socket.handlers.disconnect("transport close");
    await tick();
    assert.strictEqual(sockets.length, socketCount, "kapanistan sonra socket olusturuldu");
    assert.strictEqual(pendingTimers().length, 0, "kapanistan sonra timer kuruldu");
  });

  /* ---------- Genel hijyen ---------- */
  await t("9. Tum servis loglari gecerli JSON ve sir icermiyor", () => {
    for (const line of appLogs) { JSON.parse(line); }
    const all = appLogs.join("\n");
    for (const secret of ["PRIVATE KEY", "apiKey=", "Bearer "]) {
      assert.ok(!all.includes(secret), secret + " loglarda bulundu");
    }
    assert.strictEqual(rejections.length, 0,
      "islenmeyen promise reddi olustu: " + rejections.map(String).join("; "));
  });

  assert.strictEqual(writes.length, 2, "beklenmeyen sayida fiyat yazimi");
}

/* ---------------- Kapanis ---------------- */
run()
  .then(() => {
    console.log = out.log;
    console.warn = out.warn;
    console.error = out.error;
    global.setTimeout = realSetTimeout;
    global.setInterval = realSetInterval;
    global.clearTimeout = realClearTimeout;
    global.clearInterval = realClearInterval;
    Date.now = realDateNow;
    Module._load = originalLoad;
    process.exit = originalExit;

    if (failed === 0) {
      out.log("\nTOPLAM: " + passed + " WebSocket toparlanma testi gecti.");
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
    global.setTimeout = realSetTimeout;
    global.setInterval = realSetInterval;
    global.clearTimeout = realClearTimeout;
    global.clearInterval = realClearInterval;
    Date.now = realDateNow;
    Module._load = originalLoad;
    process.exit = originalExit;
    out.error("TEST HARNESS FAIL", error);
    process.exit(1);
  });
