'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getResellerTier,
  getUtcIsoWeekKey,
  calculateOrderFinancials,
} = require('../order-pricing.cjs');

test('reseller tiers follow the published order thresholds', () => {
  assert.deepEqual(getResellerTier(0), { minOrders: 0, level: 'Initial', discountRate: 0 });
  assert.equal(getResellerTier(4).discountRate, 0);
  assert.equal(getResellerTier(5).level, 'Bronze');
  assert.equal(getResellerTier(10).level, 'Argent');
  assert.equal(getResellerTier(15).level, 'Or');
  assert.equal(getResellerTier(20).level, 'Platine');
  assert.equal(getResellerTier(100).discountRate, 20);
});

test('the reseller discount is applied once to the retail price, not to supplier cost', () => {
  const result = calculateOrderFinancials({
    rate: 1, exchangeRate: 650, multiplier: 1.51, quantity: 1000,
    pricingMode: 'per_1000', discountRate: 5,
  });
  assert.equal(result.providerCostXAF, 650);
  assert.equal(result.listPriceXAF, 982);
  assert.equal(result.resellerDiscountAmount, 49);
  assert.equal(result.finalPriceXAF, 933);
  assert.equal(result.estimatedProfitXAF, 283);
  assert.equal(result.profitCalculationVersion, 2);
});

test('package and per-unit services use their own charging units', () => {
  const pack = calculateOrderFinancials({
    rate: 2, exchangeRate: 650, multiplier: 1.5, quantity: 50, pricingMode: 'package',
  });
  assert.equal(pack.quantity, 1);
  assert.equal(pack.listPriceXAF, 1950);
  assert.equal(pack.providerCostXAF, 1300);

  const perUnit = calculateOrderFinancials({
    rate: 0.01, exchangeRate: 650, multiplier: 2, quantity: 100,
    pricingMode: 'per_unit',
  });
  assert.equal(perUnit.providerCostXAF, 700);
  assert.equal(perUnit.listPriceXAF, 1300);
});

test('loss-making discounts are represented as negative margin rather than hidden', () => {
  const result = calculateOrderFinancials({
    rate: 1, exchangeRate: 650, multiplier: 1.1, quantity: 1000,
    pricingMode: 'per_1000', discountRate: 20,
  });
  assert.equal(result.finalPriceXAF, 572);
  assert.equal(result.providerCostXAF, 650);
  assert.equal(result.estimatedProfitXAF, -78);
  assert.ok(result.profitMarginPct < 0);
});

test('the UTC week key handles ISO week-year boundaries', () => {
  assert.equal(getUtcIsoWeekKey(new Date('2021-01-01T12:00:00Z')), '2020-W53');
  assert.equal(getUtcIsoWeekKey(new Date('2021-01-04T12:00:00Z')), '2021-W01');
});

test('client input cannot raise the discount above the published maximum', () => {
  const result = calculateOrderFinancials({
    rate: 1, exchangeRate: 650, multiplier: 1.51, quantity: 1000,
    pricingMode: 'per_1000', discountRate: 99,
  });
  assert.equal(result.resellerDiscountRate, 20);
});
