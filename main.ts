// Hourly Solana rotation bot (long only, deterministic, no lookahead).
//
// Idea: over a 3-day hourly window, equal-weight buy-and-hold is beaten either by
// concentrating in the names already trending up, or by sitting in cash while the
// universe falls. Each bar, every symbol is scored from its own past closes only:
//   score = 24h log-momentum, shrunk by hourly volatility (risk-adjusted trend),
// gated by EMA(8) > EMA(21). The bot holds the top 4 gated names at the 25%
// weight cap each (fully invested when 4 qualify), exits a name when its trend
// gate breaks or it falls 8% from cost, and only rotates a held name out for a
// challenger whose score beats it by a clear margin (hysteresis vs 15bps costs).
// Fewer than 4 qualifying names means the rest stays in cash: drawdown control
// is the edge in a falling tape, concentration is the edge in a rising one.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 100;
const HOLD_N = 4;
const MOM_BARS = 24;
const HIST = 72;

interface Series {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  seen: number;
}

const series = new Map<string, Series>();

function emaStep(prev: number | null, span: number, seen: number, close: number, hist: number[]): number | null {
  if (prev !== null) return prev + (2 / (span + 1)) * (close - prev);
  if (seen < span) return null;
  let sum = 0;
  for (let i = hist.length - span; i < hist.length; i++) sum += hist[i];
  return sum / span;
}

function push(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: null, emaSlow: null, seen: 0 };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  if (!(c > 0)) return;
  s.closes.push(c);
  if (s.closes.length > HIST) s.closes.shift();
  s.seen++;
  s.emaFast = emaStep(s.emaFast, 8, s.seen, c, s.closes);
  s.emaSlow = emaStep(s.emaSlow, 21, s.seen, c, s.closes);
}

/** Risk-adjusted 24h momentum; null when history or the trend gate is missing. */
function score(s: Series): number | null {
  const n = s.closes.length;
  if (n < MOM_BARS + 1 || s.emaFast === null || s.emaSlow === null) return null;
  if (s.emaFast <= s.emaSlow) return null;
  const mom = Math.log(s.closes[n - 1] / s.closes[n - 1 - MOM_BARS]);
  let sq = 0;
  let cnt = 0;
  for (let i = n - MOM_BARS; i < n; i++) {
    const r = Math.log(s.closes[i] / s.closes[i - 1]);
    sq += r * r;
    cnt++;
  }
  const vol = Math.sqrt(sq / cnt);
  if (!(vol > 0)) return null;
  return mom / (vol * Math.sqrt(MOM_BARS));
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) push(bar);
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;

    const scored: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined) continue;
      const sc = score(s);
      if (sc !== null && sc > 0) scored.push({ symbol, score: sc });
    }
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const scoreOf = new Map(scored.map((x) => [x.symbol, x.score]));

    // Exits: trend gate broken / score gone, -8% stop, or rotated out by a
    // challenger beating the weakest held name by >25% relative score.
    const sells: SellInput[] = [];
    const held = [...state.positions.keys()];
    const want = new Set(scored.slice(0, HOLD_N).map((x) => x.symbol));
    for (const symbol of held) {
      const pos = state.positions.get(symbol)!;
      const value = state.value(symbol, pos.qty);
      const stopped = value * 100n <= pos.cost * 92n;
      const gated = !scoreOf.has(symbol);
      let rotated = false;
      if (!gated && !want.has(symbol)) {
        const challenger = scored.find((x) => !state.positions.has(x.symbol));
        if (challenger !== undefined && challenger.score > scoreOf.get(symbol)! * 1.6) rotated = true;
      }
      if (stopped || gated || rotated) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const selling = new Set(sells.map((x) => x.symbol));
    let room = Math.min(HOLD_N, caps.max_open_positions) - (held.length - selling.size);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let cash = state.cash;
    for (const { symbol, score: entryScore } of scored) {
      if (entryScore <= 0.25) continue;
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      if (state.positions.has(symbol) && !selling.has(symbol)) continue;
      if (selling.has(symbol)) continue;
      let slice = byWeight;
      if (cash < slice) slice = cash;
      if (slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
