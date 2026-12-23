/* =====================================================================
 * ALTUĞ KUYUMCULUK - HAS Hesaplama Motoru (ES5, eski tarayıcı uyumlu)
 * =====================================================================
 * Kesin hesaplama kuralı:
 *  - Alış ve satış AYNI ortak HAS referansından hesaplanır.
 *  - goldReference = "has_buy"  -> bütün ürünler HAS ALIŞ bazlı
 *  - goldReference = "has_sell" -> bütün ürünler HAS SATIŞ bazlı
 *  - USD/EUR düzeltmeleri ALTI değil, doğrudan TL eklenip çıkarılır.
 *  - Hesaplama sırasında YUVARLAMA YOKTUR; yuvarlama yalnızca gösterimde
 *    (PriceFormatter) yapılır.
 * ===================================================================== */

var PriceEngine = (function () {
  "use strict";

  var ONS_GRAM = 31.1034768; /* 1 ons (troy oz) = 31.1034768 g */

  /* Ortak HAS referans değerini seçer. */
  function getBasePrice(market, settings) {
    if (!market) { return null; }
    var ref = settings && settings.goldReference ? settings.goldReference : "has_buy";
    var base = ref === "has_sell" ? market.hasSell : market.hasBuy;
    var n = parseFloat(base);
    if (!isFinite(n) || n <= 0) { return null; }
    var offset = settings && typeof settings.hasPriceOffset !== "undefined"
      ? parseFloat(settings.hasPriceOffset) : 0;
    if (isFinite(offset) && offset !== 0) {
      n = Math.max(0.01, n + offset);
    }
    return n;
  }

  /* Tek ürün için alış/satış hesaplar.
   * Ürün nesnesi: { name, buyMultiplier, sellMultiplier, ... } */
  function calcProduct(product, market, settings) {
    var base = getBasePrice(market, settings);
    if (base === null) { return null; }
    var buyM = parseFloat(product.buyMultiplier);
    var sellM = parseFloat(product.sellMultiplier);
    var out = { base: base, buy: null, sell: null };
    if (isFinite(buyM) && buyM > 0) { out.buy = base * buyM; }
    if (isFinite(sellM) && sellM > 0) { out.sell = base * sellM; }
    return out;
  }

  /* Bütün aktif ürünleri hesaplar.
   * Sonuç: { "ID": { buy, sell, base }, ... } */
  function calcAll(products, market, settings) {
    var results = {};
    var id, p;
    if (!products) { return results; }
    for (id in products) {
      if (!products.hasOwnProperty(id)) { continue; }
      p = products[id];
      if (!p || p.archived === true || p.active === false) { continue; }
      results[id] = calcProduct(p, market, settings);
    }
    return results;
  }

  /* USD/EUR: sabit TL düzeltmesi (pozitif/negatif kabul edilir). */
  function calcCurrency(buyRaw, sellRaw, adjBuy, adjSell) {
    var b = parseFloat(buyRaw);
    var s = parseFloat(sellRaw);
    var ab = parseFloat(adjBuy);
    var as = parseFloat(adjSell);
    if (isNaN(ab)) { ab = 0; }
    if (isNaN(as)) { as = 0; }
    return {
      buy: isFinite(b) ? b + ab : null,
      sell: isFinite(s) ? s + as : null
    };
  }

  function calcUsd(market, adjustments) {
    adjustments = adjustments || {};
    return calcCurrency(market.usdBuy, market.usdSell,
      adjustments.usdBuyAdjustment, adjustments.usdSellAdjustment);
  }

  function calcEur(market, adjustments) {
    adjustments = adjustments || {};
    return calcCurrency(market.eurBuy, market.eurSell,
      adjustments.eurBuyAdjustment, adjustments.eurSellAdjustment);
  }

  /* ONS ($): Önce gerçek piyasa onsBuy/onsSell alanları kullanılır (USD veya
   * HAS fiyat farkından etkilenmez). Sağlayıcı ons vermediyse ham piyasa
   * verilerinden hesaplanır: (ham HAS x 31.1034768) / ham USD. */
  function calcOns(market) {
    if (!market) { return { buy: null, sell: null }; }
    var ob = parseFloat(market.onsBuy), os = parseFloat(market.onsSell);
    if ((isFinite(ob) && ob > 0) || (isFinite(os) && os > 0)) {
      var realBuy = (isFinite(ob) && ob > 0) ? ob : os;
      var realSell = (isFinite(os) && os > 0) ? os : ob;
      return { buy: realBuy, sell: realSell };
    }
    var gb = parseFloat(market.hasBuy), gs = parseFloat(market.hasSell);
    var ub = parseFloat(market.usdBuy), us = parseFloat(market.usdSell);
    var out = { buy: null, sell: null };
    if (isFinite(gb) && gb > 0 && isFinite(ub) && ub > 0) { out.buy = gb * ONS_GRAM / ub; }
    if (isFinite(gs) && gs > 0 && isFinite(us) && us > 0) { out.sell = gs * ONS_GRAM / us; }
    return out;
  }

  return {
    getBasePrice: getBasePrice,
    calcProduct: calcProduct,
    calcAll: calcAll,
    calcUsd: calcUsd,
    calcEur: calcEur,
    calcOns: calcOns
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = PriceEngine;
}
