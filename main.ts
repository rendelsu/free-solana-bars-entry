// Free Solana Hourly Bars: broad constant-mix core with a mild contrarian tilt.
// Evidence from the dev window (see README): momentum tilts and trend-following
// exposure both lost to buy-and-hold there, while periodic rebalancing toward
// near-equal weights (selling relative strength, adding to relative weakness),
// a small inverse-volatility tilt, and slightly sub-full exposure beat it in
// most rolling 72h windows and at 2-3x modelled costs. Parameters are kept
// deliberately mild to avoid fitting the single dev regime.
import { runBars } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8;      // bars between rebalances
const BAND = 0.012;             // ignore target gaps below 1.2% of equity
const TILT = -0.20;             // contrarian: fade multi-horizon relative moves
const VOL_POW = 0.25;           // mild inverse-volatility weighting
const E_MID = 0.88;             // centre exposure (rest stays in cash)
const E_MIN = 0.70;
const E_MAX = 0.94;
const E_SLOPE = -0.15;          // trim after basket strength, add after weakness
const MAX_WEIGHT = 0.235;       // stay under the 25% cap with headroom
const SLIPPAGE_BPS = 1500;      // generous bound so hourly moves do not reject

const history = new Map();
let peakEquity = 0;

function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }
function mean(xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }
function pstdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}

// Multi-horizon log-return score, shorter horizons weighted by sqrt(h).
function momentumScore(closes) {
  const n = closes.length;
  let sum = 0;
  let wsum = 0;
  for (const [h, w] of [[3, 1], [6, 2], [12, 2], [24, 2], [48, 1]]) {
    if (n > h && closes[n - 1 - h] > 0) {
      sum += w * Math.log(closes[n - 1] / closes[n - 1 - h]) / Math.sqrt(h);
      wsum += w;
    }
  }
  return wsum > 0 ? sum / wsum : 0;
}

function hourlyVol(closes) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  return rets.length > 2 ? pstdev(rets) : 0.01;
}

function targetWeights(symbols) {
  const scores = symbols.map((s) => momentumScore(history.get(s) || []));
  const mu = mean(scores);
  const sd = pstdev(scores) || 1e-9;
  const n = Math.max(...symbols.map((s) => (history.get(s) || []).length));
  const raw = symbols.map((s, i) => {
    const z = n > 6 ? clamp((scores[i] - mu) / sd, -2, 2) : 0;
    const vol = Math.max(hourlyVol(history.get(s) || []), 0.002);
    return Math.max(0.35, (1 + TILT * Math.tanh(z)) * Math.pow(0.01 / vol, VOL_POW));
  });
  // Basket trend for exposure: contrarian around E_MID.
  let bSum = 0;
  let bW = 0;
  for (const [h, w] of [[6, 1], [12, 1], [24, 2]]) {
    const parts = [];
    for (const s of symbols) {
      const cs = history.get(s) || [];
      if (cs.length > h && cs[cs.length - 1 - h] > 0) {
        parts.push(Math.log(cs[cs.length - 1] / cs[cs.length - 1 - h]));
      }
    }
    if (parts.length > 0) { bSum += w * mean(parts); bW += w; }
  }
  const basket = bW > 0 ? bSum / bW : 0;
  let exposure = n <= 6 ? E_MAX
    : clamp(E_MID + E_SLOPE * Math.tanh(basket / 0.04), E_MIN, E_MAX);
  // Drawdown brake: protect the 25% guardrail before chasing recovery.
  if (peakEquity > 0 && lastEquity < 0.85 * peakEquity) exposure *= 0.6;
  const total = raw.reduce((a, b) => a + b, 0);
  let weights = raw.map((r) => Math.min(MAX_WEIGHT, exposure * r / total));
  for (let k = 0; k < 3; k++) {
    const t = weights.reduce((a, b) => a + b, 0);
    if (t <= 0) break;
    weights = weights.map((w) => Math.min(MAX_WEIGHT, w * exposure / t));
  }
  return weights;
}

let lastEquity = 0;

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const price = Number(bar.c) / Math.pow(10, info.price_scale);
      if (!(price > 0)) continue;
      if (!history.has(bar.symbol)) history.set(bar.symbol, []);
      history.get(bar.symbol).push(price);
    }
    const equity = Number(state.equity) / 1e6;
    lastEquity = equity;
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp) return [];
    const tradeIndex = state.seq - state.warmupBars;
    if (tradeIndex % REBALANCE_EVERY !== 0) return [];

    const symbols = [...state.symbols.keys()].filter((s) => state.close(s) !== null);
    if (symbols.length === 0 || equity <= 0) return [];
    const weights = targetWeights(symbols);
    const minNotional = Number(state.hello.fees.min_notional_quote_units) / 1e6;

    const sells = [];
    const buys = [];
    symbols.forEach((symbol, i) => {
      const pos = state.positions.get(symbol);
      const heldQty = pos ? pos.qty : 0n;
      const current = Number(state.value(symbol, heldQty)) / 1e6;
      const gap = weights[i] * equity - current;
      if (tradeIndex !== 0 && Math.abs(gap) <= Math.max(25, BAND * equity)) return;
      if (gap < 0 && heldQty > 0n && current > 0) {
        const fraction = Math.min(1, -gap / current);
        let qty = BigInt(Math.floor(Number(heldQty) * fraction));
        if (qty > heldQty) qty = heldQty;
        if (qty > 0n && -gap > minNotional) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      } else if (gap > minNotional) {
        buys.push({ symbol, want: gap });
      }
    });

    // Sell proceeds do not fund buys in the same reply: size buys from cash
    // on hand, keeping a small buffer for fees, and respect the weight cap.
    let cashLeft = Number(state.cash) / 1e6 * 0.998;
    const orders = [...sells];
    for (const b of buys) {
      const room = Number(state.weightRoom(b.symbol)) / 1e6;
      const spend = Math.min(b.want, cashLeft, room);
      if (spend <= Math.max(minNotional, 1)) continue;
      cashLeft -= spend;
      orders.push({
        side: 'buy',
        symbol: b.symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
