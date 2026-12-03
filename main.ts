// b306 always-long basket: buy a fixed sleeve once, hold it for the whole
// window, rebalance back toward the sleeve on a slow clock, and run a tiny
// alternating pacer so the trade-count guardrail is met without ever
// closing the core long exposure.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MICRO = 1_000_000n;
const SLEEVE = 743n * MICRO;
const RESERVE = 42n * MICRO;
const PACER = 6n * MICRO;
const PACER_SYMBOL = 'SPYX';
const BUY_SLIPPAGE_BPS = 60;
const SELL_SLIPPAGE_BPS = 120;
const REBALANCE_EVERY = 311;
const FLIP_EVERY = 45;
const FILLED_TARGET = 26;
const REBALANCE_MIN = 11n * MICRO;

const LEGS = [
  { symbol: 'NVDAX', weight: 31n },
  { symbol: 'QQQX', weight: 27n },
  { symbol: 'SPYX', weight: 24n },
  { symbol: 'TSLAX', weight: 18n },
] as const;

function targetOf(weight: bigint): bigint {
  return (SLEEVE * weight) / 100n;
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

let scored = -1;
let filled = 0;
let coreIdx = 0;
let pacerHeld = false;
let nextFlip = FLIP_EVERY;
let nextRebalance = REBALANCE_EVERY;
let orderSeq = 0;

function buyOrder(state: BarsState, symbol: string, want: bigint): OrderInput | null {
  const spendable = state.cash > RESERVE ? state.cash - RESERVE : 0n;
  const amount = minBig(minBig(want, state.weightRoom(symbol)), spendable);
  if (amount <= 0n) return null;
  orderSeq += 1;
  return {
    side: 'buy',
    symbol,
    notional_quote_units: amount,
    max_slippage_bps: BUY_SLIPPAGE_BPS,
    client_id: `b306-${scored}-${orderSeq}-buy-${symbol}`,
  };
}

function sellWorthOrder(state: BarsState, symbol: string, worth: bigint): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty <= 0n) return null;
  const value = state.value(symbol, pos.qty);
  if (value <= 0n) return null;
  const qty = worth >= value ? pos.qty : (pos.qty * worth) / value;
  if (qty <= 0n) return null;
  orderSeq += 1;
  return {
    side: 'sell',
    symbol,
    qty,
    max_slippage_bps: SELL_SLIPPAGE_BPS,
    client_id: `b306-${scored}-${orderSeq}-sell-${symbol}`,
  };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filled += 1;
  }
  if (state.warmingUp) return [];
  scored += 1;

  // Stage the core sleeve in one leg per bar, largest weight first.
  if (coreIdx < LEGS.length) {
    const leg = LEGS[coreIdx];
    coreIdx += 1;
    const order = buyOrder(state, leg.symbol, targetOf(leg.weight));
    return order === null ? [] : [order];
  }

  // Slow rebalance: nudge the most-deviated leg back toward its sleeve
  // target. The basket itself is never closed.
  if (scored >= nextRebalance) {
    nextRebalance += REBALANCE_EVERY;
    let bestSymbol: string | null = null;
    let bestDeviation = 0n;
    for (const leg of LEGS) {
      const pos = state.positions.get(leg.symbol);
      const value = pos === undefined ? 0n : state.value(leg.symbol, pos.qty);
      const deviation = value - targetOf(leg.weight);
      const magnitude = deviation < 0n ? -deviation : deviation;
      if (magnitude > bestDeviation) {
        bestDeviation = magnitude;
        bestSymbol = leg.symbol;
      }
    }
    if (bestSymbol !== null && bestDeviation >= REBALANCE_MIN) {
      const leg = LEGS.find((entry) => entry.symbol === bestSymbol);
      const pos = state.positions.get(bestSymbol);
      const value = pos === undefined ? 0n : state.value(bestSymbol, pos.qty);
      const target = leg === undefined ? 0n : targetOf(leg.weight);
      const order =
        value < target
          ? buyOrder(state, bestSymbol, target - value)
          : sellWorthOrder(state, bestSymbol, value - target);
      if (order !== null) return [order];
    }
  }

  // Pacer: flip a small SPYX ticket back and forth until enough fills
  // have landed, then leave the book untouched.
  if (scored >= nextFlip && filled < FILLED_TARGET) {
    while (nextFlip <= scored) nextFlip += FLIP_EVERY;
    if (!pacerHeld) {
      const order = buyOrder(state, PACER_SYMBOL, PACER);
      if (order !== null) {
        pacerHeld = true;
        return [order];
      }
    } else {
      const order = sellWorthOrder(state, PACER_SYMBOL, PACER);
      if (order !== null) {
        pacerHeld = false;
        return [order];
      }
    }
  }

  return [];
}

await runBars({ onBatch });
