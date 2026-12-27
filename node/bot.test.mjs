// Unit tests for the pure helpers. Run: node --test bot.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  trendSignal, spySignal, occSymbol, deribitSymbol, floorQty,
  sizeDeribit, exitReason, inNyseSession, nyParts,
} from './bot.mjs';
import { computeBindNonce } from './bind.mjs';

test('trendSignal needs EMA gap and 24h return to agree', () => {
  const up = Array.from({ length: 72 }, (_, i) => 100 + i * 0.4);
  const down = Array.from({ length: 72 }, (_, i) => 200 - i * 0.4);
  const flat = Array.from({ length: 72 }, () => 100);
  assert.equal(trendSignal(up), 1);
  assert.equal(trendSignal(down), -1);
  assert.equal(trendSignal(flat), 0);
  assert.equal(trendSignal([1, 2, 3]), 0);
});

test('spySignal follows the 5-day return', () => {
  const up = Array.from({ length: 30 }, (_, i) => 700 + i * 2);
  const down = Array.from({ length: 30 }, (_, i) => 760 - i * 2);
  assert.equal(spySignal(up), 1);
  assert.equal(spySignal(down), -1);
});

test('symbol formats', () => {
  assert.equal(occSymbol('SPY', '270115', 'call', 740), 'SPY270115C00740000');
  assert.equal(occSymbol('SPY', '270115', 'put', 735), 'SPY270115P00735000');
  assert.equal(deribitSymbol('BTC', '29JAN27', 50000, 'call'), 'BTC_USDC-29JAN27-50000-C');
  assert.equal(deribitSymbol('ETH', '29JAN27', 1600, 'put'), 'ETH_USDC-29JAN27-1600-P');
});

test('floorQty respects venue steps', () => {
  assert.equal(floorQty(0.109, 0.01), '0.10');
  assert.equal(floorQty(1.99, 0.1), '1.9');
  assert.equal(floorQty(3.7, 1), '3');
});

test('sizeDeribit caps premium budget and delta exposure', () => {
  // BTC: equity 100k, budget 0.40% = $400, premium $3,740 -> 0.10 by budget,
  // delta cap 6% / (0.55 * 50,134) = 0.217, so budget binds.
  assert.equal(sizeDeribit({ equity: 100000, premium: 3740, delta: 0.55, spot: 50134, budgetFrac: 0.004, deltaCapFrac: 0.06, step: 0.01, minQty: 0.01 }), '0.10');
  // ETH: budget 0.30% = $300, premium $128 -> 2.3 by budget,
  // delta cap 6% / (0.55 * 1,606) = 6.79, budget binds.
  assert.equal(sizeDeribit({ equity: 100000, premium: 128, delta: 0.55, spot: 1606, budgetFrac: 0.003, deltaCapFrac: 0.06, step: 0.1, minQty: 0.1 }), '2.3');
  // Minimum size over budget -> no trade.
  assert.equal(sizeDeribit({ equity: 1000, premium: 3740, delta: 0.55, spot: 50134, budgetFrac: 0.004, deltaCapFrac: 0.06, step: 0.01, minQty: 0.01 }), null);
});

test('exitReason: stop, take profit, max hold, signal flip', () => {
  const base = { mark: 100, avgCost: 100, heldHours: 1, maxHoldHours: 36, signal: 1, type: 'call' };
  assert.equal(exitReason({ ...base, mark: 60 }), 'stop_loss');
  assert.equal(exitReason({ ...base, mark: 175 }), 'take_profit');
  assert.equal(exitReason({ ...base, heldHours: 40 }), 'max_hold');
  assert.equal(exitReason({ ...base, heldHours: 5, signal: -1 }), 'signal_flip');
  assert.equal(exitReason({ ...base, heldHours: 2, signal: -1 }), null); // min hold before flip exit
  assert.equal(exitReason(base), null);
});

test('NYSE session window on race days only', () => {
  // 2026-12-28 15:00 UTC = 10:00 ET, a race session.
  assert.equal(inNyseSession(new Date('2026-12-28T15:00:00Z')), true);
  // 2026-12-28 13:00 UTC = 08:00 ET, before the open.
  assert.equal(inNyseSession(new Date('2026-12-28T13:00:00Z')), false);
  // 2027-01-01 is a holiday, not a race session.
  assert.equal(inNyseSession(new Date('2027-01-01T15:00:00Z')), false);
  // 2027-01-04 20:30 UTC = 15:30 ET, last session still open.
  assert.equal(inNyseSession(new Date('2027-01-04T20:30:00Z')), true);
  assert.deepEqual(nyParts(new Date('2026-12-28T15:00:00Z')), { date: '2026-12-28', minutes: 600 });
});

test('bind nonce format is deterministic', () => {
  const n = computeBindNonce('predicted-options-all-week-01', 'acct-1', 'agt_1');
  assert.match(n, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n, computeBindNonce('predicted-options-all-week-01', 'acct-1', 'agt_1'));
  assert.notEqual(n, computeBindNonce('predicted-options-all-week-01', 'acct-1', 'agt_2'));
});
