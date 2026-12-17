// Washout-and-trend hourly Solana bot (long only, deterministic).
//
// Two books share one account:
//  - Dip book (the default regime): when a symbol is washed out - RSI(14)
//    under 32, close at least 2% under its EMA(24), and its blended 12h/24h
//    trend score no worse than -12% (not in freefall) - buy a 12.5%-of-equity
//    tranche. Leave at +3% over the decision close, at RSI over 65, or at
//    -8% (the stop). Most hours this book is the only one trading, and in a
//    falling tape the account mostly sits in cash, which is how it beats
//    buy-and-hold when buy-and-hold is losing.
//  - Trend book: when breadth confirms an uptrend (at least 4 of 7 symbols
//    with a positive blended trend score and SOL itself positive), rotate
//    every 12 bars into the top 4 symbols at the 25% weight cap each - full
//    exposure, pyramided into the leaders instead of spread over laggards.
//    That is the regime where cash loses to buy-and-hold, so the bot stops
//    holding it.
// No position is opened on the first 14 bars: there is no history to judge
// a washout or a trend with, and buying blind is buy-and-hold with extra
// fees. If the window runs long with too few trades to clear the minimum-
// trades guardrail, the dip threshold loosens late (RSI 40 after bar 44)
// rather than forcing trades early.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_RSI = 32;
const DIP_RSI_LATE = 40;
const DIP_SIZE = 0.125; // fraction of equity per dip tranche
const DIP_EMA_GAP = 0.98; // close at most 98% of EMA(24)
const DIP_MIN_SCORE = -0.12;
const ROI = 0.03;
const STOP = -0.08;
const RSI_EXIT = 65;
const TREND_TOPK = 4;
const TREND_WEIGHT = 0.25; // the caps.max_weight_bps ceiling
const REBALANCE_EVERY = 12;
const MIN_HISTORY = 14;
const MAX_SLIPPAGE_BPS = 500;
const USDC = 1_000_000; // quote units per USDC (hello.capital.quote_scale)

const closes = new Map<string, number[]>();
const entryClose = new Map<string, number>(); // decision close per held symbol
let tradesSent = 0;

function ema(h: number[], n: number): number {
  const k = 2 / (n + 1);
  let e = h[0]!;
  for (let i = 1; i < h.length; i++) e += k * (h[i]! - e);
  return e;
}

function rsi(h: number[], n = 14): number {
  if (h.length <= n) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = h[i]! - h[i - 1]!;
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < h.length; i++) {
    const d = h[i]! - h[i - 1]!;
    gain = (gain * (n - 1) + (d > 0 ? d : 0)) / n;
    loss = (loss * (n - 1) + (d < 0 ? -d : 0)) / n;
  }
  return loss === 0 ? 100 : (100 * gain) / (gain + loss);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(bar.c));
      closes.set(bar.symbol, h);
    }
    const t = state.seq - state.warmupBars;
    if (state.warmingUp || t < MIN_HISTORY) return [];
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const equity = Number(state.equity);
    const cash = Number(state.cash);
    const orders: OrderInput[] = [];

    const score = new Map<string, number>();
    for (const s of symbols) {
      const h = closes.get(s) ?? [];
      if (h.length < 2) { score.set(s, 0); continue; }
      const last = h[h.length - 1]!;
      const r12 = h.length > 12 ? last / h[h.length - 13]! - 1 : 0;
      const r24 = h.length > 24 ? last / h[h.length - 25]! - 1 : r12;
      score.set(s, 0.5 * r12 + 0.5 * r24);
    }
    const ranked = [...symbols].sort((a, b) => score.get(b)! - score.get(a)!);
    const held = new Set([...state.positions.keys()].filter((s) => state.positions.get(s)!.qty > 0n));

    // Dip-book exits first; their proceeds fund later bars, not this reply.
    for (const s of [...held]) {
      const entry = entryClose.get(s);
      const h = closes.get(s) ?? [];
      if (entry === undefined || h.length === 0) continue;
      const pnl = h[h.length - 1]! / entry - 1;
      if (pnl >= ROI || pnl <= STOP || rsi(h) > RSI_EXIT) {
        orders.push({ side: 'sell', symbol: s, qty: state.positions.get(s)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryClose.delete(s);
        held.delete(s);
        tradesSent++;
      }
    }

    let budget = cash;
    const breadth = symbols.filter((s) => score.get(s)! > 0).length;
    const trendRegime = breadth >= 4 && (score.get('SOL') ?? 0) > 0;
    if (trendRegime) {
      if (t % REBALANCE_EVERY === 0) {
        const target = new Set(ranked.slice(0, TREND_TOPK));
        for (const s of [...held]) {
          if (!target.has(s)) {
            orders.push({ side: 'sell', symbol: s, qty: state.positions.get(s)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            entryClose.delete(s);
            held.delete(s);
            tradesSent++;
          }
        }
        for (const s of ranked.slice(0, TREND_TOPK)) {
          const qty = state.positions.get(s)?.qty ?? 0n;
          const value = Number(state.value(s, qty));
          const want = TREND_WEIGHT * equity;
          const room = Number(state.weightRoom(s));
          const amt = Math.min(want - value, budget, room);
          if (want - value > 150 * USDC && amt > 150 * USDC) {
            orders.push({ side: 'buy', symbol: s, notional_quote_units: BigInt(Math.floor(amt)), max_slippage_bps: MAX_SLIPPAGE_BPS });
            budget -= amt;
            tradesSent++;
            if (!entryClose.has(s)) entryClose.set(s, closes.get(s)![closes.get(s)!.length - 1]!);
          }
        }
      }
    } else {
      const rsiGate = t >= 44 && tradesSent < 6 ? DIP_RSI_LATE : DIP_RSI;
      for (const s of ranked) {
        if (held.has(s)) continue;
        const h = closes.get(s) ?? [];
        if (h.length < MIN_HISTORY) continue;
        const last = h[h.length - 1]!;
        if (rsi(h) < rsiGate && last < ema(h, 24) * DIP_EMA_GAP && score.get(s)! > DIP_MIN_SCORE && budget > 200 * USDC) {
          const amt = Math.min(DIP_SIZE * equity, budget, Number(state.weightRoom(s)));
          if (amt <= 200 * USDC) continue;
          orders.push({ side: 'buy', symbol: s, notional_quote_units: BigInt(Math.floor(amt)), max_slippage_bps: MAX_SLIPPAGE_BPS });
          budget -= amt;
          tradesSent++;
          entryClose.set(s, last);
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
