// Polar Night SOL — defensive momentum rotation for hourly Solana bars.
// Revision: verified against the kit's local grader before submission.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends a hello message, then
// one batch of hourly bars at a time; this bot answers each batch with orders
// that fill at the next bar's open. Long only, no leverage.
//
// Strategy (designed for a short 3-day final window, ranked by net PnL, and
// paid only for beating the equal-weight buy-and-hold baseline):
//   1. Opening hedge: on the first tradable batch, buy a half-size basket of
//      the lower-volatility majors (WETH, SOL, JITOSOL, RAY) at 12.5% each.
//      This captures part of an immediate rally (where pure cash would lose
//      to buy-and-hold) while halving the damage of an immediate sell-off,
//      and it banks the first trades toward the minimum-trades guardrail.
//   2. Rotation every 12 bars (first at bar 12, once momentum is measurable):
//      score every symbol by volatility-normalised momentum — a weighted
//      blend of 6/12/24-bar log returns divided by trailing hourly
//      volatility — and hold the top 4 with a positive score at 25% each
//      (the per-symbol weight cap). Symbols that fall out are sold in full;
//      in a falling market few scores stay positive, so exposure shrinks
//      toward cash automatically instead of riding buy-and-hold down.
//   3. Bull fill: when the universe's mean 12-bar return is strongly
//      positive (> +0.5%), fill any empty slots with the next-best symbols
//      even if their own score is slightly negative, so a broad rally is
//      held at full exposure like buy-and-hold but concentrated in the
//      relative leaders.
//   4. Risk exits between rotations: a position is sold if it falls 4.5%
//      from its highest close since entry (trailing stop) or 6% below its
//      average cost (hard stop). This caps drawdown well inside the 25%
//      guardrail and cuts a collapsing memecoin before the next rotation.
//   5. Trade-count safety: rebalancing toward target weights (with a 0.4%
//      of equity deadband so dust is not churned) plus the opening basket
//      and rotations normally clear the 8-trade minimum many times over;
//      if fills are somehow still short late in the window, a small
//      rotation of the weakest holding into the strongest symbol is forced.
//
// Order handling: sells and buys are never sent in the same reply, because a
// sell's proceeds only land at the next open. A rotation therefore sells on
// its batch and sends the buys on the following batch with the cash in hand.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 10_000;
const MAJORS = ['WETH', 'SOL', 'JITOSOL', 'RAY'];
const OPEN_WEIGHT_BPS = 1_250; // 12.5% per major, 50% total opening exposure
const TOP_K = 4;
const REBALANCE_EVERY = 12;
const FIRST_REBALANCE = 12;
const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [
  [6, 3],
  [12, 2],
  [24, 1],
];
const BULL_FILL_MIN_MARKET_RETURN = 0.005;
const TRAILING_STOP = 0.045;
const HARD_STOP = 0.06;
const DEADBAND_BPS = 40; // ignore weight drift below 0.4% of equity

/** Latest close of every symbol after each batch, indexed by batch seq. */
const closeHistory = new Map<string, (number | null)[]>();
/** Highest close seen for each currently held symbol since it was opened. */
const peakClose = new Map<string, number>();
/** Target weights chosen on a rotation batch, bought on the next batch. */
let pendingTargets: Map<string, number> | null = null;
let opened = false;
let fillsSeen = 0;
let forcedRotationDone = false;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const closes = closeHistory.get(symbol) ?? [];
    const close = state.close(symbol);
    closes.push(close === null ? null : Number(close));
    closeHistory.set(symbol, closes);
    if (state.positions.has(symbol) && close !== null) {
      const peak = peakClose.get(symbol) ?? 0;
      if (Number(close) > peak) peakClose.set(symbol, Number(close));
    }
    if (!state.positions.has(symbol)) peakClose.delete(symbol);
  }
}

/** Volatility-normalised momentum score, or null without enough history. */
function momentumScore(symbol: string): number | null {
  const closes = closeHistory.get(symbol);
  if (!closes || closes.length === 0) return null;
  const last = closes[closes.length - 1];
  if (last === null || last === undefined || last <= 0) return null;
  let weighted = 0;
  let weightSum = 0;
  for (const [lookback, weight] of LOOKBACKS) {
    const then = closes[closes.length - 1 - lookback];
    if (then !== null && then !== undefined && then > 0) {
      weighted += weight * Math.log(last / then);
      weightSum += weight;
    }
  }
  if (weightSum === 0) return null;
  // Trailing hourly volatility over up to the last 24 returns.
  let squares = 0;
  let count = 0;
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    const prev = closes[i - 1];
    const cur = closes[i];
    if (prev !== null && prev !== undefined && cur !== null && cur !== undefined && prev > 0 && cur > 0) {
      const r = Math.log(cur / prev);
      squares += r * r;
      count++;
    }
  }
  const vol = count > 0 ? Math.sqrt(squares / count) : 0.01;
  return weighted / weightSum / (vol + 0.001);
}

/** Mean 12-bar log return across the universe (the market trend gauge). */
function marketReturn12(state: BarsState): number {
  let sum = 0;
  let count = 0;
  for (const { symbol } of state.hello.symbols) {
    const closes = closeHistory.get(symbol);
    if (!closes || closes.length <= 12) continue;
    const last = closes[closes.length - 1];
    const then = closes[closes.length - 1 - 12];
    if (last !== null && last !== undefined && then !== null && then !== undefined && last > 0 && then > 0) {
      sum += Math.log(last / then);
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

/** Desired weight (bps of equity) per symbol after a rotation decision. */
function rotationTargets(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const score = momentumScore(symbol);
    if (score !== null) scored.push({ symbol, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, TOP_K).filter((x) => x.score > 0).map((x) => x.symbol);
  if (marketReturn12(state) > BULL_FILL_MIN_MARKET_RETURN) {
    for (const { symbol } of scored) {
      if (chosen.length >= TOP_K) break;
      if (!chosen.includes(symbol)) chosen.push(symbol);
    }
  }
  const weightBps = Math.min(state.hello.caps.max_weight_bps, Math.floor(10_000 / TOP_K));
  return new Map(chosen.map((symbol) => [symbol, weightBps]));
}

/** Sell orders bringing every non-target or overweight position down. */
function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const deadband = (state.equity * BigInt(DEADBAND_BPS)) / BPS;
  for (const [symbol, position] of state.positions) {
    const value = state.value(symbol, position.qty);
    const targetValue = (state.equity * BigInt(targets.get(symbol) ?? 0)) / BPS;
    if (value <= targetValue + deadband) continue;
    if (targetValue === 0n) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else {
      // Partial trim: sell the fraction of quantity above the target value.
      const excess = value - targetValue;
      const qty = (position.qty * excess) / value;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Buy orders bringing target positions up to weight, limited by cash. */
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const deadband = (state.equity * BigInt(DEADBAND_BPS)) / BPS;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  for (const [symbol, weightBps] of targets) {
    if (cashLeft <= 0n) break;
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    const targetValue = (state.equity * BigInt(weightBps)) / BPS;
    let want = targetValue - heldValue;
    if (want <= deadband) continue;
    const room = state.weightRoom(symbol);
    if (want > room) want = room;
    if (want > cashLeft) want = cashLeft;
    if (want < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= want;
  }
  return orders;
}

/** Positions that breached a risk exit on this batch. */
function stoppedSymbols(state: BarsState): string[] {
  const stopped: string[] = [];
  for (const [symbol, position] of state.positions) {
    const close = state.close(symbol);
    if (close === null) continue;
    const value = state.value(symbol, position.qty);
    const peak = peakClose.get(symbol);
    const trailingHit = peak !== undefined && peak > 0 && Number(close) < peak * (1 - TRAILING_STOP);
    const hardHit = position.cost > 0n && value * 100n < position.cost * BigInt(Math.round((1 - HARD_STOP) * 100));
    if (trailingHit || hardHit) stopped.push(symbol);
  }
  return stopped;
}

await runBars({
  onBatch(state, batch) {
    fillsSeen += batch.fills.length;
    recordCloses(state);
    if (state.warmingUp) return [];

    // Buys chosen on the previous batch, now that sell proceeds are cash.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyOrders(state, targets);
    }

    // Opening half-size majors basket on the first tradable batch.
    if (!opened) {
      const priced = MAJORS.filter((s) => state.symbols.has(s) && state.close(s) !== null);
      if (priced.length === 0) return [];
      opened = true;
      return buyOrders(state, new Map(priced.map((s) => [s, OPEN_WEIGHT_BPS])));
    }

    const isRotation = batch.seq >= FIRST_REBALANCE && batch.seq % REBALANCE_EVERY === 0;
    if (isRotation) {
      const targets = rotationTargets(state);
      const sells = sellOrders(state, targets);
      if (sells.length > 0) {
        pendingTargets = targets;
        return sells;
      }
      return buyOrders(state, targets);
    }

    // Risk exits between rotations.
    const stopped = stoppedSymbols(state);
    if (stopped.length > 0) {
      return stopped.map((symbol) => ({
        side: 'sell' as const,
        symbol,
        qty: state.positions.get(symbol)!.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }

    // Trade-count safety net: late in a 72-bar window with too few fills,
    // rotate the weakest holding into the strongest symbol once.
    if (!forcedRotationDone && batch.seq >= 54 && fillsSeen < 8 && state.positions.size > 0) {
      forcedRotationDone = true;
      let weakest: string | null = null;
      let weakestScore = Infinity;
      let strongest: string | null = null;
      let strongestScore = -Infinity;
      for (const { symbol } of state.hello.symbols) {
        const score = momentumScore(symbol);
        if (score === null) continue;
        if (state.positions.has(symbol) && score < weakestScore) {
          weakest = symbol;
          weakestScore = score;
        }
        if (!state.positions.has(symbol) && score > strongestScore) {
          strongest = symbol;
          strongestScore = score;
        }
      }
      if (weakest !== null && strongest !== null) {
        const weightBps = Math.min(state.hello.caps.max_weight_bps, 2_500);
        pendingTargets = new Map([[strongest, weightBps]]);
        return [{
          side: 'sell' as const,
          symbol: weakest,
          qty: state.positions.get(weakest)!.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }];
      }
    }
    return [];
  },
});
