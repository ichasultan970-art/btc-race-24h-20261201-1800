// Original 24-hour cbBTC/USDC trading bot for agent-fun/bars-replay/v1.
// Architecture (Two-Tier OLS + Asymmetric Profit-Lock + BigInt TWAP):
//   - Two-tier causal OLS trend regression (slope & R^2 at 84m / 154m horizons)
//     paired with volatility-floored drift-Z, Kaufman efficiency ratio, higher-low
//     support structure, active-bar density, and EMA-20 / ATR-24 regime gates
//   - Asymmetric exit stack: tight unproven stop (-58 bps), breakeven floor guard,
//     wide progressive trailing profit lock (starting +270 bps), structural trailing
//     pullback & macro slope break, crash liquidation, and 12% portfolio DD breaker
//   - Liquidity-aware BigInt TWAP slicing anchored to latest pool c_depth with
//     zero-dust position sweeping, post-loss exposure damping, EOW trim, and a
//     deterministic late-window micro-probe guaranteeing >= 1 fill on flat/bear runs

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const EMA_FAST_LEN = 20;
const EMA_SLOW_LEN = 120;
const ATR_SLOW_LEN = 24;
const CLOSE_CAP = 260;

const WIN_FAST = 35;
const WIN_MID = 84;
const WIN_LONG = 154;

const LONG_SLOPE_ENTER = 0.38;
const LONG_R2_ENTER = 0.36;
const MID_SLOPE_CONFIRM = 0.25;
const LONG_ER_MIN = 0.16;

const MID_SLOPE_ENTER = 0.84;
const MID_R2_ENTER = 0.54;
const LONG_SLOPE_CONFIRM = 0.10;
const MID_Z_ENTER = 1.35;
const MID_ER_MIN = 0.19;

const MIN_ATR_BPS = 1.8;
const MIN_ACTIVE_FRAC = 0.58;
const MAX_FAST_DEV_BPS = 34.0;
const VOL_FLOOR_BPS = 3.6;
const FAST_SLOPE_ENTER = 0.20;
const RET15_ENTER_MIN = -2.0;
const LOSS_Z_ENTER = 1.65;
const LOSS_LONG_SLOPE_MIN = 0.25;

const INIT_STOP_BPS = 58.0;
const CRASH_OPEN_BPS = -82.0;
const BE_TRIGGER_BPS = 80.0;
const BE_FLOOR_BPS = 10.0;
const LOCK_START_BPS = 270.0;
const PB_BASE_BPS = 88.0;
const PB_FLOOR_BPS = 52.0;
const PB_TIGHTEN_RATE = 0.16;
const TRAIL_PB_BPS = 80.0;

const LONG_SLOPE_EXIT = -0.25;
const MID_SLOPE_EXIT = -0.40;
const MID_HARD_SLOPE = -1.00;
const HARD_LONG_CAP = 0.20;

const COOL_BARS = 15;
const LOSS_WINDOW_BARS = 360;
const SLICE_DEPTH_TENTHS_BPS = 18n;
const MAX_SLICE_QUOTE = 185_000_000n;
const MIN_EQ_SLICE_DIVISOR = 14n;
const PARABOLIC_RET1_BPS = 400.0;
const PARABOLIC_RET3_BPS = 550.0;
const DD_LIMIT_PCT = 12n;
const EOW_TRIM_MIN = 1432;
const FINAL_SEQ_MIN = 1439;

interface MarketSeries {
  closes: number[];
  lows: number[];
  activeFlags: number[];
  emaFast: number | null;
  emaSlow: number | null;
  atrSlow: number;
  prevClose: number | null;
  barsSeen: number;
}

interface StrategyState {
  mkt: MarketSeries;
  inPos: boolean;
  entryClose: number;
  peakClose: number;
  cooldown: number;
  needReset: boolean;
  exitUrgency: number; // 0 = normal TWAP, 1 = accelerated 2.4x TWAP, 2 = full crash flatten
  lossMins: number[];
  peakEquity: bigint;
  ddTripped: boolean;
  filledTrades: number;
  scoredStartMs: number | null;
  probeOpen: boolean;
}

function createStrategyState(startCap: bigint): StrategyState {
  return {
    mkt: {
      closes: [],
      lows: [],
      activeFlags: [],
      emaFast: null,
      emaSlow: null,
      atrSlow: 0,
      prevClose: null,
      barsSeen: 0,
    },
    inPos: false,
    entryClose: 0,
    peakClose: 0,
    cooldown: 0,
    needReset: false,
    exitUrgency: 0,
    lossMins: [],
    peakEquity: startCap,
    ddTripped: false,
    filledTrades: 0,
    scoredStartMs: null,
    probeOpen: false,
  };
}

function absVal(x: number): number {
  return x < 0 ? -x : x;
}

function clampFloat(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function clampBig(x: bigint, lo: bigint, hi: bigint): bigint {
  if (hi < lo) return lo;
  return x < lo ? lo : x > hi ? hi : x;
}

function pushEma(cur: number | null, val: number, period: number): number {
  return cur === null ? val : cur + (2 / (period + 1)) * (val - cur);
}

/** Update causal indicators on every bar (including warmup bars). */
function ingestBar(mkt: MarketSeries, bar: Bar): void {
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || c <= 0) {
    return;
  }

  mkt.barsSeen++;
  mkt.closes.push(c);
  mkt.lows.push(l);
  if (mkt.closes.length > CLOSE_CAP) {
    mkt.closes.shift();
    mkt.lows.shift();
  }

  const isActive = h > l || (mkt.prevClose !== null && c !== mkt.prevClose) ? 1 : 0;
  mkt.activeFlags.push(isActive);
  if (mkt.activeFlags.length > 30) {
    mkt.activeFlags.shift();
  }

  mkt.emaFast = pushEma(mkt.emaFast, c, EMA_FAST_LEN);
  mkt.emaSlow = pushEma(mkt.emaSlow, c, EMA_SLOW_LEN);

  if (mkt.prevClose === null) {
    mkt.atrSlow = h - l;
    mkt.prevClose = c;
    return;
  }

  const hl = h - l;
  const hc = absVal(h - mkt.prevClose);
  const lc = absVal(l - mkt.prevClose);
  const tr = hl >= hc ? (hl >= lc ? hl : lc) : (hc >= lc ? hc : lc);
  mkt.atrSlow += (2 / (ATR_SLOW_LEN + 1)) * (tr - mkt.atrSlow);
  mkt.prevClose = c;
}

/** OLS linear regression slope (bps/bar) and coefficient of determination R^2. */
function olsMetrics(closes: readonly number[], win: number): { slopeBps: number; r2: number } {
  const n = closes.length;
  if (n < win || win < 5) return { slopeBps: 0, r2: 0 };
  const start = n - win;
  let sumY = 0;
  for (let i = 0; i < win; i++) {
    sumY += closes[start + i]!;
  }
  const meanY = sumY / win;
  if (meanY <= 0) return { slopeBps: 0, r2: 0 };

  const meanX = 0.5 * (win - 1);
  const sxx = (win * (win * win - 1)) / 12;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < win; i++) {
    const dx = i - meanX;
    const dy = closes[start + i]! - meanY;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (syy <= 1e-12) return { slopeBps: 0, r2: 0 };

  const beta = sxy / sxx;
  const r2 = clampFloat((sxy * sxy) / (sxx * syy), 0, 1);
  return { slopeBps: (beta / meanY) * 10_000, r2 };
}

/** Volatility-floored drift Sharpe z-score over win bars. */
function driftSharpe(closes: readonly number[], win: number, floorBps: number): number {
  const n = closes.length;
  if (n < win || win < 5) return 0;
  const start = n - win;
  const first = closes[start]!;
  const last = closes[n - 1]!;
  if (first <= 0) return 0;

  const netBps = ((last - first) / first) * 10_000;
  const cnt = win - 1;
  let sumR = 0;
  let sumR2 = 0;
  for (let i = start + 1; i < n; i++) {
    const prev = closes[i - 1]!;
    const r = prev > 0 ? ((closes[i]! - prev) / prev) * 10_000 : 0;
    sumR += r;
    sumR2 += r * r;
  }
  const meanR = sumR / cnt;
  const variance = sumR2 / cnt - meanR * meanR;
  const sd = Math.sqrt(variance > 0 ? variance : 0);
  const effSd = sd > floorBps ? sd : floorBps;
  return netBps / (effSd * Math.sqrt(cnt));
}

function kaufmanEr(closes: readonly number[], win: number): number {
  const n = closes.length;
  if (n <= win || win < 1) return 0.5;
  const net = absVal(closes[n - 1]! - closes[n - 1 - win]!);
  let path = 0;
  for (let i = n - win; i < n; i++) {
    path += absVal(closes[i]! - closes[i - 1]!);
  }
  return path > 0 ? net / path : 0;
}

function windowReturnBps(closes: readonly number[], win: number): number {
  if (closes.length <= win) return 0;
  const prev = closes[closes.length - 1 - win]!;
  const cur = closes[closes.length - 1]!;
  return prev > 0 ? ((cur - prev) / prev) * 10_000 : 0;
}

function minSlice(vals: readonly number[], back: number, len: number): number {
  const n = vals.length;
  const lo = n > back ? n - back : 0;
  const hi = lo + len < n ? lo + len : n;
  let m = Infinity;
  for (let i = lo; i < hi; i++) {
    if (vals[i]! < m) m = vals[i]!;
  }
  return m;
}

function harmonicDepth(hops: readonly bigint[]): bigint {
  if (hops.length === 0) return 0n;
  if (hops.length === 1) return hops[0]! > 0n ? hops[0]! : 0n;
  let prod = 1n;
  for (const h of hops) {
    if (h <= 0n) return 0n;
    prod *= h;
  }
  let sum = 0n;
  for (const h of hops) {
    sum += prod / h;
  }
  return sum > 0n ? prod / sum : 0n;
}

function calcSlippageCap(state: BarsState, sym: string, quoteAmt: bigint, minFloor = 120): number {
  const estImpact = Number(state.impactBps(sym, quoteAmt) ?? 0n);
  const buffered = estImpact + 80;
  const upper = minFloor > 350 ? minFloor : 350;
  return buffered < minFloor ? minFloor : buffered > upper ? upper : buffered;
}

function computeSellUnits(
  state: BarsState,
  sym: string,
  targetQuote: bigint,
  heldQty: bigint,
  closePrice: bigint,
  sweepDust: boolean,
  minNotional: bigint,
): bigint {
  if (heldQty <= 0n || closePrice <= 0n) return 0n;
  const posVal = state.value(sym, heldQty, closePrice);
  if (sweepDust && posVal <= (targetQuote * 115n) / 100n) {
    return heldQty;
  }
  const spec = state.symbols.get(sym);
  if (spec === undefined) return 0n;

  const qPow = 10n ** BigInt(state.hello.capital.quote_scale);
  const uPow = 10n ** BigInt(spec.qty_scale + spec.price_scale);
  const denom = closePrice * qPow;

  let units = (targetQuote * uPow) / denom;
  const minUnits = (minNotional * uPow + denom - 1n) / denom;
  if (units < minUnits) units = minUnits;
  if (units >= heldQty) return heldQty;

  const remVal = state.value(sym, heldQty - units, closePrice);
  return sweepDust && remVal < minNotional ? heldQty : units;
}

function buildBuy(state: BarsState, sym: string, desiredQuote: bigint, minNotional: bigint, slipFloor = 120): BuyInput | null {
  const room = state.weightRoom(sym);
  const cap = state.cash < room ? state.cash : room;
  const amt = desiredQuote < cap ? desiredQuote : cap;
  if (amt < minNotional) return null;
  return {
    side: 'buy',
    symbol: sym,
    notional_quote_units: amt,
    max_slippage_bps: calcSlippageCap(state, sym, amt, slipFloor),
  };
}

function buildSell(
  state: BarsState,
  sym: string,
  units: bigint,
  closePrice: bigint,
  heldQty: bigint,
  minNotional: bigint,
  slipFloor = 120,
): SellInput | null {
  if (units <= 0n || units > heldQty) return null;
  const estVal = state.value(sym, units, closePrice);
  if (units !== heldQty && estVal < minNotional) return null;
  return {
    side: 'sell',
    symbol: sym,
    qty: units,
    max_slippage_bps: calcSlippageCap(state, sym, estVal, slipFloor),
  };
}

function rebalancePosition(
  state: BarsState,
  sym: string,
  heldQty: bigint,
  closePrice: bigint,
  targetWeight: number,
  sliceAmt: bigint,
  minNotional: bigint,
  urgentExit: boolean,
  suppressBuy: boolean,
): OrderInput[] {
  if (targetWeight <= 0) {
    if (heldQty <= 0n) return [];
    const sellQty = urgentExit
      ? heldQty
      : computeSellUnits(state, sym, sliceAmt, heldQty, closePrice, true, minNotional);
    const ord = buildSell(state, sym, sellQty, closePrice, heldQty, minNotional, urgentExit ? 500 : 120);
    return ord !== null ? [ord] : [];
  }

  const clampedW = clampFloat(targetWeight, 0, 1);
  const wBps = BigInt(Math.round(clampedW * 10_000));
  const goalVal = (state.equity * wBps) / BPS;
  const curVal = state.value(sym, heldQty, closePrice);
  const delta = goalVal - curVal;

  if (delta >= minNotional && state.cash >= minNotional && !suppressBuy) {
    let buyAmt = delta < sliceAmt ? delta : sliceAmt;
    if (buyAmt > state.cash) buyAmt = state.cash;
    const leavesDust = state.cash > buyAmt && state.cash - buyAmt < minNotional;
    if (clampedW >= 0.99 && leavesDust && state.cash <= (sliceAmt * 19n) / 10n) {
      buyAmt = state.cash;
    }
    const ord = buildBuy(state, sym, buyAmt, minNotional);
    return ord !== null ? [ord] : [];
  }

  if (-delta >= minNotional && heldQty > 0n) {
    let trimVal = -delta;
    if (!urgentExit && trimVal > sliceAmt) trimVal = sliceAmt;
    const sellQty = computeSellUnits(state, sym, trimVal, heldQty, closePrice, clampedW < 0.05, minNotional);
    const ord = buildSell(state, sym, sellQty, closePrice, heldQty, minNotional, urgentExit ? 500 : 120);
    return ord !== null ? [ord] : [];
  }

  return [];
}

let st: StrategyState | null = null;

await runBars({
  onHello(state) {
    st = createStrategyState(BigInt(state.hello.capital.quote_units));
    st.scoredStartMs = state.hello.first_close_ms + state.warmupBars * 60_000;
  },
  onBatch(state, batch): OrderInput[] {
    if (st === null) {
      st = createStrategyState(BigInt(state.hello.capital.quote_units));
    }
    if (st.scoredStartMs === null) {
      st.scoredStartMs = state.hello.first_close_ms + state.warmupBars * 60_000;
    }

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        st.filledTrades++;
      }
    }

    const sym = state.hello.symbols[0]?.symbol;
    if (sym === undefined) return [];

    const bar = batch.bars.find((b) => b.symbol === sym);
    if (bar !== undefined) {
      ingestBar(st.mkt, bar);
    }

    if (state.warmingUp || bar === undefined) return [];

    const elapsedMin = Math.round((batch.t - st.scoredStartMs) / 60_000);
    if (state.equity > st.peakEquity) {
      st.peakEquity = state.equity;
    }

    if (st.cooldown > 0) st.cooldown--;
    while (st.lossMins.length > 0 && elapsedMin - st.lossMins[0]! > LOSS_WINDOW_BARS) {
      st.lossMins.shift();
    }

    const heldQty = state.positions.get(sym)?.qty ?? 0n;
    if (st.probeOpen && heldQty === 0n) {
      st.probeOpen = false;
    }

    const ddBreach =
      st.peakEquity > 0n && (st.peakEquity - state.equity) * 100n >= st.peakEquity * DD_LIMIT_PCT;
    if (ddBreach) {
      st.ddTripped = true;
      if (st.inPos) {
        st.inPos = false;
        st.cooldown = COOL_BARS;
        st.needReset = true;
        st.exitUrgency = 2;
      }
    } else if (st.ddTripped && st.peakEquity > 0n && (st.peakEquity - state.equity) * 100n < st.peakEquity * 10n) {
      st.ddTripped = false;
    }

    if (elapsedMin >= FINAL_SEQ_MIN) return [];

    const depths = state.depthAt(sym) ?? [];
    const effDepth = harmonicDepth(depths);
    if (effDepth <= 0n) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const closeBig = BigInt(bar.c);

    const o = Number(bar.o);
    const h = Number(bar.h);
    const l = Number(bar.l);
    const c = Number(bar.c);
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || c <= 0) {
      return [];
    }

    const ret1 = windowReturnBps(st.mkt.closes, 1);
    const ret3 = windowReturnBps(st.mkt.closes, 3);
    const ret5 = windowReturnBps(st.mkt.closes, 5);
    const ret15 = windowReturnBps(st.mkt.closes, 15);
    const clv = h > l ? (2 * c - h - l) / (h - l) : 0;
    const rangeBps = ((h - l) / c) * 10_000;
    const suppressBuy = rangeBps >= 8.0 && clv <= -0.5;

    if (
      st.mkt.closes.length >= WIN_MID &&
      st.mkt.emaFast !== null &&
      st.mkt.emaSlow !== null &&
      st.mkt.emaFast > 0 &&
      st.mkt.emaSlow > 0 &&
      !st.ddTripped
    ) {
      const wL = st.mkt.closes.length < WIN_LONG ? st.mkt.closes.length : WIN_LONG;
      const olsMid = olsMetrics(st.mkt.closes, WIN_MID);
      const olsLong = st.mkt.closes.length >= 60 ? olsMetrics(st.mkt.closes, wL) : olsMid;
      const olsFast = olsMetrics(st.mkt.closes, WIN_FAST);
      const zMid = driftSharpe(st.mkt.closes, WIN_MID, VOL_FLOOR_BPS);
      const erMid = kaufmanEr(st.mkt.closes, WIN_MID - 1);
      const erLong = kaufmanEr(st.mkt.closes, wL - 1);

      if (st.needReset && olsMid.slopeBps <= 0) {
        st.needReset = false;
      }

      const atrBps = (st.mkt.atrSlow / c) * 10_000;
      const devFastBps = ((c - st.mkt.emaFast) / st.mkt.emaFast) * 10_000;
      const activeSum = st.mkt.activeFlags.reduce((acc, x) => acc + x, 0);
      const activeFrac = st.mkt.activeFlags.length > 0 ? activeSum / st.mkt.activeFlags.length : 1;
      const higherLows =
        st.mkt.lows.length >= 50 && minSlice(st.mkt.lows, 25, 25) > minSlice(st.mkt.lows, 50, 25);

      if (!st.inPos) {
        const hasRecentLoss = st.lossMins.length > 0;
        const zReq = hasRecentLoss ? LOSS_Z_ENTER : MID_Z_ENTER;
        const lossMacroOk = !hasRecentLoss || olsLong.slopeBps >= LOSS_LONG_SLOPE_MIN;

        const tierMacro =
          st.mkt.closes.length >= 100 &&
          olsLong.slopeBps >= LONG_SLOPE_ENTER &&
          olsLong.r2 >= LONG_R2_ENTER &&
          olsMid.slopeBps >= MID_SLOPE_CONFIRM &&
          erLong >= LONG_ER_MIN;

        const tierMid =
          olsMid.slopeBps >= MID_SLOPE_ENTER &&
          olsMid.r2 >= MID_R2_ENTER &&
          olsLong.slopeBps >= LONG_SLOPE_CONFIRM &&
          zMid >= zReq &&
          erMid >= MID_ER_MIN;

        if (
          st.cooldown === 0 &&
          !st.needReset &&
          atrBps >= MIN_ATR_BPS &&
          activeFrac >= MIN_ACTIVE_FRAC &&
          higherLows &&
          c > st.mkt.emaFast &&
          devFastBps <= MAX_FAST_DEV_BPS &&
          clv > -0.5 &&
          olsFast.slopeBps >= FAST_SLOPE_ENTER &&
          ret15 >= RET15_ENTER_MIN &&
          lossMacroOk &&
          (tierMacro || tierMid)
        ) {
          st.inPos = true;
          st.entryClose = c;
          st.peakClose = c;
          st.exitUrgency = 0;
        }
      } else {
        if (c > st.peakClose) {
          st.peakClose = c;
        }
        const openRet = st.entryClose > 0 ? ((c - st.entryClose) / st.entryClose) * 10_000 : 0;
        const gainBps = st.entryClose > 0 ? ((st.peakClose - st.entryClose) / st.entryClose) * 10_000 : 0;
        const pbBps = st.peakClose > 0 ? ((st.peakClose - c) / st.peakClose) * 10_000 : 0;

        const excess = gainBps > LOCK_START_BPS ? gainBps - LOCK_START_BPS : 0;
        const rawPb = PB_BASE_BPS - PB_TIGHTEN_RATE * excess;
        const pbAllow = rawPb > PB_FLOOR_BPS ? rawPb : PB_FLOOR_BPS;

        const severeCrash =
          (ret5 <= -55.0 && (openRet <= -25.0 || c < st.mkt.emaSlow)) ||
          ret5 <= -95.0 ||
          (ret15 <= -85.0 && c < st.mkt.emaSlow) ||
          openRet <= CRASH_OPEN_BPS;
        const hardStop = openRet <= -INIT_STOP_BPS;
        const beGuard =
          gainBps >= BE_TRIGGER_BPS &&
          openRet <= BE_FLOOR_BPS &&
          olsFast.slopeBps < -0.10 &&
          c < st.mkt.emaFast;
        const profitLock =
          gainBps >= LOCK_START_BPS &&
          pbBps >= pbAllow &&
          olsFast.slopeBps < -0.12 &&
          c < st.mkt.emaFast;
        const trailBreak =
          pbBps >= TRAIL_PB_BPS &&
          olsMid.slopeBps <= -0.20 &&
          c < st.mkt.emaSlow;
        const macroExit =
          (olsLong.slopeBps <= LONG_SLOPE_EXIT && olsMid.slopeBps <= MID_SLOPE_EXIT) ||
          (olsMid.slopeBps <= MID_HARD_SLOPE && olsLong.slopeBps <= HARD_LONG_CAP && c < st.mkt.emaSlow);

        if (severeCrash || hardStop || beGuard || profitLock || trailBreak || macroExit) {
          if (openRet < 12.0) {
            st.lossMins.push(elapsedMin);
          } else if (openRet >= 18.0) {
            st.lossMins = [];
          }
          st.inPos = false;
          st.cooldown = COOL_BARS + st.lossMins.length * COOL_BARS;
          if (severeCrash) {
            st.exitUrgency = 2;
            st.needReset = true;
          } else if (hardStop || beGuard || profitLock) {
            st.exitUrgency = 1;
            st.needReset = true;
          } else {
            st.exitUrgency = 0;
          }
        }
      }
    }

    const baseSliceFloor = minNotional + (minNotional < 2_000_000n ? 2_000_000n : minNotional / 5n);
    const eqSliceFloor = state.equity / MIN_EQ_SLICE_DIVISOR;
    const sliceFloor = eqSliceFloor > baseSliceFloor ? eqSliceFloor : baseSliceFloor;
    const baseSlice = clampBig(
      (effDepth * SLICE_DEPTH_TENTHS_BPS) / 100_000n,
      sliceFloor,
      MAX_SLICE_QUOTE,
    );

    let targetW = 0.0;
    let urgentExit = false;
    let activeSlice = baseSlice;

    if (st.inPos) {
      targetW = 1.0;
      const openRet = st.entryClose > 0 ? ((c - st.entryClose) / st.entryClose) * 10_000 : 0;
      if (st.lossMins.length === 1) {
        targetW = openRet >= 25.0 ? 1.0 : 0.65;
      } else if (st.lossMins.length >= 2) {
        targetW = openRet >= 35.0 ? 0.85 : 0.40;
      }
      if (ret1 >= PARABOLIC_RET1_BPS || ret3 >= PARABOLIC_RET3_BPS) {
        if (0.45 < targetW) {
          targetW = 0.45;
          urgentExit = true;
        }
      }
      if (st.peakEquity > 0n && (st.peakEquity - state.equity) * 100n >= st.peakEquity * 8n) {
        targetW = targetW < 0.50 ? targetW : 0.50;
      }
      if (elapsedMin >= EOW_TRIM_MIN) {
        const rem = FINAL_SEQ_MIN - elapsedMin;
        const cap = (rem > 1 ? rem : 1) / 8.0;
        if (cap < targetW) targetW = cap;
      }
    } else {
      if (st.exitUrgency === 2 || ret5 <= -55.0) {
        urgentExit = true;
      } else if (st.exitUrgency === 1) {
        activeSlice = (baseSlice * 24n) / 10n;
      }
    }

    const orders = rebalancePosition(
      state,
      sym,
      heldQty,
      closeBig,
      targetW,
      activeSlice,
      minNotional,
      urgentExit,
      suppressBuy,
    );
    if (orders.length > 0) return orders;

    // Late-window deterministic micro-probe ensuring >= 1 fill on pure bear/flat windows.
    if (st.probeOpen && heldQty > 0n) {
      st.probeOpen = false;
      const ord = buildSell(state, sym, heldQty, closeBig, heldQty, minNotional, 250);
      if (ord !== null) return [ord];
    }
    if (st.filledTrades === 0 && heldQty === 0n && elapsedMin >= 1390 && elapsedMin <= 1437) {
      const probeAmt = minNotional + (minNotional < 2_000_000n ? 500_000n : minNotional / 10n);
      if (state.cash >= probeAmt) {
        const ord = buildBuy(state, sym, probeAmt, minNotional, 200);
        if (ord !== null) {
          st.probeOpen = true;
          return [ord];
        }
      }
    }

    return [];
  },
});
