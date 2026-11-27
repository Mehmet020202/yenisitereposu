/* =====================================================================
 * ALTUĞ KUYUMCULUK - Harem Altın Socket.IO Alan Haritalama ve Doğrulama
 * (Node.js 18+, bulut konteyneri içinde çalışır; kullanıcı PC'sinde DEĞİL)
 *
 * DİKKAT: Beklenen alan adları (ALTIN.alis/satis vb.) başlangıç
 * varsayımıdır. Gerçek mesaj yapısı canlı bağlantıyla DOĞRULANMALIDIR.
 * unknownKeys günlüğü, ilk çalıştırmada gerçek şemayı görmek için tutulur.
 * ===================================================================== */

"use strict";

/* SCHEMA VERIFIED by live Socket.IO probe on 2026-11-03:
 * price_changed -> { meta:{time}, data:{ ALTIN|USDTRY|EURTRY: {alis, satis, dir:{alis_dir, satis_dir}, ...} } }
 * Values may be string ("50.0700") or number; toNumber handles both.
 * dir.alis_dir / dir.satis_dir yon bilgisi tasir ("up"/"down"); TV'de ok olarak gosterilir. */
const FIELD_MAP = {
  ALTIN: { buy: "alis", sell: "satis", targetBuy: "hasBuy", targetSell: "hasSell",
    targetBuyDir: "hasBuyDir", targetSellDir: "hasSellDir" },
  USDTRY: { buy: "alis", sell: "satis", targetBuy: "usdBuy", targetSell: "usdSell",
    targetBuyDir: "usdBuyDir", targetSellDir: "usdSellDir" },
  EURTRY: { buy: "alis", sell: "satis", targetBuy: "eurBuy", targetSell: "eurSell",
    targetBuyDir: "eurBuyDir", targetSellDir: "eurSellDir" }
};

function toNumber(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : NaN;
  }
  if (typeof raw !== "string") return NaN;
  let s = raw.replace(/\s/g, "");
  if (s === "") return NaN;
  if (s.indexOf(",") > -1 && s.indexOf(".") > -1) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (s.indexOf(",") > -1) {
    s = s.replace(",", ".");
  } else if (s.indexOf(".") > -1) {
    const parts = s.split(".");
    if (parts.length > 2) {
      s = parts.join("");
    }
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : NaN;
}

function normalizeMarketTime(sourceTime, receivedAt, maxSkewMs) {
  const source = Number(sourceTime);
  const received = Number(receivedAt);
  let skew = Number(maxSkewMs);
  if (!Number.isFinite(received) || received <= 0) return Date.now();
  if (!Number.isFinite(skew) || skew <= 0) skew = 180000;
  if (!Number.isFinite(source) || source <= 0 ||
      Math.abs(received - source) > skew) {
    return received;
  }
  return source;
}

function isFeedSilent(lastEventAt, now, maxSilenceMs) {
  const last = Number(lastEventAt);
  const current = Number(now);
  const limit = Number(maxSilenceMs);
  return Number.isFinite(last) && last > 0 && Number.isFinite(current) &&
    Number.isFinite(limit) && limit > 0 && current - last >= limit;
}

/* Tek bir price_changed kaydı -> { hasBuy..eurSell } kısmi nesnesi.
 * Eşleşme yoksa null döner (bilinmeyen sembol sessizce yoksayılır). */
function mapPriceMessage(symbol, payload) {
  const map = FIELD_MAP[symbol];
  if (!map || !payload || typeof payload !== "object") return null;
  const buy = toNumber(payload[map.buy]);
  const sell = toNumber(payload[map.sell]);
  const out = {};
  let found = false;
  if (Number.isFinite(buy)) { out[map.targetBuy] = buy; found = true; }
  if (Number.isFinite(sell)) { out[map.targetSell] = sell; found = true; }
  /* Yon bilgisi (dir): yalnizca bilinen degerler kaydedilir. */
  if (payload.dir && typeof payload.dir === "object") {
    if (payload.dir.alis_dir === "up" || payload.dir.alis_dir === "down") {
      out[map.targetBuyDir] = payload.dir.alis_dir;
    }
    if (payload.dir.satis_dir === "up" || payload.dir.satis_dir === "down") {
      out[map.targetSellDir] = payload.dir.satis_dir;
    }
  }
  return found ? out : null;
}

/* MAX_JUMP_RATIO: ani fiyat sicramasi esigi. Varsayilan %30'dur (0.30).
 * Gecersiz yapilandirma sıçrama korumasini ASLA devre disi birakmaz:
 * parseMaxJumpRatio hata firlatir, validateFieldPair ise gecersiz esikte
 * guvenli varsayilana doner. */
const DEFAULT_MAX_JUMP_RATIO = 0.30;
const MAX_ALLOWED_JUMP_RATIO = 1;

/* Bos/tanimsiz -> varsayilan. Gecersiz (sayisal olmayan, NaN, Infinity,
 * sifir, negatif veya 1'den buyuk) -> RangeError. Yalnizca ondalik sayi
 * kabul edilir; "1e3", "0x10", "0.3abc" gibi bicimler reddedilir. */
function parseMaxJumpRatio(raw) {
  if (raw === undefined || raw === null) return DEFAULT_MAX_JUMP_RATIO;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || Number.isNaN(raw)) {
      throw new RangeError("MAX_JUMP_RATIO sonlu bir sayi degil: " + raw);
    }
    if (raw <= 0) {
      throw new RangeError("MAX_JUMP_RATIO sifir veya negatif olamaz: " + raw);
    }
    if (raw > MAX_ALLOWED_JUMP_RATIO) {
      throw new RangeError("MAX_JUMP_RATIO en fazla " + MAX_ALLOWED_JUMP_RATIO + ": " + raw);
    }
    return raw;
  }
  let text;
  try { text = String(raw).trim(); } catch (e) {
    throw new RangeError("MAX_JUMP_RATIO okunamadi");
  }
  if (text === "") return DEFAULT_MAX_JUMP_RATIO;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    throw new RangeError("MAX_JUMP_RATIO sayisal degil: " + text);
  }
  const value = Number(text);
  if (!Number.isFinite(value) || Number.isNaN(value)) {
    throw new RangeError("MAX_JUMP_RATIO sonlu bir sayi degil: " + text);
  }
  if (value <= 0) {
    throw new RangeError("MAX_JUMP_RATIO sifir veya negatif olamaz: " + text);
  }
  if (value > MAX_ALLOWED_JUMP_RATIO) {
    throw new RangeError("MAX_JUMP_RATIO en fazla " + MAX_ALLOWED_JUMP_RATIO + ": " + text);
  }
  return value;
}

/* Gecersiz esik degeri sıçrama kontrolunu atlamamali; guvenli varsayilan. */
function resolveJumpLimit(maxJumpRatio) {
  const limit = Number(maxJumpRatio);
  if (Number.isFinite(limit) && !Number.isNaN(limit) && limit > 0 && limit <= MAX_ALLOWED_JUMP_RATIO) {
    return limit;
  }
  return DEFAULT_MAX_JUMP_RATIO;
}

/* Doğrulama: boş/sıfır/negatif/NaN/Infinity/ani sıçrama. */
function validateFieldPair(field, value, previous, maxJumpRatio) {
  /* Yon alanlari (hasBuyDir vb.) sayi degil; up/down beyazi kabul edilir. */
  if (/Dir$/.test(field)) {
    return (value === "up" || value === "down")
      ? { ok: true, value: value }
      : { ok: false, reason: field + ": gecersiz yon degeri" };
  }
  const num = typeof value === "number" ? value : toNumber(value);
  if (typeof num !== "number" || Number.isNaN(num)) {
    return { ok: false, reason: field + ": NaN veya bos" };
  }
  if (!Number.isFinite(num)) {
    return { ok: false, reason: field + ": Infinity" };
  }
  if (num <= 0) {
    return { ok: false, reason: field + ": sifir/negatif" };
  }
  const prev = toNumber(previous);
  if (Number.isFinite(prev) && prev > 0) {
    const limit = resolveJumpLimit(maxJumpRatio);
    const ratio = Math.abs(num - prev) / prev;
    if (!Number.isFinite(ratio) || ratio > limit) {
      return { ok: false, reason: field + ": olagan dışi sıçrama %" + Math.round(ratio * 100) };
    }
  }
  return { ok: true, value: num };
}

module.exports = {
  FIELD_MAP,
  DEFAULT_MAX_JUMP_RATIO,
  MAX_ALLOWED_JUMP_RATIO,
  parseMaxJumpRatio,
  resolveJumpLimit,
  toNumber,
  normalizeMarketTime,
  isFeedSilent,
  mapPriceMessage,
  validateFieldPair
};
