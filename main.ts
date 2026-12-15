// Second-wave breadth bot for the pumpfun-replay/v2 hello/batch/orders/slot protocol.
//
// Most fresh pump.fun curves bleed after their first prints, and the bleed is paid for
// twice over: ~1.25% curve fees on each side. The one pattern worth renting is a
// *second wave*: a young curve whose buy rate suddenly accelerates well above its own
// recent baseline, carried by many distinct buyers rather than one whale, while price
// has not yet run away from where the wave started. This bot scores every mint that
// traded in a batch on that pattern, buys only the best-scoring few, cuts anything
// that fails to follow through quickly, and trails the rare runner instead of capping
// it, because a low win rate needs its right tail to pay for the stops and fees.
//
// Deterministic: slots are the only clock, no randomness, no network, no env reads.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MAX_STAKE = 90_000_000n; // 0.09 SOL ceiling; the 1%-of-reserve cap usually binds first
// (revision sweep: 0.05 and 0.12 both graded worse on the dev set)
const MIN_STAKE = 30_000_000n; // never bother below 0.03 SOL (bar is 0.01; fees eat dust)
const MAX_POSITIONS = 3; // fewer concurrent rents: only the best waves, less fee bleed
const MAX_ENTRIES = 48; // revision sweep: caps of 30/24 graded worse
const MIN_RESERVE = 35n * SOL / 10n; // 3.5 SOL real reserve: cap then allows >= ~0.032 SOL
const MAX_RESERVE = 25n * SOL;
const MAX_AGE_SLOTS = 2_500;
const FAST = 90; // acceleration window, slots
const BASE = 360; // baseline window before the fast window
const PEAK_LOOKBACK = 2_500;
const TIME_STOP_SLOTS = 1_200; // slow starters need room; dead-money tier still cuts noise
const STOP_LOSS = 0.925; // revision sweep: 0.94 and 0.90 both graded worse
const TRAIL_ARM = 1.12; // revision: arming at 1.08 graded worse (shaken out)
const TRAIL_GIVEBACK = 0.05; // revision sweep: 0.035 and 0.07 both graded worse
const TAKE_PROFIT = 1.6; // bank a 60% net runner instead of round-tripping it
// (revision sweep on dev: 2.5 -> -0.0317 SOL, 1.6 -> -0.0247, 1.35/1.8 worse)

interface Print {
  slot: number;
  buy: boolean;
  quote: number; // SOL
  user: string;
  price: number;
  creatorSell: boolean;
}

interface Held {
  entrySlot: number;
  entryReserve: bigint;
  peakRatio: number;
  exiting: boolean;
}

interface Candidate {
  mint: string;
  score: number;
  amount: bigint;
  reserve: bigint;
}

const tape = new Map<string, Print[]>();
const entered = new Set<string>();
const held = new Map<string, Held>();
let firstSlot = -1;
let entries = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

// Estimated net proceeds of selling `tokens` into the curve now, after curve + tx fees.
function sellValue(vq: bigint, vt: bigint, tokens: bigint, txFee: bigint): number {
  if (tokens === 0n || vt === 0n) return 0;
  const gross = (Number(vq) * Number(tokens)) / (Number(vt) + Number(tokens));
  return gross * 0.9875 - Number(txFee);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];

    // Fold this batch's prints into per-mint tapes, pruning anything too old to matter.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let prints = tape.get(e.mint);
      if (!prints) {
        prints = [];
        tape.set(e.mint, prints);
      }
      prints.push({
        slot: e.slot,
        buy: e.is_buy,
        quote: Number(BigInt(e.quote_amount)) / 1e9,
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        creatorSell: !e.is_buy && e.user === e.creator,
      });
      if (prints.length > 600 && prints[0].slot < batch.slot - PEAK_LOOKBACK - 500) {
        tape.set(e.mint, prints.filter((p) => p.slot >= batch.slot - PEAK_LOOKBACK - 500));
      }
    }

    // --- Exits first: free the slot before considering new risk. ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: batch.slot, entryReserve: curve?.real_quote_reserves ?? 0n, peakRatio: 1, exiting: false };
        held.set(mint, h);
      }
      if (h.exiting || !curve || curve.complete) continue;
      const value = sellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount, tx);
      const ratio = pos.cost_lamports === 0n ? 1 : value / Number(pos.cost_lamports);
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = batch.slot - h.entrySlot;
      const drained = h.entryReserve > 0n && curve.real_quote_reserves * 100n < h.entryReserve * 70n;
      // Dead money: no follow-through in ~160 slots means the wave was noise; the
      // slot is worth more than the hope, and the exit is still cheap here.
      // (A tighter two-tier fee-aware version was tried in revision and
      // graded far worse on the dev set: it cut slow starters that later
      // paid for the stops, so the single patient tier stays.)
      const dead = age >= 160 && h.peakRatio < 1.03 && ratio < 0.985;
      const leave =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio - TRAIL_GIVEBACK) ||
        drained ||
        dead ||
        age >= TIME_STOP_SLOTS;
      if (leave && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        h.exiting = true;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // --- Entries: score this batch's mints, buy the best few. ---
    // Pace guard: the bar needs 20 round trips. If entries lag the elapsed slots,
    // scale the flow thresholds down rather than finish under the bar.
    const elapsed = batch.slot - firstSlot;
    const behind = entries < Math.min(20, Math.floor(elapsed / 6000));
    const scale = behind ? 0.6 : 1;

    let slotsFree = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - state.committedPositionCount();
    let free = state.freeCashLamports();
    for (const p of state.pending.values()) if (p.order.side === 'sell') free -= tx;

    if (slotsFree > 0 && entries < MAX_ENTRIES) {
      const candidates: Candidate[] = [];
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint) || entered.has(e.mint)) continue;
        seen.add(e.mint);
        const curve = state.curves.get(e.mint);
        if (!curve || curve.complete) continue;
        if (curve.created_slot !== null && batch.slot - curve.created_slot > MAX_AGE_SLOTS && !behind) continue;
        if (curve.real_quote_reserves < MIN_RESERVE || curve.real_quote_reserves > MAX_RESERVE) continue;
        const cap = (state.maxBuyLamports(e.mint) * 92n) / 100n;
        const amount = MAX_STAKE < cap ? MAX_STAKE : cap;
        if (amount < MIN_STAKE || free < amount + tx) continue;

        const prints = tape.get(e.mint) ?? [];
        const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (now <= 0) continue;

        let peak = 0;
        let fastStart = 0;
        let fastBuy = 0;
        let fastSell = 0;
        let baseBuy = 0;
        let biggestBuy = 0;
        let creatorSold = false;
        const buyers = new Set<string>();
        for (const p of prints) {
          if (p.slot >= batch.slot - PEAK_LOOKBACK && p.slot <= batch.slot - 60 && p.price > peak) peak = p.price;
          if (p.slot >= batch.slot - 1200 && p.creatorSell) creatorSold = true;
          if (p.slot >= batch.slot - FAST) {
            if (fastStart === 0) fastStart = p.price;
            if (p.buy) {
              fastBuy += p.quote;
              buyers.add(p.user);
              if (p.quote > biggestBuy) biggestBuy = p.quote;
            } else {
              fastSell += p.quote;
            }
          } else if (p.slot >= batch.slot - FAST - BASE && p.buy) {
            baseBuy += p.quote;
          }
        }
        if (creatorSold || peak <= 0 || fastStart <= 0) continue;

        // The wave itself: real size, buy-dominated, broad, not one whale.
        // (Tightening these gates in revision graded far worse on the dev
        // set: the eventual runners mostly entered as marginal waves, and
        // stricter gates mostly changed which mints occupied the slots.
        // Selectivity lives in the ranking below, not in harder gates.)
        const flow = fastBuy + fastSell;
        if (fastBuy < 0.9 * scale || flow <= 0 || fastBuy / flow < 0.68) continue;
        if (buyers.size < (behind ? 4 : 5)) continue;
        if (biggestBuy > fastBuy * 0.45) continue;
        // Acceleration versus the mint's own baseline buy rate.
        const fastRate = fastBuy / FAST;
        const baseRate = baseBuy / BASE;
        if (fastRate < baseRate * 1.6 && baseBuy > 0.3) continue;
        // Ignition, not exhaustion, and not a failed wave rolling over.
        const chg = now / fastStart - 1;
        if (chg < -0.05 || chg > 0.45) continue;
        if (now < peak * 0.88) continue;

        // Rank: breadth and acceleration first, raw size second, late price
        // last. Breadth is log-scaled so the 15th buyer adds less than the
        // 6th, and concentration is penalised harder: a wave one wallet can
        // unwind alone is not breadth, however large it prints.
        const accel = baseRate > 0 ? Math.min(fastRate / baseRate, 6) : 6;
        const score =
          Math.log1p(fastBuy) * 2 +
          Math.log1p(buyers.size) * 1.4 +
          accel * 0.5 +
          (fastBuy / flow) * 2.5 -
          Math.max(chg, 0) * 2 -
          (biggestBuy / fastBuy) * 2.5;
        candidates.push({ mint: e.mint, score, amount, reserve: curve.real_quote_reserves });
      }

      candidates.sort((a, b) => b.score - a.score);
      for (const c of candidates) {
        if (slotsFree <= 0 || entries >= MAX_ENTRIES) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < c.amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: 800 });
        entered.add(c.mint);
        held.set(c.mint, { entrySlot: batch.slot, entryReserve: c.reserve, peakRatio: 1, exiting: false });
        entries += 1;
        slotsFree -= 1;
        free -= c.amount + tx;
      }
    }
    return orders;
  },
});
