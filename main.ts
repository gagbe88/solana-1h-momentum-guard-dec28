// Trend Momentum With a Drawdown Guard -- entry for make.fun's Solana 1H bar paper sprint.
//
// Long-only, cross-sectional trend following over the 7-symbol universe in paper USDC. Each bar it
// builds a target portfolio and trades towards it:
//   - Score: multi-horizon momentum (fast, mid, slow lookbacks), each divided by the symbol's realised
//     hourly volatility, so a noisy mover does not outrank a steady one.
//   - Trend filter: a slow EMA must be rising and price must sit clearly above it. No uptrend, no
//     full-size entry; a small core position in the two strongest names keeps the book working and
//     gives the account the trade count the guardrails want.
//   - Selection: the strongest few symbols (score > 0 and in an uptrend), strongest first, one slot
//     per symbol, no more than caps.max_weight_bps of equity each.
//   - Sizing: weight scaled by targetVol / realised vol, so quiet symbols get more and wild ones less,
//     and scaled again by breadth (how many symbols are in an uptrend) and by the drawdown guard.
//   - Exits: score reversal, trend break, a trailing stop off the highest close since entry, a time
//     stop and a hard drawdown liquidation. A stopped-out symbol sits out a short cooldown.
// Everything is a pure function of the bars the harness sends: no clock, no environment, no Math.random.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Tuned on the kit's dev window with a local replay of the documented fill model.
const P = {
  "momFast": 6, "momMid": 24, "momSlow": 72, "wFast": 0.2, "wMid": 0.4, "wSlow": 0.4,
  "trendLen": 48, "trendBuf": 0.01, "exitBuf": 0.01, "volLen": 24, "volFloor": 0.004,
  "maxWeight": 0.24, "targetVol": 0.008, "slots": 4,
  "coreSlots": 2, "coreWeight": 0.03, "minHistory": 6, "expSlope": 6, "expFloor": 0.05, "minBreadth": 0,
  "trail": 0.15, "maxHold": 72, "revBars": 16, "minHold": 4, "stopCooldown": 4,
  "ddSoft": 0.06, "ddHard": 0.12, "cooldown": 6, "rebalEvery": 12
};

interface Sym {
  symbol: string;
  closes: number[];
  ema: number;
  negStreak: number;
  entrySeq: number;
  peakClose: number;
  blockUntil: number;
}

const syms = new Map<string, Sym>();
let peakEquity = 0;
let cooldownUntil = -1;

const alpha = (n: number) => 2 / (n + 1);
const num = (x: bigint) => Number(x);

function ret(closes: number[], n: number): number | null {
  const k = closes.length;
  if (k <= n) return null;
  const then = closes[k - 1 - n];
  if (then <= 0) return null;
  return closes[k - 1] / then - 1;
}

function stdev(closes: number[], n: number): number {
  const k = closes.length;
  const from = Math.max(1, k - n);
  let sum = 0;
  let sum2 = 0;
  let count = 0;
  for (let i = from; i < k; i++) {
    const r = closes[i] / closes[i - 1] - 1;
    sum += r;
    sum2 += r * r;
    count++;
  }
  if (count < 2) return P.volFloor;
  const mean = sum / count;
  const variance = Math.max(0, sum2 / count - mean * mean);
  return Math.max(P.volFloor, Math.sqrt(variance));
}

/**
 * Risk-adjusted multi-horizon momentum. Horizons that the window's history cannot cover yet are
 * dropped and the weights renormalised, so a short window trades on what it has instead of idling.
 */
function score(s: Sym): number | null {
  const horizons: [number, number][] = [[P.momFast, P.wFast], [P.momMid, P.wMid], [P.momSlow, P.wSlow]];
  let sum = 0;
  let weights = 0;
  for (const [n, w] of horizons) {
    const r = ret(s.closes, n);
    if (r === null) continue;
    sum += w * r;
    weights += w;
  }
  if (weights <= 0) return null;
  return sum / weights / stdev(s.closes, P.volLen);
}

function trendUp(s: Sym): boolean {
  const k = s.closes.length;
  if (k < 4 || s.ema < 0) return false;
  return s.closes[k - 1] > s.ema * (1 + P.trendBuf);
}

function trendBroken(s: Sym): boolean {
  const k = s.closes.length;
  if (k < 4 || s.ema < 0) return true;
  return s.closes[k - 1] < s.ema * (1 - P.exitBuf);
}

// The live target portfolio, recomputed on rebalance bars and on any stop.
let target = new Map<string, number>();

await runBars({
  onBatch(state: BarsState) {
    const seq = state.seq;
    if (syms.size === 0) {
      for (const u of state.hello.symbols) {
        syms.set(u.symbol, { symbol: u.symbol, closes: [], ema: -1, negStreak: 0, entrySeq: -1, peakClose: 0, blockUntil: -1 });
      }
      peakEquity = num(state.equity);
    }

    for (const [name, s] of syms) {
      const bar = state.latest.get(name);
      if (bar === undefined) continue;
      const close = Number(bar.c);
      s.closes.push(close);
      const a = alpha(P.trendLen);
      s.ema = s.ema < 0 ? close : s.ema + a * (close - s.ema);
    }
    if (state.warmingUp) return [];

    const equity = num(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (drawdown >= P.ddHard) cooldownUntil = Math.max(cooldownUntil, seq + P.cooldown);

    const held = new Map<string, { qty: bigint; value: number }>();
    for (const [name, p] of state.positions) held.set(name, { qty: p.qty, value: num(state.value(name, p.qty)) });

    let breadth = 0;
    for (const s of syms.values()) if (trendUp(s)) breadth++;

    // ---- stops, checked every bar: they clear the name from the target and bench it for a while
    let stopped = false;
    for (const name of held.keys()) {
      const s = syms.get(name)!;
      if (s.closes.length === 0) continue;
      const close = s.closes[s.closes.length - 1];
      s.peakClose = Math.max(s.peakClose, close);
      const sc = score(s);
      s.negStreak = sc !== null && sc < 0 ? s.negStreak + 1 : 0;
      const age = s.entrySeq >= 0 ? seq - s.entrySeq : 0;
      const hit =
        drawdown >= P.ddHard ||
        close <= s.peakClose * (1 - P.trail) ||
        s.negStreak >= P.revBars ||
        (age >= P.minHold && trendBroken(s) && sc !== null && sc <= 0) ||
        age >= P.maxHold;
      if (hit) {
        s.blockUntil = seq + P.stopCooldown;
        s.peakClose = 0;
        target.delete(name);
        stopped = true;
      }
    }

    // ---- the target portfolio: rebuilt on rebalance bars, on a stop, or when the book is empty
    const settling = seq % P.rebalEvery === 0;
    if (settling || stopped || target.size === 0) {
      const ranked: { s: Sym; sc: number }[] = [];
      for (const s of syms.values()) {
        if (s.closes.length < P.minHistory) continue;
        const sc = score(s);
        if (sc === null || sc <= 0) continue;
        ranked.push({ s, sc });
      }
      ranked.sort((a, b) => b.sc - a.sc);

      const capFrac = state.hello.caps.max_weight_bps / 10000;
      const slotWeight = Math.min(P.maxWeight, capFrac);
      const ddScale = drawdown >= P.ddHard ? 0 : drawdown >= P.ddSoft ? 0.5 : 1;
      const breadthScale = Math.min(1, Math.max(P.expFloor, (breadth - P.minBreadth) / P.expSlope + P.expFloor));
      target = new Map<string, number>();
      if (ddScale > 0 && seq >= cooldownUntil) {
        let slot = 0;
        for (let rank = 0; rank < ranked.length && slot < P.slots; rank++) {
          const s = ranked[rank].s;
          if (s.blockUntil > seq || !trendUp(s)) continue;
          // Rank stickiness: a name already held keeps its slot a little past the cut, so the book
          // does not rotate on every small reshuffle of the score.
          if (rank >= P.slots && !held.has(s.symbol)) continue;
          const volScale = Math.min(1, P.targetVol / Math.max(P.volFloor, stdev(s.closes, P.volLen)));
          const want = slotWeight * equity * volScale * breadthScale * ddScale;
          const have = held.get(s.symbol)?.value ?? 0;
          target.set(s.symbol, ddScale < 1 && have > 0 ? have : want);
          slot++;
        }
        // The always-on core: the strongest names, whatever the trend filter says, at a small weight.
        let core = 0;
        for (let rank = 0; rank < ranked.length && core < P.coreSlots; rank++) {
          const s = ranked[rank].s;
          if (s.blockUntil > seq) continue;
          const want = P.coreWeight * equity * ddScale;
          if (want > (target.get(s.symbol) ?? 0)) target.set(s.symbol, want);
          core++;
        }
      }
    }

    // ---- trade towards the target. A position keeps the size it was given: the volatility scale is
    // read again only when a name re-enters, so the book does not churn as volatility drifts.
    const minNotional = num(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let cash = num(state.cash);
    for (const [name, h] of held) {
      if ((target.get(name) ?? 0) <= 0) {
        orders.push({ side: 'sell', symbol: name, qty: h.qty, max_slippage_bps: 150 });
      }
    }
    // A sell's proceeds land at the next open and never fund a buy of the same reply.
    if (orders.length > 0) return orders;

    for (const [name, want] of target) {
      if (held.has(name) || want < minNotional || cash < want) continue;
      orders.push({ side: 'buy', symbol: name, notional_quote_units: BigInt(Math.floor(want)), max_slippage_bps: 150 });
      cash -= want;
      const s = syms.get(name)!;
      s.entrySeq = seq;
      s.peakClose = s.closes[s.closes.length - 1];
    }
    return orders;
  },
});
