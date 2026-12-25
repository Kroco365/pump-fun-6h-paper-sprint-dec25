// Broad-flow momentum bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea: most launches die, and chasing the first vertical candle means buying
// the local top. This bot only joins a move once it looks broad rather than
// bundled: the curve already holds a meaningful real SOL reserve, the price
// is well above launch, and inside a short trailing window many distinct
// wallets bought, buy volume dominates sell volume, and no single wallet
// accounts for much of the buying. The creator must not have sold much yet.
// Entries are sized up to the per-order reserve cap, then managed tightly:
// a fixed take-profit, a stop-loss, a trailing stop once the trade is in
// profit, and a hard time stop, because pump.fun momentum decays in minutes.
//
// Everything is a pure function of the batches received: no clock, no
// network, no randomness, so two executions produce identical orders.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- entry filters ----
const WIN = 135; // trailing window, in slots, for flow statistics
const AGE_MAX = 4500; // only coins created at most this many slots ago
const RQ_MIN = 9; // real SOL reserve must be at least this
const PM_MIN = 1.9; // price must be at least this multiple of launch price
const BUYERS_MIN = 14; // distinct buyers inside the window
const BS_RATIO = 1.85; // window buy SOL must be at least this times sell SOL
const TOP_MAX = 0.18; // largest single buyer share of window buy SOL
const CREATOR_SELL_MAX = 1.0; // creator's cumulative sold SOL ceiling
const BUY_MIN = 1.5; // window buy SOL floor
// ---- sizing / exits ----
const SIZE_SOL = 0.45; // target stake, still bounded by the reserve cap
const MIN_SIZE_SOL = 0.01; // never place a smaller buy than this
const BUY_SLIP_BPS = 100;
const SELL_SLIP_BPS = 500;
const TP = 0.28; // take profit at +28% versus entry price
const SL = 0.22; // stop loss at -22% versus entry price
const TRAIL_ARM = 0.08; // trailing stop arms after +8%
const TRAIL = 0.12; // ... and exits 12% below the best price seen
const MAX_HOLD = 300; // hard time stop, in slots

const LAUNCH_PRICE = 30e9 / 1.073e15; // virtual reserves at creation

interface Flow {
  slot: number;
  signed: number; // +buy SOL, -sell SOL
  user: string;
}

interface Coin {
  creator: string;
  created: number;
  creatorSell: number;
  flow: Flow[];
  entered: boolean;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched = new Set<string>();

    for (const e of batch.events) {
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            creator: e.creator,
            created: e.slot,
            creatorSell: 0,
            flow: [],
            entered: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (c === undefined) {
          c = { creator: '', created: e.slot, creatorSell: 0, flow: [], entered: false };
          coins.set(e.mint, c);
        }
        const sol = Number(BigInt(e.sol_amount)) / 1e9;
        c.flow.push({ slot: e.slot, signed: e.is_buy ? sol : -sol, user: e.user });
        if (!e.is_buy && e.user === c.creator) c.creatorSell += sol;
      }
    }

    // Register positions the account now reports (a buy filled since the
    // last batch) and forget ones that are gone.
    for (const [mint] of state.positions) {
      if (!held.has(mint)) {
        const curve = state.curves.get(mint);
        const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        held.set(mint, { entrySlot: slot, entryPrice: p, peakPrice: p });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    const orders: OrderInput[] = [];

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const meta = held.get(mint);
      if (curve === undefined || curve.complete || meta === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (meta.entryPrice <= 0) {
        meta.entryPrice = price;
        meta.peakPrice = price;
      }
      if (price > meta.peakPrice) meta.peakPrice = price;
      const ret = price / meta.entryPrice;
      const sell =
        ret >= 1 + TP ||
        ret <= 1 - SL ||
        (meta.peakPrice / meta.entryPrice >= 1 + TRAIL_ARM &&
          price <= meta.peakPrice * (1 - TRAIL)) ||
        slot - meta.entrySlot >= MAX_HOLD;
      if (sell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
      }
    }

    // ---- entries ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0) {
      interface Cand {
        mint: string;
        net: number;
      }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete || c.entered) continue;
        if (slot - c.created > AGE_MAX) continue;
        const rq = Number(curve.real_quote_reserves) / 1e9;
        if (rq < RQ_MIN) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price / LAUNCH_PRICE < PM_MIN) continue;
        if (c.creatorSell > CREATOR_SELL_MAX) continue;
        // trailing-window flow statistics
        while (c.flow.length > 0 && c.flow[0].slot < slot - WIN) c.flow.shift();
        let buy = 0;
        let sell = 0;
        const buyers = new Set<string>();
        const perUser = new Map<string, number>();
        for (const f of c.flow) {
          if (f.slot < slot - WIN) continue;
          if (f.signed > 0) {
            buy += f.signed;
            buyers.add(f.user);
            perUser.set(f.user, (perUser.get(f.user) ?? 0) + f.signed);
          } else {
            sell += -f.signed;
          }
        }
        if (buy < BUY_MIN || buyers.size < BUYERS_MIN) continue;
        if (buy < BS_RATIO * Math.max(sell, 0.001)) continue;
        let top = 0;
        for (const v of perUser.values()) if (v > top) top = v;
        if (buy > 0 && top / buy > TOP_MAX) continue;
        cands.push({ mint, net: buy - sell });
      }
      cands.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      for (const cand of cands) {
        if (slotsFree <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(cand.mint);
        const target = BigInt(Math.round(SIZE_SOL * 1e9));
        const amount = cap < target ? cap : target;
        if (amount < BigInt(Math.round(MIN_SIZE_SOL * 1e9))) continue;
        if (free < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIP_BPS,
        });
        const c = coins.get(cand.mint);
        if (c) c.entered = true;
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
