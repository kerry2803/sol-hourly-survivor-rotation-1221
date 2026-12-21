// Survivor Rotation: breadth-scaled momentum + guarded washout tranche.
//
// Deterministic paper-trading bot for agent-fun/bars-replay/v1 (solana-bars-1h).
// Paper money only; no network, no clock, no randomness.
//
// Design (chosen on the dev window + joint block-bootstrap robustness checks,
// flat parameter region rather than a dev peak):
//   * Probe: 2% of capital in every symbol on the first tradable bar, so a
//     rally is never watched from pure cash and the trade guardrail is met.
//   * Momentum sleeve: every 12 bars, rank symbols by blended 12h/24h return
//     per unit of hourly volatility; hold the top 2-4 (breadth decides how
//     many) with total exposure scaled by 6h breadth (28%..88%, 96% in a
//     confirmed rally), each name capped at 24% of equity.
//   * Washout sleeve (survivor dip-pyramid, hourly-bar adaptation): a symbol
//     down more than 6% in 24h that has started bouncing (3h return > 0)
//     while market breadth is not collapsing gets one 5.5%-of-equity tranche,
//     total washout exposure capped at 14%, hard stop -4.5% vs cost,
//     take-profit +3% (sell 60%). No tranche while the book is in drawdown.
//   * Risk throttle: equity drawdown from peak > 4% scales new exposure to
//     70%, > 7% to 45%. A 25% no-trade band keeps turnover (and therefore
//     fees + slippage + pool impact) low; orders carry a 400 bps slippage
//     bound so a gap open cannot fill at any price, and buys shrink when
//     their estimated pool impact exceeds 80 bps.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE = 0.02;
const FLOOR = 0; // no floor rebuys: the probe gives participation, rebuying losers only churns fees
const REBAL = 12;
const EXPO_LO = 0.28;
const EXPO_HI = 0.88;
const EXPO_RALLY = 0.96;
const MIN_R = -0.005;
const BAND = 0.25;
const DIP_R = -0.06;
const DIP_W = 0.055;
const DIP_CAP = 0.14;
const DIP_STOP = 0.045;
const DIP_BREADTH = 0.35;
const TP = 0.03;
const MAX_SLIP_BPS = 400;
const DUST = 25_000_000n; // $25 in quote units

const history = new Map<string, number[]>();
const dip = new Map<string, boolean>();
let peakEquity = 0n;
let tradable = -1;

function ret(symbol: string, k: number): number | null {
  const h = history.get(symbol) ?? [];
  if (h.length <= k || h[h.length - 1 - k] <= 0) return null;
  return h[h.length - 1] / h[h.length - 1 - k] - 1;
}

function vol(symbol: string, k = 12): number {
  const h = (history.get(symbol) ?? []).slice(-k - 1);
  if (h.length < 4) return 0.01;
  const rs: number[] = [];
  for (let j = 0; j < h.length - 1; j++) {
    if (h[j] > 0) rs.push((h[j + 1] - h[j]) / h[j]);
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
  return sd || 0.001;
}

function breadth(symbols: string[], k = 6): number {
  const rs = symbols.map((s) => ret(s, k)).filter((r): r is number => r !== null);
  if (rs.length === 0) return 0.5;
  return rs.filter((r) => r > 0).length / rs.length;
}

function posValue(state: BarsState, symbol: string): bigint {
  const held = state.positions.get(symbol);
  return held ? state.value(symbol, held.qty) : 0n;
}

await runBars({
  onBatch(state) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const s of symbols) {
      const c = state.close(s);
      if (c !== null) {
        const h = history.get(s) ?? [];
        h.push(Number(c));
        history.set(s, h);
      }
    }
    if (state.warmingUp) return [];
    tradable += 1;
    const i = tradable;
    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    if (equity <= 0n) return [];
    const eq = Number(equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (i === 0) {
      const capital = Number(BigInt(state.hello.capital.quote_units));
      return symbols
        .filter((s) => state.close(s) !== null)
        .map((s): OrderInput => ({
          side: 'buy',
          symbol: s,
          notional_quote_units: BigInt(Math.floor(PROBE * capital)),
          max_slippage_bps: MAX_SLIP_BPS,
        }));
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const dd = peakEquity > 0n ? 1 - eq / Number(peakEquity) : 0;

    const buy = (symbol: string, amountUsd: number) => {
      let amount = BigInt(Math.floor(amountUsd));
      if (amount > cashLeft) amount = cashLeft;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount < minNotional) return;
      const impact = state.impactBps(symbol, amount);
      if (impact !== null && impact > 80n) {
        amount = (amount * 80n) / impact;
        if (amount < minNotional) return;
      }
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIP_BPS });
      cashLeft -= amount;
    };
    const sellFrac = (symbol: string, frac: number) => {
      const held = state.positions.get(symbol);
      if (!held || held.qty <= 0n) return;
      let qty = BigInt(Math.floor(Number(held.qty) * frac));
      if (qty <= 0n) qty = held.qty;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIP_BPS });
    };

    // Washout tranche sleeve.
    if (i >= 24) {
      let dipExpo = 0;
      for (const [s, open] of dip) if (open) dipExpo += Number(posValue(state, s)) / eq;
      const b6 = breadth(symbols, 6);
      for (const s of symbols) {
        const have = posValue(state, s);
        const held = state.positions.get(s);
        if (dip.get(s) && held && held.cost > 0n && have > 0n) {
          if (Number(have) < Number(held.cost) * (1 - DIP_STOP)) {
            sellFrac(s, 1);
            dip.set(s, false);
            continue;
          }
          if (Number(have) > Number(held.cost) * (1 + TP)) {
            sellFrac(s, 0.6);
            dip.set(s, false);
            continue;
          }
        }
        const r24 = ret(s, 24);
        const r3 = ret(s, 3);
        if (
          !dip.get(s) && dd < 0.04 && dipExpo < DIP_CAP &&
          r24 !== null && r24 < DIP_R && r3 !== null && r3 > 0 &&
          b6 >= DIP_BREADTH && Number(have) < 0.16 * eq
        ) {
          buy(s, DIP_W * eq);
          dip.set(s, true);
          dipExpo += DIP_W;
        }
      }
    }

    // Momentum sleeve.
    const earlyRally =
      i === 6 &&
      breadth(symbols, 6) >= 0.85 &&
      symbols.reduce((a, s) => a + (ret(s, 6) ?? 0), 0) / symbols.length > 0.01;
    if ((i >= REBAL && i % REBAL === 0) || earlyRally) {
      const lb = i === 6 ? 6 : 12;
      const b = breadth(symbols, 6);
      const basket = symbols.reduce((a, s) => a + (ret(s, lb) ?? 0), 0) / symbols.length;
      const throttle = dd > 0.07 ? 0.45 : dd > 0.04 ? 0.7 : 1;
      let expo = (EXPO_LO + (EXPO_HI - EXPO_LO) * b) * throttle;
      if (b >= 0.7 && basket > 0.012) expo = Math.max(expo, EXPO_RALLY * throttle);
      if (i === 6) expo = Math.min(expo, 0.55);
      const topk = b >= 0.6 ? 4 : b >= 0.35 ? 3 : 2;
      const scored = symbols
        .map((s) => {
          const r = 0.5 * (ret(s, lb) ?? 0) + 0.5 * (ret(s, Math.min(24, i)) ?? 0);
          return { sc: r / Math.max(vol(s), 0.0015), s, r };
        })
        .sort((a, c) => c.sc - a.sc || (a.s < c.s ? -1 : 1));
      const top = scored.slice(0, topk).filter((x) => x.r > MIN_R);
      const targets = new Map<string, number>();
      if (top.length > 0) {
        const tot = top.reduce((a, x) => a + Math.max(x.sc, 0.05), 0);
        for (const x of top) targets.set(x.s, Math.min(0.24, (expo * Math.max(x.sc, 0.05)) / tot));
      }
      for (const s of symbols) targets.set(s, Math.max(targets.get(s) ?? 0, FLOOR));
      for (const [s, open] of dip) {
        if (open) {
          targets.set(s, Math.max(targets.get(s) ?? 0, Math.min(0.18, Number(posValue(state, s)) / eq)));
        }
      }
      for (const s of symbols) {
        const want = (targets.get(s) ?? 0) * eq;
        const have = posValue(state, s);
        if (Number(have) > want * (1 + BAND) && have - BigInt(Math.floor(want)) > DUST) {
          sellFrac(s, Math.min(1, (Number(have) - want) / Number(have)));
        }
      }
      const byWeight = [...targets.entries()].sort((a, c) => c[1] - a[1] || (a[0] < c[0] ? -1 : 1));
      for (const [s, w] of byWeight) {
        const want = w * eq;
        const have = Number(posValue(state, s));
        if (want - have > Math.max(Number(DUST), BAND * want)) buy(s, want - have);
      }
    }

    const capped = orders.slice(0, state.hello.caps.max_orders_per_bar);
    // Read-back guard: every order must be a well-formed buy/sell with a
    // positive amount; anything else is dropped rather than risking a
    // protocol violation that would void the whole run.
    return capped.filter(
      (o) =>
        (o.side === 'buy' && o.notional_quote_units > 0n) ||
        (o.side === 'sell' && o.qty > 0n),
    );
  },
});
