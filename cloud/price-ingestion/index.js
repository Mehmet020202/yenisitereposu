/* =====================================================================
 * ALTUĞ KUYUMCULUK - Bulut Fiyat Toplama Hizmeti (ana giriş)
 * =====================================================================
 * Cloud Run (yönetilen, sürekli çalışan konteyner) içinde çalışır.
 * Kulanicinin bilgisayariyla HICBIR ilgisi yoktur; PC kapaliyken de
 * fiyat cekmeye devam eder.
 *
 * Akis:
 *   Harem Socket.IO "price_changed" -> haritalama -> dogrulama ->
 *   Firebase marketPrices + connectionStatus
 *
 * DAYANIKLILIK:
 *   - Kontrollu yeniden baglanma: tek zamanlayici, artan bekleme (backoff),
 *     maksimum gecikme; socket.io'nun kendi dongusu kapalidir
 *   - Baglanti koparsa connectionStatus'a "harem: disconnected" yazilir
 *   - Baglanti acik gorunup SILENCE_TIMEOUT_MS boyunca gecerli fiyat
 *     gelmezse sessiz baglanti kapatilir ve yeniden baglanilir
 *   - Gecersiz veri son gecerli fiyatin UZERINE YAZILMAZ
 *   - Kopma/sessizlik sirasinda eski fiyat yeni zaman damgasiyla yazilmaz
 *   - Her 60 sn'de heartbeat (canlilik + durum yazimi)
 *   - SIGTERM/SIGINT ile zamanlayicilar ve socket temizlenir
 *
 * CLOUD RUN NOTU: Konteyner 8080 portunda saglik kontrolu sunmak zorundadir
 * (Cloud Run zorunlulugu). Bu yuzden hafif bir HTTP sunucusu acilir; asıl
 * isi Socket.IO akisi yapar.
 * ===================================================================== */

"use strict";

const http = require("http");
const { io } = require("socket.io-client");
const HaremMap = require("./harem-map");
const { mapPriceMessage, validateFieldPair } = HaremMap;
const BackupProviders = require("./backup-providers");
const fb = require("./firebase-writer");

fb.validateConfig();

const HAREM_URL = process.env.HAREM_SOCKET_URL || "https://socket.haremaltin.com";
const SYMBOLS = (process.env.HAREM_SYMBOLS || "ALTIN,USDTRY,EURTRY").split(",");
const PORT = parseInt(process.env.PORT || "8080", 10);

/* Sessizlik ve yeniden baglanma ayarlari. Gecersiz/negatif degerlerde
 * guvenli varsayilan kullanilir; max daima min'den kucuk olamaz. */
function envInt(name, fallback, min, max) {
  const parsed = parseInt(process.env[name] || "", 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return typeof max === "number" ? Math.min(parsed, max) : parsed;
}

const SILENCE_TIMEOUT_MS = envInt("HAREM_SILENCE_TIMEOUT_MS", 5 * 60 * 1000, 1000);
const HEARTBEAT_INTERVAL_MS = envInt("HAREM_HEARTBEAT_INTERVAL_MS", 60 * 1000, 1000);
const RECONNECT_BASE_DELAY_MS = envInt("HAREM_RECONNECT_BASE_MS", 2000, 100);
const RECONNECT_MAX_DELAY_MS = envInt("HAREM_RECONNECT_MAX_MS", 30000, RECONNECT_BASE_DELAY_MS);
const RECONNECT_STABLE_MS = envInt("HAREM_RECONNECT_STABLE_MS", 10000, 1000);
const SILENCE_RECONNECT_DELAY_MS = envInt("HAREM_SILENCE_RECONNECT_MS", 1000, 100);

/* In-memory son gecerli piyasa (previous degerler sıçrama kontrolü için) */
let lastGood = {};
let lastMessageAt = 0;
let lastMarketTime = 0;
let lastConnectAt = 0;
let socketState = "connecting";
let haremSocket = null;
let heartbeatTimer = null;
let reconnectTimer = null;
let stabilityTimer = null;
let httpPollTimer = null;
let unsubSettings = null;
let activeDataCenter = BackupProviders.normalizeDataCenter(process.env.PRICE_DATA_CENTER || "harem");
let canlidovizIntervalSec = envInt("CANLIDOVIZ_INTERVAL_SEC", 60, 5, 3600);
let reconnectAttempts = 0;
let receivedSinceConnect = false;
let shuttingDown = false;

/* =====================================================================
 * LOGLAMA
 * =====================================================================
 * Cloud Run / Cloud Logging tek satirlik JSON sever (severity + message).
 * - Hassas degerler (API anahtari, token, sifre, private key, URL kimligi)
 *   loglara YAZILMAZ; metinler yazilmadan once maskelenir.
 * - Hata nesneleri ham haliyle basilMAZ; ad/mesaj/kod/stack alanlari
 *   ayri ayri ve maskelenmis olarak kaydedilir.
 * - LOG_LEVEL=debug|info|warn|error ile seviye ayarlanabilir.
 * ===================================================================== */
const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const ACTIVE_LOG_LEVEL =
  LOG_LEVELS[String(process.env.LOG_LEVEL || "info").toLowerCase()] || LOG_LEVELS.info;

function redactText(value) {
  let s;
  try { s = String(value); } catch (e) { return "[metne cevrilemedi]"; }
  s = s.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]");
  s = s.replace(/([?&](?:key|auth|token|access_token|api_key)=)[^&\s]+/gi, "$1[REDACTED]");
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]+/gi, "$1[REDACTED]");
  s = s.replace(
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|authorization|private[_-]?key)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
    "$1[REDACTED]");
  return s;
}

/* URL'deki kullanici/sifre ve hassas query parametrelerini maskeler. */
function safeUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.username) u.username = "[REDACTED]";
    if (u.password) u.password = "[REDACTED]";
    for (const key of ["key", "auth", "token", "access_token", "api_key"]) {
      if (u.searchParams.has(key)) u.searchParams.set(key, "[REDACTED]");
    }
    return u.toString();
  } catch (e) {
    return "[gecersiz veya gizli URL]";
  }
}

/* Error benzeri her degeri guvenli, loglanabilir alanlara cevirir. */
function errorFields(e) {
  const fields = { errorName: "Error", errorMessage: "bilinmeyen hata" };
  try {
    if (e && typeof e === "object") {
      if (typeof e.name === "string" && e.name) fields.errorName = e.name;
      fields.errorMessage = typeof e.message === "string" ? e.message : String(e);
      if (e.code !== undefined) fields.errorCode = String(e.code);
      if (typeof e.stack === "string") {
        fields.stack = e.stack.split("\n").slice(0, 10).join("\n");
      }
    } else {
      fields.errorMessage = String(e);
    }
  } catch (ignored) {
    fields.errorMessage = "hata nesnesi okunamadi";
  }
  return fields;
}

function log(level, message, context) {
  const numeric = LOG_LEVELS[level] || LOG_LEVELS.info;
  if (numeric < ACTIVE_LOG_LEVEL) return;
  const severity = level === "warn" ? "WARNING" : level.toUpperCase();
  const entry = { severity: severity, message: redactText(message) };
  if (context && typeof context === "object") {
    for (const key of Object.keys(context)) {
      const value = context[key];
      if (value === undefined) continue;
      entry[key] = typeof value === "string" ? redactText(value) : value;
    }
  }
  let line;
  try { line = JSON.stringify(entry); }
  catch (e) { line = JSON.stringify({ severity: severity, message: redactText(message) }); }
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/* JSON.stringify bazi degerlerde (undefined, function, hata firlatan getter)
 * string dondurmez veya istisna firlatir; her durumda string garanti edilir. */
function safeJson(x) {
  try {
    const s = JSON.stringify(x);
    return typeof s === "string" ? s : String(s);
  } catch (e) {
    try { return String(x); } catch (e2) { return "[serilestirilemeyen veri]"; }
  }
}

/* MAX_JUMP_RATIO: servis baslamadan dogrulanir. Gecersiz deger (NaN,
 * Infinity, sifir, negatif, sayisal olmayan, > 1) varsa servis BASLATILMAZ.
 * Boylece yanlis yapilandirma sıçrama korumasini sessizce devre disi
 * birakamaz. Deger tanimsiz/bos ise guvenli varsayilan (0.30) kullanilir. */
let MAX_JUMP;
try {
  MAX_JUMP = HaremMap.parseMaxJumpRatio(process.env.MAX_JUMP_RATIO);
} catch (e) {
  log("error", "Gecersiz MAX_JUMP_RATIO; servis baslatilmiyor", Object.assign({
    variable: "MAX_JUMP_RATIO",
    allowedRange: "0 < deger <= " + HaremMap.MAX_ALLOWED_JUMP_RATIO,
    defaultWhenUnset: HaremMap.DEFAULT_MAX_JUMP_RATIO
  }, errorFields(e)));
  throw e;
}
log("info", "Fiyat sicrama korumasi aktif", {
  maxJumpRatio: MAX_JUMP,
  maxJumpPercent: Math.round(MAX_JUMP * 100)
});

const server = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      provider: activeDataCenter,
      socket: socketState,
      lastMessageAt: lastMessageAt,
      lastGood: lastGood
    }));
  } else {
    res.writeHead(404); res.end();
  }
});
server.listen(PORT, () => log("info", "Saglik sunucusu dinliyor", { port: PORT }));
server.on("error", (e) => {
  log("error", "Saglik sunucusu hatasi", Object.assign({ port: PORT }, errorFields(e)));
});

/* Alan bazli dogrulama. Tek bir alanin hata firlatmasi (ornegin bozuk
 * getter/proxy) diger alanlarin dogrulanmasini ve yazimini engellemez.
 * Dogrulama kurallari harem-map.js'deki validateFieldPair'de aynen kalir. */
function validatePartial(partial, via) {
  const accepted = {};
  let rejectedCount = 0;
  for (const key of Object.keys(partial)) {
    try {
      const res = validateFieldPair(key, partial[key], lastGood[key], MAX_JUMP);
      if (res && res.ok) {
        accepted[key] = res.value;
      } else {
        rejectedCount++;
        log("warn", "Gecersiz fiyat alani reddedildi", {
          via: via,
          field: key,
          reason: res && res.reason ? res.reason : key + ": gecersiz deger"
        });
      }
    } catch (e) {
      rejectedCount++;
      log("warn", "Fiyat alani dogrulanamadi", Object.assign({
        via: via,
        field: key
      }, errorFields(e)));
    }
  }
  return { accepted: accepted, rejectedCount: rejectedCount };
}

/* Yalnizca dogrulanmis alanlari yazar. Hata burada loglanir; boylece bir
 * Firebase sorunu mesaj isleme dongusunu veya WebSocket baglantisini kesmez. */
async function writeAccepted(accepted, serverTime, via) {
  try {
    await fb.writeMarketPrices(accepted, serverTime, activeDataCenter);
    Object.assign(lastGood, accepted);
    log("info", "Fiyatlar Firebase'e yazildi", {
      via: via,
      provider: activeDataCenter,
      prices: accepted,
      serverTime: serverTime
    });
  } catch (e) {
    log("error", "Firebase fiyat yazimi basarisiz", Object.assign({
      via: via,
      provider: activeDataCenter,
      serverTime: serverTime
    }, errorFields(e)));
  }
}

/* ---------------------------------------------------------------------
 * BAGLANTI YONETIMI
 * ---------------------------------------------------------------------
 * socket.io'nun kendi yeniden baglanma dongusu KAPALIDIR (reconnection:
 * false). Boylece yeniden baglanmanin tek sahibi bu servis olur; iki ayri
 * dongunun ayni anda socket olusturup "ikinci baglanti" acmasi engellenir.
 * Artan bekleme (exponential backoff), maksimum gecikme ve kararli baglanti
 * sonrasi sayac sifirlama burada yonetilir.
 * ------------------------------------------------------------------- */
function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function clearStabilityTimer() {
  if (stabilityTimer) {
    clearTimeout(stabilityTimer);
    stabilityTimer = null;
  }
}

function clearHttpPollTimer() {
  if (httpPollTimer) {
    clearInterval(httpPollTimer);
    httpPollTimer = null;
  }
}

/* Sessizlik referansi: baglantidan sonra yeni mesaj geldiyse mesaj zamani,
 * gelmediyse baglanti zamani. Boylece "baglandi ama hic veri gelmedi"
 * durumu da en fazla SILENCE_TIMEOUT_MS icinde yakalanir. */
function lastActivityAt() {
  return lastMessageAt > lastConnectAt ? lastMessageAt : lastConnectAt;
}

function backoffDelayMs() {
  const exponent = Math.min(reconnectAttempts, 30);
  return Math.min(RECONNECT_BASE_DELAY_MS * Math.pow(2, exponent), RECONNECT_MAX_DELAY_MS);
}

/* Tek bir yeniden baglanma zamanlayicisi kurar. Socket veya bekleyen
 * zamanlayici varsa ikinci kez kurmaz. */
function scheduleReconnect(reason, minDelayMs) {
  if (shuttingDown) return null;
  if (haremSocket) return null;
  if (reconnectTimer) {
    log("debug", "Yeniden baglanma zaten zamanlandi; yeni zamanlayici kurulmadi", {
      reason: reason,
      socket: socketState
    });
    return null;
  }
  const delay = Math.max(backoffDelayMs(), Number(minDelayMs) || 0);
  reconnectAttempts += 1;
  log("warn", "Yeniden baglanma zamanlandi", {
    reason: reason,
    attempt: reconnectAttempts,
    delayMs: delay,
    maxDelayMs: RECONNECT_MAX_DELAY_MS,
    socket: socketState
  });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (shuttingDown || haremSocket) return;
    log("info", "Yeniden baglanti denemesi baslatiliyor", {
      attempt: reconnectAttempts,
      provider: activeDataCenter,
      socket: socketState
    });
    connectActiveProvider();
  }, delay);
  return delay;
}

/* Baglanti durumu yazimlari sirayla islenir. Aksi halde geciken bir
 * "connected" yazimi, sonradan olusan "disconnected" durumunun uzerine
 * yazabilirdi. Kuyrukta daha yeni bir durum varsa eski kayit atlanir. */
let statusWriteChain = Promise.resolve();
let statusWriteSeq = 0;

/* Baglanti durumunu yazar; hata firlatmaz ve promise sizdirmaz. */
function writeConnectionStatus(state) {
  const seq = ++statusWriteSeq;
  statusWriteChain = statusWriteChain.then(() => {
    if (seq !== statusWriteSeq) return undefined;
    try {
      const result = fb.writeConnectionStatus(state);
      return Promise.resolve(result).catch((e) => {
        log("error", "Baglanti durumu yazilamadi", errorFields(e));
      });
    } catch (e) {
      log("error", "Baglanti durumu yazilamadi", errorFields(e));
      return undefined;
    }
  }).catch((e) => {
    log("error", "Baglanti durumu kuyrugu hatasi", errorFields(e));
  });
  return statusWriteChain;
}

/* Socket'i guvenli bicimde birakir: once dinleyicileri kaldirir (gec gelen
 * olaylar ikinci bir yeniden baglanma baslatmasin), sonra kapatir. */
function detachSocket(socket, reason) {
  if (!socket) return;
  if (haremSocket === socket) haremSocket = null;
  try {
    if (typeof socket.removeAllListeners === "function") socket.removeAllListeners();
  } catch (e) {
    log("warn", "Socket dinleyicileri kaldirilamadi", Object.assign({ reason: reason }, errorFields(e)));
  }
  try {
    socket.disconnect();
  } catch (e) {
    log("warn", "Socket kapatilamadi", Object.assign({ reason: reason }, errorFields(e)));
  }
}

function onSocketConnected(socket) {
  socketState = "connected";
  lastConnectAt = Date.now();
  receivedSinceConnect = false;
  clearReconnectTimer();
  clearStabilityTimer();
  clearHttpPollTimer();
  if (typeof unsubSettings === "function") {
    try { unsubSettings(); } catch (e) {}
    unsubSettings = null;
  }
  log("info", "Harem baglantisi kuruldu", {
    socket: socketState,
    attempt: reconnectAttempts + 1,
    awaitingFirstPrice: true
  });

  /* Kararli baglanti: belirli bir sure kopmadan kalirsa hata sayaci sifirlanir.
   * Hemen sifirlamak, kabul edip aninda kopan sunucuda hizli donguye yol acar. */
  stabilityTimer = setTimeout(() => {
    stabilityTimer = null;
    if (shuttingDown) return;
    if (haremSocket !== socket || socketState !== "connected") return;
    if (reconnectAttempts > 0) {
      log("info", "Baglanti kararli; yeniden baglanma sayaci sifirlandi", {
        previousAttempts: reconnectAttempts,
        stableForMs: RECONNECT_STABLE_MS
      });
      reconnectAttempts = 0;
    }
  }, RECONNECT_STABLE_MS);

  /* CANLI DOGRULAMA (2026-11-03): Sunucu baglanti aninda 'price_changed'
   * olayini KENDILIGINDEN yayar (abonelik sart degil). Asagidaki emit'ler
   * zararsiz en-iyi-demesik katmandir; HAREM_SUBSCRIBE_PROTOCOL=none ile
   * kapatilabilir. */
  try {
    const proto = process.env.HAREM_SUBSCRIBE_PROTOCOL || "none";
    if (proto === "subscribe-array") {
      socket.emit("subscribe", SYMBOLS);
    } else if (proto === "subscribe-object") {
      socket.emit("subscribe", { symbols: SYMBOLS });
    } else if (proto === "join") {
      socket.emit("join", SYMBOLS);
    }
  } catch (e) {
    log("error", "Baglanti sonrasi abonelik gonderilemedi", errorFields(e));
  }

  /* Yeni fiyat gelene kadar eski marketPrices degerine DOKUNULMAZ; guncellik
   * bilgisi updatedAt uzerinden korunur. Durum notu bunu acikca belirtir. */
  writeConnectionStatus({
    harem: "connected",
    note: "socket baglantisi aktif; yeni fiyat bekleniyor"
  });
}

function onSocketDisconnected(socket, reason) {
  const reasonText = redactText(typeof reason === "string" ? reason : safeJson(reason));
  const wasConnected = socketState === "connected";
  clearStabilityTimer();
  detachSocket(socket, "disconnect");
  socketState = "disconnected";
  log("warn", "Harem baglantisi koptu", {
    reason: reasonText,
    socket: socketState,
    wasConnected: wasConnected,
    lastMessageAgeMs: lastMessageAt ? Date.now() - lastMessageAt : null
  });
  writeConnectionStatus({
    harem: "disconnected",
    note: "kopma: " + reasonText
  });
  scheduleReconnect("disconnect");
}

function onSocketConnectError(socket, err) {
  const info = errorFields(err);
  clearStabilityTimer();
  detachSocket(socket, "connect_error");
  socketState = "error";
  log("warn", "Harem baglanti hatasi", Object.assign({
    socket: socketState,
    attempt: reconnectAttempts + 1
  }, info));
  writeConnectionStatus({
    harem: "error",
    note: redactText(info.errorMessage)
  });
  scheduleReconnect("connect_error");
}

function handleNormalizedProviderPrices(rawFields, via, providerId) {
  try {
    if (!rawFields || typeof rawFields !== "object") return;
    if (providerId && providerId !== activeDataCenter) return;
    const merged = Object.assign({}, rawFields);
    if (Object.keys(merged).length === 0) return;

    if (dropInvertedPairs(merged, via) > 0 && Object.keys(merged).length === 0) {
      return;
    }

    const result = validatePartial(merged, via);
    const acceptedKeys = Object.keys(result.accepted);
    if (acceptedKeys.length === 0) return;

    /* Yon oklari (onceki fiyata gore) */
    const priceKeys = [
      ["hasBuy", "hasBuyDir"], ["hasSell", "hasSellDir"],
      ["usdBuy", "usdBuyDir"], ["usdSell", "usdSellDir"],
      ["eurBuy", "eurBuyDir"], ["eurSell", "eurSellDir"]
    ];
    for (const [pk, dk] of priceKeys) {
      if (typeof result.accepted[pk] === "number" && typeof lastGood[pk] === "number" &&
          result.accepted[pk] !== lastGood[pk]) {
        result.accepted[dk] = result.accepted[pk] > lastGood[pk] ? "up" : "down";
      }
    }

    const receivedAt = Date.now();
    lastMessageAt = receivedAt;
    receivedSinceConnect = true;
    lastMarketTime = Math.max(lastMarketTime, receivedAt);
    writeAccepted(result.accepted, receivedAt, via).catch((e) => {
      log("error", "Firebase yazim zinciri hatasi", Object.assign({ via: via }, errorFields(e)));
    });
  } catch (e) {
    log("error", "Yedek saglayici fiyat isleme hatasi", Object.assign({ via: via }, errorFields(e)));
  }
}

function connectAltinApp() {
  if (shuttingDown || haremSocket) return;
  clearReconnectTimer();
  let socket = null;
  try {
    const url = "https://s.altin.app";
    log("info", "Altin.app (Yedek 1) baglantisi baslatiliyor", { url: safeUrl(url) });
    socket = io(url, {
      transports: ["websocket", "polling"],
      reconnection: false,
      forceNew: true,
      timeout: 15000
    });
    haremSocket = socket;
    socket.on("connect", () => {
      if (haremSocket !== socket || activeDataCenter !== "altin_app") return;
      onSocketConnected(socket);
      try {
        socket.emit("us", {
          t: ["CURRENCY", "GOLD", "PARITY", "INDEX", "EMTIA"],
          c: ["EUR/USD", "DXY", "XBRUSD", "XU100", "NDX", "SPX", "GDAXI", "DJI", "N225",
              "VIX", "RUT", "BTC", "ETH", "XRP", "DOGE", "SOL", "AVAX", "ADA", "BNB",
              "DOT", "LTC", "GRPLTN"],
          m: false
        });
      } catch (e) {}
    });
    socket.on("c", (payload) => {
      if (haremSocket !== socket || activeDataCenter !== "altin_app") return;
      handleNormalizedProviderPrices(BackupProviders.parseAltinAppPayload(payload), "altin_app:c", "altin_app");
    });
    socket.on("disconnect", (reason) => {
      if (haremSocket !== socket) return;
      onSocketDisconnected(socket, reason);
    });
    socket.on("connect_error", (err) => {
      if (haremSocket !== socket) return;
      onSocketConnectError(socket, err);
    });
  } catch (e) {
    detachSocket(socket, "connect-failed");
    socketState = "error";
    scheduleReconnect("connect-failed");
  }
}

function connectAnlikAltin() {
  if (shuttingDown || haremSocket) return;
  clearReconnectTimer();
  let socket = null;
  try {
    const url = "https://socket.anlikaltinfiyatlari.com";
    log("info", "Anlik Altin / Kapalicarsi (Yedek 3) baglantisi baslatiliyor", { url: safeUrl(url) });
    socket = io(url, {
      path: "/sio/p7013/socket.io",
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      timeout: 15000
    });
    haremSocket = socket;
    socket.on("connect", () => {
      if (haremSocket !== socket || activeDataCenter !== "anlik_altin") return;
      onSocketConnected(socket);
    });
    socket.on("kapalicarsi", (response) => {
      if (haremSocket !== socket || activeDataCenter !== "anlik_altin") return;
      handleNormalizedProviderPrices(BackupProviders.parseAnlikAltinPayload(response), "anlik_altin:kapalicarsi", "anlik_altin");
    });
    socket.on("disconnect", (reason) => {
      if (haremSocket !== socket) return;
      onSocketDisconnected(socket, reason);
    });
    socket.on("connect_error", (err) => {
      if (haremSocket !== socket) return;
      onSocketConnectError(socket, err);
    });
  } catch (e) {
    detachSocket(socket, "connect-failed");
    socketState = "error";
    scheduleReconnect("connect-failed");
  }
}

function connectElazigSarrafiye() {
  if (shuttingDown || haremSocket) return;
  clearReconnectTimer();
  let socket = null;
  try {
    const url = process.env.ELAZIG_SOCKET_URL || "wss://socket-kv.sarrafiye.net";
    log("info", "Elazig Sarrafiye / KUR (Yedek 3) baglantisi baslatiliyor", { url: safeUrl(url) });
    socket = io(url, {
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      timeout: 15000
    });
    haremSocket = socket;
    const onElazigData = (ev) => (payload) => {
      if (haremSocket !== socket || activeDataCenter !== "elazig_sarrafiye") return;
      handleNormalizedProviderPrices(
        BackupProviders.parseElazigSarrafiyePayload(payload),
        "elazig_sarrafiye:" + ev,
        "elazig_sarrafiye"
      );
    };
    socket.on("connect", () => {
      if (haremSocket !== socket || activeDataCenter !== "elazig_sarrafiye") return;
      onSocketConnected(socket);
    });
    socket.on("price_changed", onElazigData("price_changed"));
    socket.on("price_changes", onElazigData("price_changes"));
    socket.on("disconnect", (reason) => {
      if (haremSocket !== socket) return;
      onSocketDisconnected(socket, reason);
    });
    socket.on("connect_error", (err) => {
      if (haremSocket !== socket) return;
      onSocketConnectError(socket, err);
    });
  } catch (e) {
    detachSocket(socket, "connect-failed");
    socketState = "error";
    scheduleReconnect("connect-failed");
  }
}

function startCanlidovizPolling() {
  if (shuttingDown) return;
  clearReconnectTimer();
  clearHttpPollTimer();
  socketState = "connected";
  lastConnectAt = Date.now();
  receivedSinceConnect = false;
  log("info", "Canli Doviz (Yedek 2 - HTTP) baslatiliyor", { intervalSec: canlidovizIntervalSec });

  const runOnce = async () => {
    if (shuttingDown || activeDataCenter !== "canlidoviz") return;
    try {
      const parsed = await BackupProviders.fetchCanlidovizAll();
      socketState = "connected";
      handleNormalizedProviderPrices(parsed, "canlidoviz:http", "canlidoviz");
      writeConnectionStatus({
        harem: "connected",
        provider: "canlidoviz",
        note: "Yedek 2 (Canli Doviz HTTP) aktif"
      });
    } catch (e) {
      socketState = "error";
      log("warn", "Canli Doviz HTTP hatasi", errorFields(e));
      writeConnectionStatus({
        harem: "error",
        provider: "canlidoviz",
        note: "Canli Doviz hatasi: " + redactText(errorFields(e).errorMessage)
      });
    }
  };

  runOnce();
  httpPollTimer = setInterval(runOnce, canlidovizIntervalSec * 1000);
}

function connectActiveProvider() {
  if (shuttingDown) return;
  if (activeDataCenter === "altin_app") return connectAltinApp();
  if (activeDataCenter === "canlidoviz") return startCanlidovizPolling();
  if (activeDataCenter === "anlik_altin") return connectAnlikAltin();
  if (activeDataCenter === "elazig_sarrafiye") return connectElazigSarrafiye();
  return connectHarem();
}

function applyDataCenterSetting(settings) {
  if (!settings || typeof settings !== "object" || shuttingDown) return;
  const nextDc = BackupProviders.normalizeDataCenter(settings.priceDataCenter || "harem");
  const rawInt = parseInt(settings.canlidovizIntervalSec, 10);
  const nextInt = (Number.isFinite(rawInt) && rawInt >= 5) ? Math.min(3600, rawInt) : 60;
  if (nextDc === activeDataCenter && nextInt === canlidovizIntervalSec) return;

  log("info", "Veri merkezi degistiriliyor", {
    from: activeDataCenter,
    to: nextDc,
    canlidovizIntervalSec: nextInt
  });
  activeDataCenter = nextDc;
  canlidovizIntervalSec = nextInt;
  reconnectAttempts = 0;
  lastMarketTime = 0;

  clearReconnectTimer();
  clearStabilityTimer();
  clearHttpPollTimer();
  detachSocket(haremSocket, "provider-switch");
  socketState = "connecting";
  connectActiveProvider();
}

function connectHarem() {
  if (shuttingDown) return;
  if (haremSocket) return;
  clearReconnectTimer();
  let socket = null;
  try {
    log("info", "Harem baglantisi baslatiliyor", {
      url: safeUrl(HAREM_URL),
      attempt: reconnectAttempts + 1
    });
    socket = io(HAREM_URL, {
      transports: ["websocket"],
      /* Yeniden baglanma sahipligi bu servistedir (tek zamanlayici). */
      reconnection: false,
      forceNew: true,
      timeout: 15000
    });
    haremSocket = socket;

    socket.on("connect", () => {
      if (haremSocket !== socket) return;
      try {
        onSocketConnected(socket);
      } catch (e) {
        log("error", "Baglanti acilisi islenemedi", Object.assign({
          socket: socketState
        }, errorFields(e)));
      }
    });

    socket.on("disconnect", (reason) => {
      if (haremSocket !== socket) return;
      try {
        onSocketDisconnected(socket, reason);
      } catch (e) {
        log("error", "Kopma islenemedi", errorFields(e));
        scheduleReconnect("disconnect-handler-error");
      }
    });

    socket.on("connect_error", (err) => {
      if (haremSocket !== socket) return;
      try {
        onSocketConnectError(socket, err);
      } catch (e) {
        log("error", "Baglanti hatasi islenemedi", errorFields(e));
        scheduleReconnect("connect-error-handler-error");
      }
    });

    /* Socket seviyesindeki hatalar (transport/parser) sadece loglanir;
     * baglanti yasam dongusu yukaridaki olaylarla yonetilir. */
    socket.on("error", (err) => {
      log("warn", "Harem socket hatasi", Object.assign({
        socket: socketState
      }, errorFields(err)));
    });

    /* Bilinen olay adları; farklıysa logdan gerçek şemayı göreceğiz. */
    socket.on("price_changed", (data) => handlePrice(data, "price_changed"));
    socket.on("price", (data) => handlePrice(data, "price"));
    socket.onAny((eventName, ...args) => {
      /* HATA IZOLASYONU: Bilinmeyen bir olayin loglanmasi/islenmesi sirasinda
       * olusan hata da socket dinleyicisinden disari sizmamali. */
      try {
        /* price/price_changed yukarida isleniyor; tekrar islemeyiz. */
        if (eventName === "price_changed" || eventName === "price") { return; }
        /* Bilinmeyen olayları ilk dakikalarda şemayı öğrenmek için logla. */
        if (eventName.indexOf("price") !== -1) {
          handlePrice(args[0], eventName);
        } else {
          log("info", "Bilinmeyen socket olayi", {
            event: String(eventName),
            payload: redactText(safeJson(args[0])).substring(0, 300)
          });
        }
      } catch (e) {
        log("error", "Olay isleme hatasi", Object.assign({
          socket: socketState
        }, errorFields(e)));
      }
    });
  } catch (e) {
    /* io() veya dinleyici kaydi basarisiz olduysa yarim socket birakma;
     * artan bekleme ile yeniden dene ki WebSocket akisi toparlansin. */
    detachSocket(socket, "connect-failed");
    socketState = "error";
    log("error", "Harem baglantisi baslatilamadi", Object.assign({
      url: safeUrl(HAREM_URL),
      attempt: reconnectAttempts + 1
    }, errorFields(e)));
    writeConnectionStatus({ harem: "error", note: "baglanti baslatilamadi" });
    scheduleReconnect("connect-failed");
  }
}

/* Sessiz baglantiyi kontrollu kapatir ve yeniden baglanmayi zamanlar.
 * Zaten yeniden baglaniyorsa ikinci bir kapatma/dongu baslatmaz. */
function reconnectAfterSilence() {
  try {
    if (shuttingDown) return false;
    if (socketState !== "connected" || !haremSocket) {
      log("debug", "Sessizlik yenilemesi atlandi; baglanti zaten yeniden kuruluyor", {
        socket: socketState
      });
      return false;
    }
    const now = Date.now();
    const reference = lastActivityAt();
    if (!HaremMap.isFeedSilent(reference, now, SILENCE_TIMEOUT_MS)) return false;

    const socket = haremSocket;
    clearStabilityTimer();
    socketState = "reconnecting";
    log("warn", "Fiyat akisinda sessizlik; baglanti yenileniyor", {
      silenceMs: now - reference,
      silenceTimeoutMs: SILENCE_TIMEOUT_MS,
      attempt: reconnectAttempts + 1,
      socket: socketState
    });
    detachSocket(socket, "silence");
    writeConnectionStatus({
      harem: "reconnecting",
      note: "sessizlik: yeni fiyat bekleniyor"
    });
    scheduleReconnect("silence", SILENCE_RECONNECT_DELAY_MS);
    return true;
  } catch (e) {
    log("error", "Sessizlik sonrasi yenileme hatasi", Object.assign({
      socket: socketState
    }, errorFields(e)));
    return false;
  }
}

/* Gonderilen bir sembol kaydindaki sayisal olmayan (NaN/Infinity/bos) alanlari
 * anlamli sekilde loglar. mapPriceMessage bu alanlari sessizce atladigi icin
 * reddetme nedeni burada acikca belirtilir; kismi guncellemelerde alanin
 * HIC gonderilmemesi normaldir ve uyari uretmez. */
function reportUnusableFields(symbol, rec, via) {
  const fieldMap = HaremMap.FIELD_MAP[symbol];
  if (!fieldMap) return;
  const pairs = [
    { source: fieldMap.buy, target: fieldMap.targetBuy },
    { source: fieldMap.sell, target: fieldMap.targetSell }
  ];
  for (const pair of pairs) {
    try {
      const value = rec[pair.source];
      if (value === undefined || value === null) continue;
      if (typeof value === "string" && value.trim() === "") {
        log("warn", "Gecersiz fiyat alani; alan atlandi", {
          via: via,
          symbol: symbol,
          field: pair.target,
          reason: "bos deger"
        });
        continue;
      }
      const num = HaremMap.toNumber(value);
      if (!Number.isFinite(num)) {
        log("warn", "Gecersiz fiyat alani; alan atlandi", {
          via: via,
          symbol: symbol,
          field: pair.target,
          reason: "sayisal olmayan deger"
        });
        continue;
      }
      if (num <= 0) {
        log("warn", "Gecersiz fiyat alani; alan atlandi", {
          via: via,
          symbol: symbol,
          field: pair.target,
          reason: "sifir veya negatif deger"
        });
      }
    } catch (e) {
      log("warn", "Fiyat alani okunamadi; alan atlandi", Object.assign({
        via: via,
        symbol: symbol,
        field: pair.target
      }, errorFields(e)));
    }
  }
}

/* Ayni meta.time ile gelen tekrar yayinlari tespit eder: kabul edilen
 * degerler onceki gecerli degerlerle birebir ayniysa Firebase'e yeniden
 * yazilmaz (aksi halde updatedAt tazelenip eski veri yeniymis gibi gorunur). */
function sameAcceptedValues(accepted, previous) {
  if (!previous || typeof previous !== "object") return false;
  const keys = Object.keys(accepted);
  if (keys.length === 0) return false;
  for (const key of keys) {
    let prevValue;
    try { prevValue = previous[key]; } catch (e) { return false; }
    if (typeof accepted[key] === "number") {
      const prevNumber = HaremMap.toNumber(prevValue);
      if (!Number.isFinite(prevNumber) || prevNumber !== accepted[key]) return false;
    } else if (prevValue !== accepted[key]) {
      return false;
    }
  }
  return true;
}

/* Ayni mesaj icinde alis > satis olan semboller bozuk yayindir: her iki
 * alan da yazilmaz, onceki gecerli fiyatlar korunur. Tek tarafin
 * (kismi guncelleme) geldigi durumda bu kontrol YAPILMAZ; boylece normal
 * akis gereksiz yere reddedilmez. */
function dropInvertedPairs(values, via) {
  let dropped = 0;
  const symbols = Object.keys(HaremMap.FIELD_MAP);
  for (const symbol of symbols) {
    const map = HaremMap.FIELD_MAP[symbol];
    const buy = values[map.targetBuy];
    const sell = values[map.targetSell];
    if (typeof buy !== "number" || typeof sell !== "number") continue;
    if (!Number.isFinite(buy) || !Number.isFinite(sell)) continue;
    /* Sifir/negatif gibi TEK basina gecersiz alanlar bu kontrole girmez;
     * validatePartial yalnizca o alanin kendisini reddeder, diger alan
     * (alis 6330 / satis 0 gibi) yazilmaya devam eder. */
    if (buy <= 0 || sell <= 0) continue;
    if (!(buy > sell)) continue;
    delete values[map.targetBuy];
    delete values[map.targetSell];
    dropped++;
    log("warn", "Bozuk yayin: alis satisin ustunde; par cifti yazilmadi", {
      via: via,
      symbol: symbol,
      field: map.targetBuy + "/" + map.targetSell,
      reason: "alis (" + buy + ") > satis (" + sell + ")"
    });
  }
  return dropped;
}

/* CANLI DOGRULANMIS sema (probe 2026-11-03):
 *   { meta: { time: <ms> }, data: { ALTIN:{alis,satis,...}, USDTRY:{...},
 *     EURTRY:{...}, CEYREK_YENI:{...}, ... } }
 * Eski/bilesim varyantlari da (data Without sarmalayici, tek-sembol {symbol,...})
 * geride birakilr, boylece sunucu protokol degistirirse cod cokmez. */
function handlePrice(data, via) {
  /* HATA IZOLASYONU: Tek bir bozuk mesaj (beklenmeyen sema, hata firlatan
   * getter/proxy, asiri buyuk/bozuk deger vb.) buradan disari sizmaz.
   * Boylece socket.io dinleyicisi ve servisin tamami ayakta kalir. */
  try {
    if (!data || typeof data !== "object") return;
    const receivedAt = Date.now();

    /* meta.time'i ancak alis saatiyle uyumluysa kullan; altı saatlik saat
     * sapmasi canli olayi eski veri gibi reddetmemeli. */
    const serverTime = HaremMap.normalizeMarketTime(
      data.meta && data.meta.time, receivedAt, 180000
    );

    /* Sembol haritasi: dogru yer data.data altindadir. */
    const symRoot = (data.data && typeof data.data === "object") ? data.data : data;
    let merged = {};

    /* Biçim A (dogrulanmis): { SEMBOL: {alis,satis} , ... } */
    for (const symbol of Object.keys(symRoot)) {
      try {
        const rec = symRoot[symbol];
        if (rec && typeof rec === "object") {
          reportUnusableFields(symbol, rec, via);
          const m = mapPriceMessage(symbol, rec);
          if (m) merged = Object.assign(merged, m);
        }
      } catch (e) {
        /* Bozuk sembol kaydi diger sembolleri (ALTIN/USDTRY/EURTRY) engellemez. */
        log("warn", "Sembol kaydi atlandi", Object.assign({
          via: via,
          symbol: symbol
        }, errorFields(e)));
      }
    }
    /* Biçim B (yedek): { symbol: "ALTIN", alis, satis } */
    if (Object.keys(merged).length === 0 && data.symbol) {
      try {
        reportUnusableFields(data.symbol, data, via);
        const m = mapPriceMessage(data.symbol, data);
        if (m) merged = m;
      } catch (e) {
        log("warn", "Tek sembol kaydi atlandi", Object.assign({
          via: via
        }, errorFields(e)));
      }
    }

    if (Object.keys(merged).length === 0) {
      log("warn", "Eslesmeyen fiyat mesaji", {
        via: via,
        payload: redactText(safeJson(data)).substring(0, 300)
      });
      return;
    }

    /* Bozuk yayin (alis > satis) varsa o cift silinir; diger semboller
     * ayni mesajda sorunsuz devam eder. */
    if (dropInvertedPairs(merged, via) > 0 && Object.keys(merged).length === 0) {
      log("warn", "Mesajda gecerli fiyat kalmadi; yoksayildi", { via: via });
      return;
    }

    /* Dogrulama yazimdan ONCE yapilir: tamamen gecersiz bir mesaj
     * canlilik zamanini ve lastMarketTime'i ilerletmez. Aksi halde
     * bozuk bir meta.time sonraki gecerli olaylarin "OLD_EVENT" diye
     * reddedilmesine yol acabilirdi. */
    const result = validatePartial(merged, via);
    const acceptedKeys = Object.keys(result.accepted);
    if (acceptedKeys.length === 0) {
      log("warn", "Tum fiyat alanlari reddedildi", {
        via: via,
        rejectedCount: result.rejectedCount
      });
      return;
    }

    if (serverTime && lastMarketTime && serverTime < lastMarketTime) {
      log("info", "Eski fiyat olayi yoksayildi", {
        via: via,
        serverTime: serverTime,
        lastMarketTime: lastMarketTime
      });
      return;
    }

    /* Ayni zaman damgasi + ayni degerler = tekrar yayin. Fiyat degismedigi
     * icin Firebase'e yazilmaz; ancak akis canli oldugundan lastMessageAt
     * guncellenir. */
    if (serverTime && serverTime === lastMarketTime &&
        sameAcceptedValues(result.accepted, lastGood)) {
      lastMessageAt = receivedAt;
      receivedSinceConnect = true;
      log("info", "Ayni fiyat mesaji tekrar geldi; Firebase yazimi atlandi", {
        via: via,
        serverTime: serverTime,
        fields: acceptedKeys
      });
      return;
    }

    /* Yalnizca dogrulanmis fiyatlar canlilik zamani sayilir. Boylece baglantisi
     * acik ama veri uretmeyen bir socket "canli" gorunmez. */
    lastMessageAt = receivedAt;
    receivedSinceConnect = true;
    if (serverTime) lastMarketTime = Math.max(lastMarketTime, serverTime);
    writeAccepted(result.accepted, serverTime, via).catch((e) => {
      log("error", "Firebase yazim zinciri hatasi", Object.assign({
        via: via
      }, errorFields(e)));
    });
  } catch (e) {
    log("error", "Fiyat mesaji islenemedi", Object.assign({
      via: via,
      socket: socketState
    }, errorFields(e)));
  }
}

/* Heartbeat: varsayilan 60 sn'de bir durum tazeleme. SILENCE_TIMEOUT_MS
 * boyunca tek bir gecerli fiyat bile gelmediyse baglanti sessiz kabul edilir
 * ve kontrollu bicimde yenilenir. */
heartbeatTimer = setInterval(() => {
  if (shuttingDown) return;
  const now = Date.now();
  try {
    if (activeDataCenter === "canlidoviz") {
      if (!httpPollTimer) { startCanlidovizPolling(); }
      writeConnectionStatus({
        harem: socketState,
        provider: activeDataCenter,
        note: "Yedek 2 (Canli Doviz HTTP) periyodik akis"
      });
      return;
    }

    if (socketState === "connected" && haremSocket) {
      if (HaremMap.isFeedSilent(lastActivityAt(), now, SILENCE_TIMEOUT_MS)) {
        /* Sessizlik: durum yazimi ve yeniden baglanma reconnectAfterSilence
         * icinde yapilir; burada ikinci kez durum yazilmaz. */
        reconnectAfterSilence();
      } else {
        writeConnectionStatus({
          harem: "connected",
          note: receivedSinceConnect ? "kalp atisi" : "baglanti aktif; yeni fiyat bekleniyor"
        });
      }
      return;
    }

    /* Socket nesnesi tamamen kaybolduysa (or. yenileme timer'i calismadi)
     * heartbeat bir sonraki turu beklemeden yeniden baglanmayi zamanlar. */
    if (!haremSocket && !reconnectTimer) {
      log("warn", "WebSocket yok; yeniden baglanma baslatiliyor", { socket: socketState });
      scheduleReconnect("watchdog");
    }
    writeConnectionStatus({
      harem: socketState,
      note: "yeniden baglanma denemeleri suruyor"
    });
  } catch (e) {
    log("error", "Heartbeat hatasi", Object.assign({
      socket: socketState
    }, errorFields(e)));
  }
}, HEARTBEAT_INTERVAL_MS);

/* Baslangic: once Firebase'deki son gecerli degerleri previous olarak yukle */
(async function start() {
  try {
    const stored = await fb.readCurrentMarket();
    lastGood = (stored && typeof stored === "object") ? stored : {};
    const storedMarketTime = Number(lastGood.marketTime ||
      (lastGood.source === "harem" ? lastGood.updatedAt : 0));
    if (Number.isFinite(storedMarketTime) && storedMarketTime > 0) {
      lastMarketTime = storedMarketTime;
    }
    log("info", "Onceki fiyatlar yuklendi", {
      payload: redactText(safeJson(lastGood)).substring(0, 300)
    });
  } catch (e) {
    log("warn", "Onceki fiyatlar okunamadi (ilk calisma olabilir)", errorFields(e));
  }
  if (typeof fb.subscribeSettings === "function") {
    try {
      unsubSettings = await fb.subscribeSettings((settings) => {
        applyDataCenterSetting(settings);
      });
    } catch (e) {
      log("warn", "Ayar aboneligi baslatilamadi; varsayilan veri merkezi kullaniliyor", errorFields(e));
    }
  }
  connectActiveProvider();
})();

/* Son savunma hatti: mesaj/olay seviyesindeki izolasyona ragmen kacak bir
 * istisna olusursa surec ayakta kalir ve WebSocket yeniden baglanma dongusu
 * devam eder. Ayni hata saniyede tekrarlanirsa (1 dk icinde 10+) log firtinasi
 * ve bozuk durum riskine karsi surec sonlandirilir; Cloud Run yeniden baslatir. */
const uncaughtTimes = [];
process.on("uncaughtException", (e) => {
  const now = Date.now();
  uncaughtTimes.push(now);
  while (uncaughtTimes.length && now - uncaughtTimes[0] > 60000) uncaughtTimes.shift();
  log("error", "Beklenmeyen istisna yakalandi; servis calismaya devam ediyor", Object.assign({
    socket: socketState,
    countLastMinute: uncaughtTimes.length
  }, errorFields(e)));
  if (uncaughtTimes.length >= 10) {
    log("error", "Son 1 dakikada 10+ beklenmeyen istisna; konteyner yeniden baslatilacak", {
      socket: socketState,
      countLastMinute: uncaughtTimes.length
    });
    process.exit(1);
  }
});

process.on("unhandledRejection", (reason) => {
  log("error", "Islenmeyen promise reddi", Object.assign({
    socket: socketState
  }, errorFields(reason)));
});

/* Cloud Run SIGTERM gonderdiginde zamanlayicilar ve socket temizlenir; boylece
 * kapanma sirasinda yeni bir yeniden baglanma dongusu baslamaz. */
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    log("info", "Kapatma sinyali alindi; zamanlayicilar temizleniyor", { signal: signal });
  } catch (e) {
    /* Loglama basarisiz olsa da kapanma surmelidir. */
  }

  clearReconnectTimer();
  clearStabilityTimer();
  clearHttpPollTimer();
  if (typeof unsubSettings === "function") {
    try { unsubSettings(); } catch (e) {}
    unsubSettings = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  const socket = haremSocket;
  haremSocket = null;
  socketState = "shutting_down";
  detachSocket(socket, "shutdown");

  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  try {
    if (typeof server.close === "function") server.close(finish);
    else finish();
  } catch (e) {
    log("warn", "Saglik sunucusu kapatilamadi", errorFields(e));
    finish();
  }
  if (!exited) {
    const force = setTimeout(finish, 5000);
    if (force && typeof force.unref === "function") force.unref();
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
