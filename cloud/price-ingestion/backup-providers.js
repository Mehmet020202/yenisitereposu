/* =====================================================================
 * ALTUĞ KUYUMCULUK - Yedek Veri Merkezleri Ayrıştırıcı Modülü (Node.js)
 * =====================================================================
 * Yedek 1: Altın.app (s.altin.app - Socket.IO "c" olayı)
 * Yedek 2: Canlı Döviz - Kapalı Çarşı (canlidoviz.com - HTTPS HTML)
 * Yedek 3: Anlık Altın Fiyatları - Kapalıçarşı (socket.anlikaltinfiyatlari.com)
 * Yedek 4: Elazığ Sarrafiye - KUR (wss://socket-kv.sarrafiye.net)
 * ===================================================================== */

"use strict";

const https = require("https");

const VALID_PROVIDERS = {
  harem: true,
  altin_app: true,
  canlidoviz: true,
  anlik_altin: true,
  elazig_sarrafiye: true
};

function normalizeDataCenter(val) {
  const s = String(val || "").trim();
  if (s === "1") return "altin_app";
  if (s === "2") return "canlidoviz";
  if (s === "3") return "anlik_altin";
  if (s === "4") return "elazig_sarrafiye";
  if (s === "0" || !s) return "harem";
  return VALID_PROVIDERS[s] ? s : "harem";
}

function parsePriceNumber(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  if (val === null || val === undefined) return NaN;
  const cleaned = String(val).trim().replace(/[^\d.,-]/g, "");
  if (!cleaned) return NaN;
  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");
  let n;
  if (lastComma !== -1 && lastDot !== -1) {
    n = lastComma > lastDot
      ? parseFloat(cleaned.replace(/\./g, "").replace(",", "."))
      : parseFloat(cleaned.replace(/,/g, ""));
  } else if (lastComma !== -1) {
    n = parseFloat(cleaned.replace(",", "."));
  } else {
    n = parseFloat(cleaned);
  }
  return Number.isFinite(n) ? n : NaN;
}

/* Yedek 1: Altın.app ("1186|buy|sell,1114|buy|sell,1194|buy|sell") */
function parseAltinAppPayload(payload) {
  const out = {};
  if (payload === null || payload === undefined) return out;
  const rows = String(payload).split(",");
  for (const row of rows) {
    const parts = row.split("|");
    if (parts.length < 3) continue;
    const code = parts[0];
    const buy = parsePriceNumber(parts[1]);
    const sell = parsePriceNumber(parts[2]);
    if (code === "1186") {
      if (Number.isFinite(buy) && buy > 0) out.hasBuy = buy;
      if (Number.isFinite(sell) && sell > 0) out.hasSell = sell;
    } else if (code === "1114") {
      if (Number.isFinite(buy) && buy > 0) out.usdBuy = buy;
      if (Number.isFinite(sell) && sell > 0) out.usdSell = sell;
    } else if (code === "1194") {
      if (Number.isFinite(buy) && buy > 0) out.eurBuy = buy;
      if (Number.isFinite(sell) && sell > 0) out.eurSell = sell;
    } else if (code === "12") {
      if (Number.isFinite(buy) && buy > 0) out.onsBuy = buy;
      if (Number.isFinite(sell) && sell > 0) out.onsSell = sell;
    }
  }
  return out;
}

/* Yedek 2: Canlı Döviz HTML span[cid][dt] ayrıştırıcı */
function extractSpan(html, cid, dt) {
  if (!html || typeof html !== "string") return NaN;
  const re1 = new RegExp('<span[^>]*\\bcid=["\']' + cid + '["\'][^>]*\\bdt=["\']' + dt + '["\'][^>]*>([^<]+)<\\/span>', "i");
  const m1 = re1.exec(html);
  if (m1 && m1[1]) return parsePriceNumber(m1[1]);
  const re2 = new RegExp('<span[^>]*\\bdt=["\']' + dt + '["\'][^>]*\\bcid=["\']' + cid + '["\'][^>]*>([^<]+)<\\/span>', "i");
  const m2 = re2.exec(html);
  if (m2 && m2[1]) return parsePriceNumber(m2[1]);
  return NaN;
}

function parseCanlidovizHasHtml(html) {
  const out = {};
  const buy = extractSpan(html, "1186", "bA");
  const sell = extractSpan(html, "1186", "amount");
  if (Number.isFinite(buy) && buy > 0) out.hasBuy = buy;
  if (Number.isFinite(sell) && sell > 0) out.hasSell = sell;
  const onsBuy = extractSpan(html, "12", "bA");
  const onsSell = extractSpan(html, "12", "amount");
  if (Number.isFinite(onsBuy) && onsBuy > 0) out.onsBuy = onsBuy;
  if (Number.isFinite(onsSell) && onsSell > 0) out.onsSell = onsSell;
  if (!out.onsBuy && out.onsSell) out.onsBuy = out.onsSell;
  if (!out.onsSell && out.onsBuy) out.onsSell = out.onsBuy;
  return out;
}

function parseCanlidovizCurrenciesHtml(html) {
  const out = {};
  let usdBuy = extractSpan(html, "1114", "bA");
  if (!Number.isFinite(usdBuy)) usdBuy = extractSpan(html, "1", "bA");
  let usdSell = extractSpan(html, "1114", "amount");
  if (!Number.isFinite(usdSell)) usdSell = extractSpan(html, "1", "amount");
  let eurBuy = extractSpan(html, "1194", "bA");
  if (!Number.isFinite(eurBuy)) eurBuy = extractSpan(html, "50", "bA");
  let eurSell = extractSpan(html, "1194", "amount");
  if (!Number.isFinite(eurSell)) eurSell = extractSpan(html, "50", "amount");

  if (Number.isFinite(usdBuy) && usdBuy > 0) out.usdBuy = usdBuy;
  if (Number.isFinite(usdSell) && usdSell > 0) out.usdSell = usdSell;
  if (Number.isFinite(eurBuy) && eurBuy > 0) out.eurBuy = eurBuy;
  if (Number.isFinite(eurSell) && eurSell > 0) out.eurSell = eurSell;
  return out;
}

/* Yedek 3: Anlık Altın Fiyatları - Kapalıçarşı */
function parseAnlikAltinPayload(response) {
  const out = {};
  if (!response) return out;
  let data = response;
  if (typeof response === "string") {
    try { data = JSON.parse(response); } catch (e) { return out; }
  }
  if (!data || typeof data !== "object") return out;
  if (data.HAS && typeof data.HAS === "object") {
    const b = parsePriceNumber(data.HAS.alis);
    const s = parsePriceNumber(data.HAS.satis);
    if (Number.isFinite(b) && b > 0) out.hasBuy = b;
    if (Number.isFinite(s) && s > 0) out.hasSell = s;
  }
  if (data.USDTRY && typeof data.USDTRY === "object") {
    const b = parsePriceNumber(data.USDTRY.alis);
    const s = parsePriceNumber(data.USDTRY.satis);
    if (Number.isFinite(b) && b > 0) out.usdBuy = b;
    if (Number.isFinite(s) && s > 0) out.usdSell = s;
  }
  if (data.EURTRY && typeof data.EURTRY === "object") {
    const b = parsePriceNumber(data.EURTRY.alis);
    const s = parsePriceNumber(data.EURTRY.satis);
    if (Number.isFinite(b) && b > 0) out.eurBuy = b;
    if (Number.isFinite(s) && s > 0) out.eurSell = s;
  }
  if (data.ONS && typeof data.ONS === "object") {
    const b = parsePriceNumber(data.ONS.alis);
    const s = parsePriceNumber(data.ONS.satis);
    if (Number.isFinite(b) && b > 0) out.onsBuy = b;
    if (Number.isFinite(s) && s > 0) out.onsSell = s;
    if (!out.onsBuy && out.onsSell) out.onsBuy = out.onsSell;
    if (!out.onsSell && out.onsBuy) out.onsSell = out.onsBuy;
  }
  return out;
}

/* Yedek 4: Elazığ Sarrafiye - KUR (wss://socket-kv.sarrafiye.net) */
function parseElazigSarrafiyePayload(payload) {
  const out = {};
  if (!payload) return out;
  let data = payload;
  if (typeof payload === "string") {
    try { data = JSON.parse(payload); } catch (e) { return out; }
  }
  if (!data || typeof data !== "object") return out;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  if (root.ALTIN && typeof root.ALTIN === "object") {
    const b = parsePriceNumber(root.ALTIN.alis);
    const s = parsePriceNumber(root.ALTIN.satis);
    if (Number.isFinite(b) && b > 0) out.hasBuy = b;
    if (Number.isFinite(s) && s > 0) out.hasSell = s;
  }
  if (root.USDTRY && typeof root.USDTRY === "object") {
    const b = parsePriceNumber(root.USDTRY.alis);
    const s = parsePriceNumber(root.USDTRY.satis);
    if (Number.isFinite(b) && b > 0) out.usdBuy = b;
    if (Number.isFinite(s) && s > 0) out.usdSell = s;
  }
  if (root.EURTRY && typeof root.EURTRY === "object") {
    const b = parsePriceNumber(root.EURTRY.alis);
    const s = parsePriceNumber(root.EURTRY.satis);
    if (Number.isFinite(b) && b > 0) out.eurBuy = b;
    if (Number.isFinite(s) && s > 0) out.eurSell = s;
  }
  if (root.ONS && typeof root.ONS === "object") {
    const b = parsePriceNumber(root.ONS.alis);
    const s = parsePriceNumber(root.ONS.satis);
    if (Number.isFinite(b) && b > 0) out.onsBuy = b;
    if (Number.isFinite(s) && s > 0) out.onsSell = s;
    if (!out.onsBuy && out.onsSell) out.onsBuy = out.onsSell;
    if (!out.onsSell && out.onsBuy) out.onsSell = out.onsBuy;
  }
  return out;
}

function fetchHttpsText(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { "User-Agent": "AltugPriceIngestion/1.0" },
      timeout: timeoutMs || 10000
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error("HTTP " + res.statusCode));
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve(body));
    });
    req.on("timeout", () => {
      req.destroy(new Error("HTTP zaman asimi"));
    });
    req.on("error", reject);
  });
}

async function fetchCanlidovizAll() {
  const [hasRes, curRes, onsRes] = await Promise.allSettled([
    fetchHttpsText("https://canlidoviz.com/altin-fiyatlari/kapali-carsi/has-altin", 10000),
    fetchHttpsText("https://canlidoviz.com/doviz-kurlari/kapali-carsi", 10000),
    fetchHttpsText("https://canlidoviz.com/altin-fiyatlari", 10000)
  ]);
  const out = {};
  if (hasRes.status === "fulfilled") {
    Object.assign(out, parseCanlidovizHasHtml(hasRes.value));
  }
  if (curRes.status === "fulfilled") {
    Object.assign(out, parseCanlidovizCurrenciesHtml(curRes.value));
  }
  if (onsRes.status === "fulfilled") {
    const onsParsed = parseCanlidovizHasHtml(onsRes.value);
    if (onsParsed.onsBuy) out.onsBuy = onsParsed.onsBuy;
    if (onsParsed.onsSell) out.onsSell = onsParsed.onsSell;
  }
  if (Object.keys(out).length === 0) {
    const err = (hasRes.status === "rejected" && hasRes.reason) ||
      (curRes.status === "rejected" && curRes.reason) ||
      new Error("Canli Doviz verisi ayristirilamadi");
    throw err;
  }
  return out;
}

module.exports = {
  normalizeDataCenter,
  parsePriceNumber,
  parseAltinAppPayload,
  parseCanlidovizHasHtml,
  parseCanlidovizCurrenciesHtml,
  parseAnlikAltinPayload,
  parseElazigSarrafiyePayload,
  fetchCanlidovizAll
};
