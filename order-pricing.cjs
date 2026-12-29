'use strict';

const RESELLER_TIERS = Object.freeze([
  { minOrders: 20, level: 'Platine', discountRate: 20 },
  { minOrders: 15, level: 'Or', discountRate: 15 },
  { minOrders: 10, level: 'Argent', discountRate: 10 },
  { minOrders: 5, level: 'Bronze', discountRate: 5 },
  { minOrders: 0, level: 'Initial', discountRate: 0 },
]);

function getResellerTier(orderCount = 0) {
  const count = Math.max(0, Math.floor(Number(orderCount) || 0));
  return RESELLER_TIERS.find(tier => count >= tier.minOrders) || RESELLER_TIERS[RESELLER_TIERS.length - 1];
}

function getUtcIsoWeekKey(value = new Date()) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Date invalide pour le calcul de semaine.');
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  utc.setUTCDate(utc.getUTCDate() + 4 - (utc.getUTCDay() || 7));
  const year = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
  return year + '-W' + String(week).padStart(2, '0');
}

function normalizePricingMode(value = '') {
  const type = String(value || '').trim().toLowerCase();
  if (type.includes('package')) return 'package';
  if (type === 'per_unit' || type.includes('per_unit') || type.includes('per unit') || type.includes('per one') || type.includes('per 1')) return 'per_unit';
  return 'per_1000';
}

/**
 * Captures the sell price, the supplier rate and the discount independently.
 * The multiplier is applied exactly once to the supplier rate; the reseller
 * discount is then applied to the resulting retail price, never to the cost.
 */
function calculateOrderFinancials({
  rate,
  exchangeRate = 1,
  multiplier = 1,
  quantity = 1,
  pricingMode = 'per_1000',
  discountRate = 0,
} = {}) {
  const numericRate = Number(rate);
  const numericExchangeRate = Number(exchangeRate);
  const numericMultiplier = Number(multiplier);
  const numericQuantity = Number(quantity);
  if (!Number.isFinite(numericRate) || numericRate <= 0) throw new RangeError('Tarif fournisseur invalide.');
  if (!Number.isFinite(numericExchangeRate) || numericExchangeRate <= 0) throw new RangeError('Taux de conversion invalide.');
  if (!Number.isFinite(numericMultiplier) || numericMultiplier <= 0) throw new RangeError('Multiplicateur de vente invalide.');

  const mode = normalizePricingMode(pricingMode);
  const finalQuantity = mode === 'package' ? 1 : Math.floor(numericQuantity);
  if (!Number.isSafeInteger(finalQuantity) || finalQuantity <= 0) throw new RangeError('Quantité invalide.');

  const supplierUnitPrice = Math.round(numericRate * numericExchangeRate);
  const retailUnitPrice = Math.round(numericRate * numericExchangeRate * numericMultiplier);
  const listPriceXAF = mode === 'package'
    ? retailUnitPrice
    : mode === 'per_unit'
      ? retailUnitPrice * finalQuantity
      : Math.round(retailUnitPrice * finalQuantity / 1000);
  const providerCostXAF = mode === 'package'
    ? supplierUnitPrice
    : mode === 'per_unit'
      ? supplierUnitPrice * finalQuantity
      : Math.round(supplierUnitPrice * finalQuantity / 1000);

  const requestedDiscount = Number(discountRate);
  const safeDiscountRate = Number.isFinite(requestedDiscount)
    ? Math.min(20, Math.max(0, requestedDiscount))
    : 0;
  const resellerDiscountAmount = Math.round(listPriceXAF * safeDiscountRate / 100);
  const finalPriceXAF = listPriceXAF - resellerDiscountAmount;
  if (!Number.isSafeInteger(listPriceXAF) || listPriceXAF <= 0 ||
      !Number.isSafeInteger(providerCostXAF) || providerCostXAF <= 0 ||
      !Number.isSafeInteger(finalPriceXAF) || finalPriceXAF <= 0) {
    throw new RangeError('Impossible de calculer un prix de commande valide.');
  }

  const estimatedProfitXAF = finalPriceXAF - providerCostXAF;
  return {
    pricingMode: mode,
    quantity: finalQuantity,
    providerCostXAF,
    supplierCostXAF: providerCostXAF,
    listPriceXAF,
    originalCost: listPriceXAF,
    resellerDiscountRate: safeDiscountRate,
    resellerDiscountAmount,
    finalPriceXAF,
    chargedAmountXAF: finalPriceXAF,
    totalCost: finalPriceXAF,
    estimatedProfitXAF,
    profitMarginPct: Math.round((estimatedProfitXAF / finalPriceXAF) * 10000) / 100,
    profitMarkupPct: providerCostXAF > 0
      ? Math.round((estimatedProfitXAF / providerCostXAF) * 10000) / 100
      : null,
    providerMultiplier: numericMultiplier,
    profitCalculationVersion: 2,
  };
}

module.exports = {
  RESELLER_TIERS,
  getResellerTier,
  getUtcIsoWeekKey,
  normalizePricingMode,
  calculateOrderFinancials,
};
