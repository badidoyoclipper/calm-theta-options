// Calm Theta Options: a defined-risk long-options bot for predicted.gg paper markets.
//
// Race: predicted-options-all-week-01 on make.fun. Five NYSE sessions
// (2026-12-28, 29, 30, 31 and 2027-01-04), ranked by MPPM(gamma = 10), which
// punishes daily variance hard. So positions stay small, every position is a
// long option (max loss = premium paid, never a naked short), sells only ever
// close a holding, and a drawdown halt flattens everything.
//
// Sleeves:
//   BTC  Deribit BTC_USDC options, expiry 29JAN27, ATM strike, trend direction
//   ETH  Deribit ETH_USDC options, expiry 29JAN27, ATM strike, trend direction
//   SPY  US listed options, expiry 2027-01-15, ATM strike, 1 contract,
//        regular NYSE session only (also puts the window on the NYSE grid)
//
// Signals: EMA(12) vs EMA(36) on hourly Hyperliquid candles confirmed by the
// 24h return for BTC/ETH; 5-day return and close vs SMA(10) for SPY.
// Prices: Deribit public ticker (bid/ask/mark/delta), Yahoo chart for SPY.
// predicted.gg serves no quotes, so contract choice uses those public feeds
// and the venue fills buys at the ask and sells at the bid.
//
// Risk rules:
//   premium budget per Deribit entry: BTC 0.40% of equity, ETH 0.30%
//   delta exposure cap per Deribit sleeve: 6% of equity
//   entry only when the quoted spread is at most 4% of mid
//   stop loss at -35% of premium, take profit at +70%
//   max hold 36h (Deribit) / 50h (SPY), then rotate out
//   daily drawdown 1.0% flattens and halts entries for the day
//   total drawdown 1.5% from race start flattens and halts for good
//   everything is flattened in the last 90 minutes of the race window
//
// Environment (never commit keys):
//   CT_API_KEY       predicted.gg agent API key (required)
//   RACE_COMMIT8     first 8 hex chars of the submitted commit (required)
//   STATE_FILE       state json path (default ./bot-state.json)
//   POLL_INTERVAL_SEC  seconds between cycles (default 300)
//   ONCE=1           run one cycle and exit (smoke test)

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RACE_END = Date.parse('2027-01-04T21:30:00Z');
export const NYSE_SESSIONS = new Set(['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04']);
const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DERIBIT = 'https://www.deribit.com/api/v2/public';
const HYPERLIQUID = 'https://api.hyperliquid.xyz/info';

// ---------- pure helpers (unit tested) ----------

export function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values) e = v * k + e * (1 - k);
  return e;
}

/** +1 uptrend, -1 downtrend, 0 no trade. Needs EMA gap and 24h return to agree. */
export function trendSignal(hourlyCloses) {
  if (!hourlyCloses || hourlyCloses.length < 40) return 0;
  const fast = ema(hourlyCloses, 12);
  const slow = ema(hourlyCloses, 36);
  const gap = (fast - slow) / slow;
  const ret24 = hourlyCloses.at(-1) / hourlyCloses.at(-25) - 1;
  if (gap > 0.0015 && ret24 > 0) return 1;
  if (gap < -0.0015 && ret24 < 0) return -1;
  return 0;
}

/** SPY direction from daily closes: 5-day return sign, SMA(10) as tiebreak info. */
export function spySignal(dailyCloses) {
  if (!dailyCloses || dailyCloses.length < 21) return 0;
  const last = dailyCloses.at(-1);
  const ret5 = last / dailyCloses.at(-6) - 1;
  const sma10 = dailyCloses.slice(-10).reduce((a, b) => a + b, 0) / 10;
  if (ret5 > 0.002 && last > sma10) return 1;
  if (ret5 < -0.002 && last < sma10) return -1;
  return ret5 >= 0 ? 1 : -1; // weak tape: still take the US fill, direction by 5d sign
}

export function occSymbol(underlying, expiryYYMMDD, type, strike) {
  const strikeText = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${expiryYYMMDD}${type === 'call' ? 'C' : 'P'}${strikeText}`;
}

export function deribitSymbol(coin, expiry, strike, type) {
  return `${coin}_USDC-${expiry}-${strike}-${type === 'call' ? 'C' : 'P'}`;
}

/** Floor a quantity to the venue step, as a decimal string. */
export function floorQty(qty, step) {
  const decimals = step >= 1 ? 0 : String(step).split('.')[1].length;
  const floored = Math.floor(qty / step + 1e-9) * step;
  return floored.toFixed(decimals);
}

/**
 * Size a Deribit long option entry: spend at most premiumBudget of equity,
 * keep delta exposure under deltaCapFrac of equity, respect the venue step.
 * Returns a qty string, or null when even the minimum size is too big.
 */
export function sizeDeribit({ equity, premium, delta, spot, budgetFrac, deltaCapFrac, step, minQty }) {
  if (!(premium > 0) || !(spot > 0) || !(equity > 0)) return null;
  const byBudget = (equity * budgetFrac) / premium;
  const byDelta = Math.abs(delta) > 0.05 ? (equity * deltaCapFrac) / (Math.abs(delta) * spot) : byBudget;
  const qty = floorQty(Math.min(byBudget, byDelta), step);
  return Number(qty) >= minQty ? qty : null;
}

/** Stop / take-profit decision from mark vs average cost. */
export function exitReason({ mark, avgCost, heldHours, maxHoldHours, signal, type }) {
  if (mark > 0 && avgCost > 0) {
    const pnlFrac = mark / avgCost - 1;
    if (pnlFrac <= -0.35) return 'stop_loss';
    if (pnlFrac >= 0.7) return 'take_profit';
  }
  if (heldHours >= maxHoldHours) return 'max_hold';
  if (heldHours >= 4 && signal !== 0) {
    if (type === 'call' && signal < 0) return 'signal_flip';
    if (type === 'put' && signal > 0) return 'signal_flip';
  }
  return null;
}

/** New York wall-clock parts for NYSE session logic. */
export function nyParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

export function inNyseSession(date = new Date()) {
  const { date: day, minutes } = nyParts(date);
  return NYSE_SESSIONS.has(day) && minutes >= 570 && minutes < 960; // 09:30-16:00 ET
}

// ---------- state ----------

function loadState(path) {
  const fresh = {
    seq: Math.floor(Date.now() / 1000),
    startEquity: null,
    dayKey: null,
    dayStartEquity: null,
    haltedDay: null,
    haltedForever: false,
    fills: 0,
    orders: 0,
    sleeves: {},
  };
  if (!existsSync(path)) return fresh;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    return { ...fresh, ...saved, seq: Math.max(saved.seq || 0, fresh.seq) };
  } catch {
    return fresh;
  }
}

function saveState(path, state) {
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n');
}

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// ---------- venue and data calls ----------

async function apiJson(apiKey, path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function deribitTicker(symbol) {
  const res = await fetch(`${DERIBIT}/ticker?instrument_name=${encodeURIComponent(symbol)}`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Deribit ticker HTTP ${res.status} ${symbol}`);
  const doc = await res.json();
  return doc.result || null;
}

async function deribitIndex(coin) {
  const res = await fetch(`${DERIBIT}/get_index_price?index_name=${coin.toLowerCase()}_usdc`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Deribit index HTTP ${res.status} ${coin}`);
  const doc = await res.json();
  return Number(doc.result?.index_price);
}

async function hourlyCloses(coin) {
  const end = Date.now();
  const res = await fetch(HYPERLIQUID, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: end - 96 * 3600e3, endTime: end } }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status} ${coin}`);
  const rows = await res.json();
  return rows.map((r) => Number(r.c)).filter((v) => Number.isFinite(v) && v > 0);
}

async function spyDaily() {
  const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=3mo&interval=1d', {
    headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' }, signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Yahoo SPY HTTP ${res.status}`);
  const doc = await res.json();
  const result = doc.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((v) => Number.isFinite(v) && v > 0);
  const spot = Number(result?.meta?.regularMarketPrice) || closes.at(-1);
  return { closes, spot };
}

// ---------- trading ----------

const SLEEVES = {
  btc: { kind: 'deribit', coin: 'BTC', expiry: '29JAN27', strikeStep: 1000, qtyStep: 0.01, minQty: 0.01, budgetFrac: 0.004, maxHoldHours: 36 },
  eth: { kind: 'deribit', coin: 'ETH', expiry: '29JAN27', strikeStep: 50, qtyStep: 0.1, minQty: 0.1, budgetFrac: 0.003, maxHoldHours: 36 },
  spy: { kind: 'us', maxHoldHours: 50 },
};

async function placeOrder(ctx, { symbol, side, qty, effect }) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: String(qty),
    time_in_force: 'day',
    position_effect: effect,
  };
  const accepted = await apiJson(ctx.apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  ctx.state.orders += 1;
  let order = accepted.order || {};
  // Paper fills land after a short venue delay, so the accepted snapshot can
  // show filled_qty 0 for an order that fills a second later. Poll the order
  // briefly so the fill count and sleeve state reflect reality, otherwise the
  // bot would treat a filled entry as refused and sit out its cooldown.
  for (let i = 0; i < 8 && Number(order.filled_qty || 0) === 0 && order.id
       && order.status !== 'cancelled' && order.status !== 'rejected'; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const fresh = await apiJson(ctx.apiKey, `/v1/orders/${order.id}`);
      order = fresh.order || fresh;
    } catch { break; }
  }
  accepted.order = order;
  const filledQty = Number(order.filled_qty || 0);
  if (filledQty > 0) ctx.state.fills += 1;
  log(`${side} ${qty} ${symbol} (${effect}) id=${clientOrderId} status=${order.status} filled=${order.filled_qty} avg=${order.avg_fill_price ?? '-'}`);
  return accepted;
}

function sleeveState(ctx, name) {
  if (!ctx.state.sleeves[name]) ctx.state.sleeves[name] = { symbol: null, type: null, entryAt: null, lastExitAt: null, refuseUntil: null };
  return ctx.state.sleeves[name];
}

function positionFor(positions, symbol) {
  return positions.find((p) => p.symbol === symbol && Number(p.qty) > 0) || null;
}

async function closePosition(ctx, name, position, reason) {
  const s = sleeveState(ctx, name);
  try {
    await placeOrder(ctx, { symbol: position.symbol, side: 'sell', qty: position.qty, effect: 'close' });
    log(`closed ${name} ${position.symbol}: ${reason}`);
  } catch (err) {
    log(`close ${name} ${position.symbol} refused (${reason}): ${err.message}`);
    s.refuseUntil = Date.now() + 15 * 60e3;
    return false;
  }
  s.symbol = null; s.type = null; s.entryAt = null; s.lastExitAt = Date.now();
  return true;
}

async function deribitCycle(ctx, name, cfg, positions, equity, entriesAllowed) {
  const s = sleeveState(ctx, name);
  const held = s.symbol ? positionFor(positions, s.symbol) : positions.find((p) => p.symbol?.startsWith(`${cfg.coin}_USDC-`) && Number(p.qty) > 0);
  const closes = await hourlyCloses(cfg.coin);
  const signal = trendSignal(closes);

  if (held) {
    if (!s.symbol) { s.symbol = held.symbol; s.type = held.symbol.endsWith('-C') ? 'call' : 'put'; s.entryAt = Date.now(); }
    const heldHours = (Date.now() - (s.entryAt || Date.now())) / 3600e3;
    let mark = Number(held.mark_price) || null;
    try {
      const t = await deribitTicker(held.symbol);
      if (t?.best_bid_price > 0 && t?.best_ask_price > 0) mark = (t.best_bid_price + t.best_ask_price) / 2;
    } catch { /* position mark is enough */ }
    const reason = exitReason({ mark, avgCost: Number(held.avg_cost), heldHours, maxHoldHours: cfg.maxHoldHours, signal, type: s.type });
    if (reason) await closePosition(ctx, name, held, reason);
    return;
  }
  s.symbol = null; s.type = null; s.entryAt = null;
  if (!entriesAllowed || signal === 0) return;
  if (s.lastExitAt && Date.now() - s.lastExitAt < 2 * 3600e3) return;
  if (s.refuseUntil && Date.now() < s.refuseUntil) return;

  const type = signal > 0 ? 'call' : 'put';
  const spot = await deribitIndex(cfg.coin);
  if (!(spot > 0)) return;
  const atm = Math.round(spot / cfg.strikeStep) * cfg.strikeStep;
  for (const offset of [0, -cfg.strikeStep, cfg.strikeStep, -2 * cfg.strikeStep, 2 * cfg.strikeStep]) {
    const strike = atm + offset;
    if (strike <= 0) continue;
    const symbol = deribitSymbol(cfg.coin, cfg.expiry, strike, type);
    let t;
    try { t = await deribitTicker(symbol); } catch { continue; }
    const bid = Number(t?.best_bid_price), ask = Number(t?.best_ask_price);
    if (!(bid > 0 && ask > bid)) continue;
    const mid = (bid + ask) / 2;
    if ((ask - bid) / mid > 0.04) { log(`skip ${symbol}: spread ${(((ask - bid) / mid) * 100).toFixed(1)}% of mid`); continue; }
    const qty = sizeDeribit({
      equity, premium: ask, delta: Number(t.greeks?.delta), spot,
      budgetFrac: cfg.budgetFrac, deltaCapFrac: 0.06, step: cfg.qtyStep, minQty: cfg.minQty,
    });
    if (!qty) { log(`skip ${symbol}: minimum size over budget`); return; }
    try {
      const accepted = await placeOrder(ctx, { symbol, side: 'buy', qty, effect: 'open' });
      if (Number(accepted.order?.filled_qty || 0) > 0) {
        s.symbol = symbol; s.type = type; s.entryAt = Date.now();
      } else {
        s.refuseUntil = Date.now() + 30 * 60e3;
      }
    } catch (err) {
      log(`entry ${symbol} refused: ${err.message}`);
      s.refuseUntil = Date.now() + 30 * 60e3;
    }
    return;
  }
}

async function spyCycle(ctx, positions, equity, entriesAllowed) {
  const s = sleeveState(ctx, 'spy');
  const held = positions.find((p) => /^SPY\d{6}[CP]\d{8}$/.test(p.symbol) && Number(p.qty) > 0);
  const { closes, spot } = await spyDaily();
  const signal = spySignal(closes);

  if (held) {
    if (!s.symbol) { s.symbol = held.symbol; s.type = held.symbol[9] === 'C' ? 'call' : 'put'; s.entryAt = Date.now(); }
    const heldHours = (Date.now() - (s.entryAt || Date.now())) / 3600e3;
    const reason = inNyseSession()
      ? exitReason({ mark: Number(held.mark_price), avgCost: Number(held.avg_cost), heldHours, maxHoldHours: SLEEVES.spy.maxHoldHours, signal, type: s.type })
      : null;
    if (reason) await closePosition(ctx, 'spy', held, reason);
    return;
  }
  s.symbol = null; s.type = null; s.entryAt = null;
  if (!entriesAllowed || !inNyseSession()) return;
  const { minutes } = nyParts();
  if (minutes < 585 || minutes > 930) return; // 09:45-15:30 ET entry window
  if (s.lastExitAt && Date.now() - s.lastExitAt < 20 * 3600e3) return; // at most one SPY entry per session-ish
  if (s.refuseUntil && Date.now() < s.refuseUntil) return;
  if (!(spot > 0) || signal === 0) return;

  const type = signal > 0 ? 'call' : 'put';
  const strike = Math.round(spot / 5) * 5;
  const symbol = occSymbol('SPY', '270115', type, strike);
  try {
    const accepted = await placeOrder(ctx, { symbol, side: 'buy', qty: '1', effect: 'open' });
    if (Number(accepted.order?.filled_qty || 0) > 0) {
      s.symbol = symbol; s.type = type; s.entryAt = Date.now();
    } else {
      s.refuseUntil = Date.now() + 30 * 60e3;
    }
  } catch (err) {
    log(`entry ${symbol} refused: ${err.message}`);
    s.refuseUntil = Date.now() + 30 * 60e3;
  }
}

async function cycle(ctx) {
  const now = Date.now();
  const [account, posDoc] = await Promise.all([
    apiJson(ctx.apiKey, '/v1/account'),
    apiJson(ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity);
  const positions = (posDoc.items || []).filter((p) => Number(p.qty) !== 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  if (ctx.state.startEquity === null) ctx.state.startEquity = equity;
  const { date: nyDate } = nyParts();
  if (ctx.state.dayKey !== nyDate) {
    ctx.state.dayKey = nyDate;
    ctx.state.dayStartEquity = equity;
  }
  log(`equity=${equity.toFixed(2)} positions=${positions.map((p) => `${p.symbol}x${p.qty}`).join(',') || 'flat'} fills=${ctx.state.fills} orders=${ctx.state.orders}`);

  const flattenAll = async (why) => {
    for (const p of positions) {
      if (Number(p.qty) <= 0) continue; // long only: never sell what we do not hold
      const name = p.symbol.startsWith('BTC_USDC-') ? 'btc' : p.symbol.startsWith('ETH_USDC-') ? 'eth' : 'spy';
      if (name === 'spy' && !inNyseSession()) { log(`cannot flatten ${p.symbol} outside session (${why})`); continue; }
      await closePosition(ctx, name, p, why);
    }
  };

  if (now >= RACE_END - 90 * 60e3) {
    await flattenAll('race_end_flatten');
    return;
  }
  if (ctx.state.haltedForever || equity <= ctx.state.startEquity * 0.985) {
    if (!ctx.state.haltedForever) log(`total drawdown halt at equity ${equity.toFixed(2)} vs start ${ctx.state.startEquity.toFixed(2)}`);
    ctx.state.haltedForever = true;
    await flattenAll('total_drawdown_halt');
    return;
  }
  let entriesAllowed = true;
  if (ctx.state.haltedDay === nyDate || equity <= ctx.state.dayStartEquity * 0.99) {
    if (ctx.state.haltedDay !== nyDate) log(`daily drawdown halt ${nyDate} at equity ${equity.toFixed(2)} vs day start ${ctx.state.dayStartEquity.toFixed(2)}`);
    ctx.state.haltedDay = nyDate;
    entriesAllowed = false;
    await flattenAll('daily_drawdown_halt');
    return;
  }

  for (const [name, cfg] of Object.entries(SLEEVES)) {
    try {
      if (cfg.kind === 'deribit') await deribitCycle(ctx, name, cfg, positions, equity, entriesAllowed);
      else await spyCycle(ctx, positions, equity, entriesAllowed);
    } catch (err) {
      log(`${name} cycle error: ${err.message}`);
    }
  }
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(commit8 || '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const statePath = process.env.STATE_FILE || './bot-state.json';
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || '300'));
  const ctx = { apiKey, commit8, state: loadState(statePath) };
  log(`Calm Theta Options starting, commit8=${commit8}, poll=${pollSec}s, race ends ${new Date(RACE_END).toISOString()}`);
  while (true) {
    try {
      await cycle(ctx);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    saveState(statePath, ctx.state);
    if (process.env.ONCE === '1') break;
    if (Date.now() > RACE_END + 3600e3) { log('race window over, exiting'); break; }
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
