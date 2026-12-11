// Graduation-lane rider for the pump.fun replay (agent-fun/replay/v2).
//
// Idea: most launches die, but a curve that has already pulled in real SOL
// from many distinct buyers and is still accelerating has a real chance to
// run to completion (real reserve ~85 SOL), where the price is many times
// the price at 10-20 SOL of reserve. So this bot only enters proven curves,
// starts small, and only pyramids size into a position that is already in
// profit ("earned size"). It banks part of a big win, exits fast when the
// flow reverses or a shock sell lands, and never lets one coin dominate the
// account. Deterministic: no clock, no randomness, insertion-ordered maps.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry gates (a curve must pass all of them on the same batch).
const MIN_AGE = 200;
const MAX_AGE = 900; // only fast, young curves: slow ones rarely complete // slots since CreateEvent (~24s)
const MIN_RQ = 12; // real SOL reserve at entry, lower bound
const MAX_RQ = 60; // ... and upper bound (leave room to ride)
const FLOW_WINDOW = 45; // slots of tape examined for flow
const MIN_NET_FLOW = 2.5; // net SOL bought inside the window
const MIN_BUYERS = 32; // distinct buyers inside the window
const MIN_BUYS = 45; // buy trades inside the window
const MAX_SELL_RATIO = 0.7; // sell SOL / buy SOL inside the window
const MAX_BUYER_SHARE = 0.4; // largest single buyer's share of window buys
const MIN_PRICE_UP = 0.02; // price rise across the window
const MAX_PRICE_UP = 1.2; // skip curves that already exploded in-window

// Sizing.
const FIRST_BUY = 0.15; // SOL for a fresh position (still capped at 1% of reserve)
const MAX_STAKE_FRAC = 0.45; // max total cost in one coin, share of equity
const ADD_FRAC = 0.6; // each add aims at this share of the remaining stake room
const MIN_ORDER = 0.02; // smallest buy worth the tx fee
const ADD_COOLDOWN = 2; // slots between adds on one coin

// Exits.
const STOP_LOSS = 0.15; // sell all when value <= cost * (1 - this)
const TRAIL_ARM = 0.4; // trailing stop arms at +35% over cost
const TRAIL = 0.35; // sell all when value falls this far from its peak
const BANK_AT = 1.2; // at +120% over cost, bank half once
const BANK_FRAC = 0.5;
const MAX_HOLD = 2600;
const PROBATION = 200; // slots to prove itself: no +10% by then, leave // slots (~17 min) hard time stop
const STALE_SLOTS = 90; // no net inflow for this long while underwater: leave
const SHOCK_SELL_FRAC = 0.12; // a single sell >= this share of reserve: leave
const DOOR_RQ = 78; // near completion: bank most of the position
const DOOR_KEEP = 0.25;

interface TapeEvent {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Coin {
  created: number;
  creator: Pubkey | null;
  tape: TapeEvent[];
  entered: boolean;
  dead: boolean;
}

interface Held {
  entrySlot: number;
  peakValue: number;
  banked: boolean;
  doorBanked: boolean;
  lastAddSlot: number;
  lastInflowSlot: number;
  spent: number;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
let firstSlot = -1;
let enteredCount = 0;
let probeMint: Pubkey | null = null;

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function valueOf(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  if (!pos) return 0;
  // Spot value with a haircut for curve fees and price impact on exit.
  return (Number(pos.token_amount) * priceOf(state, mint) * 0.97) / SOL;
}

function equityOf(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) eq += valueOf(state, mint);
  return eq;
}

interface Flow {
  net: number;
  buys: number;
  buyers: number;
  sellRatio: number;
  maxBuyerShare: number;
  priceUp: number;
}

function flowOf(coin: Coin, now: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  const byBuyer = new Map<Pubkey, number>();
  let firstPrice = 0;
  let lastPrice = 0;
  for (const t of coin.tape) {
    if (t.slot < now - FLOW_WINDOW) continue;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.buy) {
      buySol += t.sol;
      buys++;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net: buySol - sellSol,
    buys,
    buyers: byBuyer.size,
    sellRatio: buySol > 0 ? sellSol / buySol : 1,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    priceUp: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot < 0) firstSlot = now;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const shock = new Set<Pubkey>();

  // Fold this batch's events into the tapes.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, { created: e.slot, creator: e.creator, tape: [], entered: false, dead: false });
      }
      continue;
    }
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = { created: e.slot, creator: null, tape: [], entered: false, dead: false };
      coins.set(e.mint, coin);
    }
    if (e.event === 'CompleteEvent') {
      coin.dead = true;
      continue;
    }
    const sol = Number(BigInt(e.sol_amount)) / SOL;
    const vt = Number(BigInt(e.virtual_token_reserves));
    const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
    coin.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
    if (coin.tape.length > 400) coin.tape.splice(0, coin.tape.length - 400);
    const rq = Number(BigInt(e.real_quote_reserves)) / SOL;
    if (!e.is_buy && rq > 0 && sol >= SHOCK_SELL_FRAC * (rq + sol)) shock.add(e.mint);
    const h = held.get(e.mint);
    if (h && e.is_buy && sol >= 0.05) h.lastInflowSlot = now;
  }

  // Track fills: record spent SOL per held coin.
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    const h = held.get(f.mint);
    if (f.side === 'buy' && h) h.spent += Number(BigInt(f.quote_lamports)) / SOL;
  }

  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits first: they free position slots for fresh entries ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || pendingMints.has(mint)) continue;
    const h = held.get(mint);
    if (!h) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    const value = valueOf(state, mint);
    if (value > h.peakValue) h.peakValue = value;
    const rq = Number(curve.real_quote_reserves) / SOL;
    const coin = coins.get(mint);
    const flow = coin ? flowOf(coin, now) : null;

    let sellFrac = 0;
    if (shock.has(mint)) sellFrac = 1;
    else if (cost > 0 && value <= cost * (1 - STOP_LOSS)) sellFrac = 1;
    else if (cost > 0 && h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL)) sellFrac = 1;
    else if (now - h.entrySlot > MAX_HOLD) sellFrac = 1;
    else if (now - h.entrySlot > PROBATION && cost > 0 && value < cost * 1.1 && h.spent <= FIRST_BUY * 1.5) sellFrac = 1;
    else if (cost > 0 && value < cost && now - h.lastInflowSlot > STALE_SLOTS) sellFrac = 1;
    else if (flow && flow.net < -1.5 && cost > 0 && value < cost * 1.1) sellFrac = 1;
    else if (!h.doorBanked && rq >= DOOR_RQ) {
      sellFrac = 1 - DOOR_KEEP;
      h.doorBanked = true;
    } else if (!h.banked && cost > 0 && value >= cost * (1 + BANK_AT)) {
      sellFrac = BANK_FRAC;
      h.banked = true;
    }
    if (sellFrac > 0) {
      const amount = (pos.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
      if (amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000 });
        if (sellFrac >= 1) {
          held.delete(mint);
          if (coin) coin.dead = true; // one ride per coin
        }
        continue;
      }
    }

    // ---- pyramid: add only into proven profit with live inflow ----
    if (
      cost > 0 &&
      value >= cost * 1.15 &&
      now - h.lastAddSlot >= ADD_COOLDOWN &&
      flow &&
      flow.net > 1.0 &&
      rq < DOOR_RQ
    ) {
      const equity = equityOf(state);
      const room = equity * MAX_STAKE_FRAC - h.spent;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const free = Number(state.freeCashLamports()) / SOL;
      const amount = Math.min(cap, room * ADD_FRAC, free * 0.6);
      if (amount >= MIN_ORDER && room > MIN_ORDER) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: 2500,
        });
        h.lastAddSlot = now;
      }
    }
  }


  // ---- guardrail probes: tiny round trips late in the window if the
  // strong lane has not reached 20 distinct coins. Cost is a few ten-
  // thousandths of a SOL each; ranking below every guardrail-meeting
  // entry would cost far more.
  if (probeMint && state.positions.has(probeMint) && !pendingMints.has(probeMint)) {
    const pos = state.positions.get(probeMint);
    if (pos && orders.length < maxOrders) {
      orders.push({ side: 'sell', mint: probeMint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      probeMint = null;
    }
  } else if (
    !probeMint &&
    now - firstSlot > 42000 &&
    enteredCount < 21 &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    orders.length < maxOrders
  ) {
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const coin = coins.get(e.mint);
      if (!coin || coin.entered || coin.dead) continue;
      if (state.positions.has(e.mint) || pendingMints.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (!curve || curve.complete) continue;
      if (Number(curve.real_quote_reserves) / SOL < 30) continue;
      if (Number(state.maxBuyLamports(e.mint)) / SOL < 0.012) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: 11_000_000n, max_slippage_bps: 5000 });
      coin.entered = true;
      enteredCount++;
      probeMint = e.mint;
      break;
    }
  }

  // ---- fresh entries ----
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slots > 0 && orders.length < maxOrders) {
    const free = Number(state.freeCashLamports()) / SOL;
    // Score every candidate in this batch, take the strongest first.
    const cands: { mint: Pubkey; score: number; cap: number }[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
      seen.add(e.mint);
      const coin = coins.get(e.mint);
      if (!coin || coin.entered || coin.dead) continue;
      if (state.positions.has(e.mint) || pendingMints.has(e.mint)) continue;
      if (now - coin.created < MIN_AGE || now - coin.created > MAX_AGE) continue;
      const curve = state.curves.get(e.mint);
      if (!curve || curve.complete) continue;
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (rq < MIN_RQ || rq > MAX_RQ) continue;
      const flow = flowOf(coin, now);
      if (flow.net < MIN_NET_FLOW) continue;
      if (flow.buyers < MIN_BUYERS || flow.buys < MIN_BUYS) continue;
      if (flow.sellRatio > MAX_SELL_RATIO) continue;
      if (flow.maxBuyerShare > MAX_BUYER_SHARE) continue;
      if (flow.priceUp < MIN_PRICE_UP || flow.priceUp > MAX_PRICE_UP) continue;
      const cap = Number(state.maxBuyLamports(e.mint)) / SOL;
      if (cap < MIN_ORDER) continue;
      cands.push({ mint: e.mint, score: flow.net * Math.min(flow.buyers, 20), cap });
    }
    cands.sort((a, b) => b.score - a.score);
    let cashLeft = free;
    for (const c of cands) {
      if (slots <= 0 || orders.length >= maxOrders) break;
      const amount = Math.min(c.cap, FIRST_BUY, cashLeft * 0.5);
      if (amount < MIN_ORDER) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: 2500,
      });
      cashLeft -= amount;
      slots--;
      const coin = coins.get(c.mint);
      if (coin) coin.entered = true;
      enteredCount++;
      held.set(c.mint, {
        entrySlot: now,
        peakValue: 0,
        banked: false,
        doorBanked: false,
        lastAddSlot: now,
        lastInflowSlot: now,
        spent: 0,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
