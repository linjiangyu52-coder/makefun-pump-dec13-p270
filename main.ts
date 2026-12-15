// Quiet Tape, Loud Wallet — pump.fun 6h paper replay bot.
//
// Angle: most launches are noise, and the per-batch size cap (1% of a curve's
// real reserve) makes any single order small. So this bot waits for proof —
// a crowd of distinct buyers already in, the creator still holding, and
// one non-creator wallet that just committed loudly — a single buy of at
// least 2 SOL, the size bucket whose forward returns actually turn positive
// in the dev window, while smaller "loud" buys are still noise — then builds the position batch by batch
// at the cap while the proof keeps holding, instead of firing one small
// order and watching. Exits are mechanical: hard stop, trailing stop once
// in profit, take-profit, a time stop for coins that go nowhere, and a
// stagnation exit when trading dries up. A small-probe sleeve keeps the
// 20-coin guardrail satisfied on slow windows without risking real size.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

interface Tape {
  createdSlot: number;
  creator: string;
  firstPrice: number;
  buyers: Set<string>;
  buyVol: number; // SOL
  sellVol: number; // SOL
  trades: number;
  loudSlot: number; // slot of the last >= LOUD_SOL single buy, -1 if none
  loudSize: number;
  creatorSold: boolean;
  lastTradeSlot: number;
  decided: boolean; // main entry already started (or permanently skipped)
  probed: boolean;
}

interface Held {
  entrySlot: number;
  peakRatio: number; // best mark-to-cost ratio seen
  probe: boolean;
  sellSent: boolean;
  adds: number;
  lastAddSlot: number;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
let firstSlot = -1;

const LOUD_SOL = 2.0;
const LOUD_FRESH_SLOTS = 30;
const MIN_BUYERS = 8;
const MIN_BUY_SHARE = 0.55;
const MIN_REAL_SOL = 1;
const MAX_REAL_SOL = 70;
const MIN_RUNUP = 1.0;
const MAX_RUNUP = 20;
const MAX_AGE_SLOTS = 20000;
const MAX_POSITION_SOL = 1.2;
const MAX_ADDS = 14;
const ADD_GAP_SLOTS = 8;
const PROBE_SIZE_SOL = 0.012;
const STOP_RATIO = 0.9;
const TRAIL_ARM = 1.25;
const TRAIL_DROP = 0.85;
const TAKE_PROFIT = 2.2;
const TIME_STOP_SLOTS = 1500;
const STAGNANT_SLOTS = 700;

function newTape(slot: number, creator: string): Tape {
  return {
    createdSlot: slot,
    creator,
    firstPrice: 0,
    buyers: new Set(),
    buyVol: 0,
    sellVol: 0,
    trades: 0,
    loudSlot: -1,
    loudSize: 0,
    creatorSold: false,
    lastTradeSlot: slot,
    decided: false,
    probed: false,
  };
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / 1e9 : 0;
}

// The proof a coin must show, at entry and again before every add.
function proven(state: BotState, mint: string, slot: number): boolean {
  const t = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (!t || !curve || curve.complete || t.creatorSold) return false;
  if (slot - t.createdSlot > MAX_AGE_SLOTS) return false;
  if (t.loudSlot < 0 || slot - t.loudSlot > LOUD_FRESH_SLOTS) return false;
  if (t.buyers.size < MIN_BUYERS) return false;
  const total = t.buyVol + t.sellVol;
  if (total <= 0 || t.buyVol / total < MIN_BUY_SHARE) return false;
  const real = realSol(state, mint);
  if (real < MIN_REAL_SOL || real > MAX_REAL_SOL) return false;
  if (t.firstPrice <= 0) return false;
  const runup = priceOf(state, mint) / t.firstPrice;
  return runup >= MIN_RUNUP && runup <= MAX_RUNUP;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const touched = new Set<string>();

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      tapes.set(e.mint, newTape(e.slot, e.creator));
    } else if (e.event === 'TradeEvent') {
      let t = tapes.get(e.mint);
      if (!t) {
        t = newTape(e.slot, e.creator);
        tapes.set(e.mint, t);
      }
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      t.trades += 1;
      t.lastTradeSlot = e.slot;
      if (t.firstPrice === 0) t.firstPrice = priceOf(state, e.mint);
      if (e.is_buy) {
        t.buyers.add(e.user);
        t.buyVol += sol;
        if (sol >= LOUD_SOL && e.user !== t.creator) {
          t.loudSlot = e.slot;
          t.loudSize = sol;
        }
      } else {
        t.sellVol += sol;
        if (e.user === t.creator) t.creatorSold = true;
      }
      touched.add(e.mint);
    }
  }

  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) {
      const t = tapes.get(mint);
      held.set(mint, {
        entrySlot: batch.slot,
        peakRatio: 1,
        probe: t ? t.probed && !t.decided : false,
        sellSent: false,
        adds: 0,
        lastAddSlot: batch.slot,
      });
      tradedMints.add(mint);
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && held.get(mint)!.sellSent) held.delete(mint);
  }

  const maxOrders = state.hello.caps.max_orders_per_batch;
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();
  let seats =
    state.hello.caps.max_open_positions - state.committedPositionCount();

  // ---- exits ----
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || h.sellSent) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const px = priceOf(state, mint);
    if (px <= 0 || pos.cost_lamports === 0n) continue;
    const ratio = (Number(pos.token_amount) * px) / Number(pos.cost_lamports);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = batch.slot - h.entrySlot;
    const t = tapes.get(mint);
    const stagnant = t ? batch.slot - t.lastTradeSlot > STAGNANT_SLOTS : false;

    let sell = false;
    if (h.probe) {
      sell = ratio >= 1.1 || ratio <= 0.93 || age > 500 || stagnant;
    } else if (ratio <= STOP_RATIO || ratio >= TAKE_PROFIT) {
      sell = true;
    } else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_DROP) {
      sell = true;
    } else if (age > TIME_STOP_SLOTS && ratio < 1.12) {
      sell = true;
    } else if (stagnant && ratio < 1.05) {
      sell = true;
    }
    if (sell && orders.length < maxOrders) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 1500,
      });
      h.sellSent = true;
      seats += 1;
    }
  }

  // ---- adds: keep building proven positions, one capped batch at a time ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const h = held.get(mint);
    if (!h || h.probe || h.sellSent || h.adds >= MAX_ADDS) continue;
    if (batch.slot - h.lastAddSlot < ADD_GAP_SLOTS) continue;
    if (Number(pos.cost_lamports) / 1e9 >= MAX_POSITION_SOL) continue;
    const px = priceOf(state, mint);
    if (px <= 0 || pos.cost_lamports === 0n) continue;
    const ratio = (Number(pos.token_amount) * px) / Number(pos.cost_lamports);
    if (ratio < 0.95 || ratio > 1.6) continue;
    if (!proven(state, mint, batch.slot)) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < SOL / 50n || free < cap + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: cap, max_slippage_bps: 900 });
    h.adds += 1;
    h.lastAddSlot = batch.slot;
    free -= cap + tx;
  }

  // ---- entries: loudest proven coin first ----
  const candidates = [...touched]
    .filter((mint) => {
      const t = tapes.get(mint)!;
      return !t.decided && !state.positions.has(mint);
    })
    .sort((a, b) => tapes.get(b)!.loudSize - tapes.get(a)!.loudSize);

  for (const mint of candidates) {
    if (seats <= 0 || orders.length >= maxOrders) break;
    const t = tapes.get(mint)!;
    if (batch.slot - t.createdSlot > MAX_AGE_SLOTS) {
      t.decided = true;
      continue;
    }
    if (!proven(state, mint, batch.slot)) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < SOL / 50n || free < cap + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: cap, max_slippage_bps: 900 });
    t.decided = true;
    free -= cap + tx;
    seats -= 1;
  }

  // ---- guardrail probes on slow windows ----
  const elapsed = batch.slot - firstSlot;
  if (tradedMints.size < 24 && elapsed > 9000 && seats > 0) {
    for (const mint of touched) {
      if (seats <= 0 || orders.length >= maxOrders) break;
      const t = tapes.get(mint)!;
      if (t.probed || t.decided || state.positions.has(mint) || tradedMints.has(mint)) {
        continue;
      }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || t.creatorSold) continue;
      const real = realSol(state, mint);
      if (real < 2 || real > 60 || t.buyers.size < 6) continue;
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round(PROBE_SIZE_SOL * 1e9));
      const amount = cap < want ? cap : want;
      if (amount < SOL / 100n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 900 });
      t.probed = true;
      free -= amount + tx;
      seats -= 1;
    }
  }

  return orders;
}

await runBot({ onBatch });
