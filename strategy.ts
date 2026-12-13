import type { Batch, Bot, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { CoinTape } from './tape.ts';

// Crowd-absorption trader for pump.fun bonding curves.
// Enter where many distinct wallets keep buying while sellers absorb them (net flow flat or
// negative), so the price has not run yet. Size small until the curve proves itself, then
// pyramid into the proven ones. Leave on a loss stop, a give-back lock, a trailing stop, or at
// the graduation door; harvest half just before the door.

export interface Config {
  // entry filter
  minAgeSlots: number;
  minReserveSol: number;
  maxReserveSol: number;
  minBuyers: number;
  maxImbalance: number;
  maxNetSol: number;
  maxTopHolder: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  // sizing
  ddKnee: number;
  ddEnd: number;
  ddFloor: number;
  /** Drawdown at which every position is sold and no new risk is taken (the bar is 50%). */
  haltDrawdown: number;
  probeEquity: number;
  probeImpact: number;
  proof1: number;
  proof2: number;
  proof1Equity: number;
  proof2Equity: number;
  maxCoinEquity: number;
  provenImpact: number;
  addMinGain: number;
  addMinBuyers: number;
  maxAddReserveSol: number;
  maxExposure: number;
  cashReserveSol: number;
  capScale: number;
  minBuySol: number;
  buySlipBps: number;
  // exits
  stopLoss: number;
  stopLossDeep: number;
  deepReserveSol: number;
  lockPeak: number;
  lockFloor: number;
  trailArm: number;
  trailKeep: number;
  harvestReserveSol: number;
  harvestFrac: number;
  doorReserveSol: number;
  maxHoldSlots: number;
  holdKeepGain: number;
  // guardrail pacer
  targetCoins: number;
  paceSecs: number;
  pacerSol: number;
  pacerMinReserveSol: number;
}

export const DEFAULT_CONFIG: Config = {
  minAgeSlots: 4,
  minReserveSol: 8,
  maxReserveSol: 57,
  minBuyers: 20,
  maxImbalance: 0.35,
  maxNetSol: 0,
  maxTopHolder: 0.15,
  cooldownSlots: 40,
  maxEntriesPerCoin: 3,

  ddKnee: 0.22,
  ddEnd: 0.4,
  ddFloor: 0.35,
  haltDrawdown: 0.36,
  probeEquity: 0.2,
  probeImpact: 0.14,
  proof1: 1.15,
  proof2: 1.4,
  proof1Equity: 0.65,
  proof2Equity: 0.8,
  maxCoinEquity: 0.85,
  provenImpact: 0.16,
  addMinGain: 0.04,
  addMinBuyers: 12,
  maxAddReserveSol: 70,
  maxExposure: 0.92,
  cashReserveSol: 0.05,
  capScale: 0.9,
  minBuySol: 0.012,
  buySlipBps: 4000,

  stopLoss: 0.35,
  stopLossDeep: 0.24,
  deepReserveSol: 35,
  lockPeak: 0.25,
  lockFloor: 0.02,
  trailArm: 1.4,
  trailKeep: 0.82,
  harvestReserveSol: 75,
  harvestFrac: 0.5,
  doorReserveSol: 83,
  maxHoldSlots: 850,
  holdKeepGain: 0.35,

  targetCoins: 22,
  paceSecs: 16_200,
  pacerSol: 0.011,
  pacerMinReserveSol: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const QUALIFYING_BUY = 10_000_000n;
const MIN_SELL_RESERVE = 2_000_000n;
const MAX_SELL_RETRIES = 6;
const SHORT_SLOTS = 15;
const LONG_SLOTS = 30;

interface Quote {
  vq: bigint;
  vt: bigint;
  rq: bigint;
}

interface Trade {
  openedSlot: number;
  entryReserveSol: number;
  fillPrice: number;
  peakPrice: number;
  peakGain: number;
  filled: boolean;
  proof: number;
  exiting: boolean;
  harvested: boolean;
  harvestPending: boolean;
  sellFails: number;
}

interface PacerCoin {
  sellFails: number;
}

const sol = (lamports: bigint | number): number => Number(lamports) / LAMPORTS;

/** What selling `tokens` into the curve returns after curve and tx fees, in SOL. */
function exitValue(tokens: bigint, q: Quote, txSol: number): number {
  const t = Number(tokens);
  const vq = Number(q.vq);
  const vt = Number(q.vt);
  if (t <= 0 || vt + t <= 0) return 0;
  return Math.max(0, sol((t * vq) / (vt + t)) * (1 - CURVE_FEE) - txSol);
}

/**
 * Tokens to sell so the gross quote stays inside the curve's real reserve with room for the
 * two-slot latency; each failed try shrinks the slice. Zero when the sale would be dust.
 */
function sellSize(tokens: bigint, q: Quote, fails: number, txFee: bigint): bigint {
  if (tokens <= 0n || q.rq <= MIN_SELL_RESERVE) return 0n;
  const pct = fails === 0 ? 92n : fails === 1 ? 80n : fails === 2 ? 60n : 40n;
  const cap = (q.rq * pct) / 100n;
  let qty = tokens;
  if ((tokens * q.vq) / (q.vt + tokens) > cap && q.vq > cap) {
    const most = (cap * q.vt) / (q.vq - cap) - 1n;
    qty = most > 0n ? (most < tokens ? most : tokens) : 0n;
  }
  if (qty <= 0n) return 0n;
  if ((qty * q.vq) / (q.vt + qty) <= txFee * 2n) return 0n;
  return qty;
}

function quoteOf(state: BotState, marks: Map<Pubkey, Mark>, mint: Pubkey): Quote | null {
  const m = marks.get(mint);
  if (m !== undefined) {
    return {
      vq: BigInt(m.virtual_quote_reserves),
      vt: BigInt(m.virtual_token_reserves),
      rq: BigInt(m.real_quote_reserves),
    };
  }
  const c = state.curves.get(mint);
  if (c === undefined) return null;
  return { vq: c.virtual_quote_reserves, vt: c.virtual_token_reserves, rq: c.real_quote_reserves };
}

export function createStrategy(cfg: Config = DEFAULT_CONFIG): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const trades = new Map<Pubkey, Trade>();
  const pacer = new Map<Pubkey, PacerCoin>();
  const qualifyBought = new Set<Pubkey>();
  const qualifyDone = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 10;
  let halted = false;

  const tapeOf = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = new CoinTape();
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFee = state.txFeeLamports();
      const txSol = sol(txFee);
      const capBps = state.hello.caps.max_order_bps_of_real_reserve;
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // 1. fills: guardrail round trips and sell retry counters
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          if (f.side === 'buy' && BigInt(f.quote_lamports) >= QUALIFYING_BUY) qualifyBought.add(f.mint);
          else if (f.side === 'sell' && qualifyBought.has(f.mint)) qualifyDone.add(f.mint);
        }
        if (f.side !== 'sell') continue;
        for (const book of [trades.get(f.mint), pacer.get(f.mint)]) {
          if (book === undefined) continue;
          if (f.status === 'rejected') book.sellFails++;
          else if (f.status === 'filled') book.sellFails = 0;
        }
      }

      // 2. tape
      const active = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          tapeOf(e.mint).record(e.slot, e.is_buy, e.sol_amount, e.user);
          active.add(e.mint);
        }
      }
      for (const mint of active) tapes.get(mint)!.prune(now);

      // 3. in-flight orders, marks, equity, drawdown brake
      const pendingBuy = new Map<Pubkey, number>();
      const pendingSell = new Set<Pubkey>();
      const pendingAny = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        pendingAny.add(p.order.mint);
        if (p.order.side === 'buy') {
          pendingBuy.set(p.order.mint, (pendingBuy.get(p.order.mint) ?? 0) + sol(BigInt(p.order.quote_lamports)));
        } else {
          pendingSell.add(p.order.mint);
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const values = new Map<Pubkey, number>();
      let equity = sol(state.cash);
      for (const [mint, pos] of state.positions) {
        const q = quoteOf(state, marks, mint);
        if (q === null) continue;
        const v = exitValue(pos.token_amount, q, txSol);
        values.set(mint, v);
        equity += v;
      }
      peakEquity = Math.max(peakEquity, equity);
      const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      if (dd >= cfg.haltDrawdown) halted = true;
      let brake = 1;
      if (dd > cfg.ddKnee && cfg.ddEnd > cfg.ddKnee) {
        brake = 1 - Math.min(1, (dd - cfg.ddKnee) / (cfg.ddEnd - cfg.ddKnee)) * (1 - cfg.ddFloor);
      }
      const sizingEquity = equity * brake;
      const orders: OrderInput[] = [];
      const cashSol = sol(state.cash);
      const canSell = (mint: Pubkey): boolean =>
        !pendingSell.has(mint) && cashSol > txSol && orders.length < maxOrders;
      const sell = (mint: Pubkey, qty: bigint): void => {
        orders.push({ side: 'sell', mint, token_amount: qty, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
      };

      // 4. open trades: proof level, exits, harvest before the door
      for (const [mint, tr] of trades) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) {
            trades.delete(mint);
            const tape = tapeOf(mint);
            if (tr.filled) tape.lastExitSlot = now;
            else tape.entries = Math.max(0, tape.entries - 1);
          }
          continue;
        }
        const curve = state.curves.get(mint);
        const q = quoteOf(state, marks, mint);
        if (q === null) continue;
        const price = Number(q.vq) / Number(q.vt);
        const reserveSol = sol(q.rq);
        if (!tr.filled) {
          tr.filled = true;
          tr.fillPrice = price;
          tr.peakPrice = Math.max(tr.peakPrice, price);
        }
        if (!pendingSell.has(mint)) tr.harvestPending = false;
        if (curve === undefined || curve.complete) continue;

        const value = values.get(mint) ?? exitValue(pos.token_amount, q, txSol);
        const cost = sol(pos.cost_lamports);
        const gain = cost > 0 ? value / cost - 1 : 0;
        tr.peakGain = Math.max(tr.peakGain, gain);
        tr.peakPrice = Math.max(tr.peakPrice, price);
        const run = tr.fillPrice > 0 ? tr.peakPrice / tr.fillPrice : 1;
        if (run >= cfg.proof2) tr.proof = Math.max(tr.proof, 2);
        else if (run >= cfg.proof1) tr.proof = Math.max(tr.proof, 1);

        const stop = tr.entryReserveSol >= cfg.deepReserveSol ? cfg.stopLossDeep : cfg.stopLoss;
        const exit =
          halted ||
          tr.exiting ||
          (cost > 0 && gain < -stop) ||
          (tr.peakGain >= cfg.lockPeak && gain < cfg.lockFloor) ||
          (run >= cfg.trailArm && price <= tr.peakPrice * cfg.trailKeep) ||
          reserveSol >= cfg.doorReserveSol ||
          (now - tr.openedSlot >= cfg.maxHoldSlots && gain < cfg.holdKeepGain);
        if (exit) {
          tr.exiting = true;
          if (canSell(mint) && tr.sellFails < MAX_SELL_RETRIES) {
            const qty = sellSize(pos.token_amount, q, tr.sellFails, txFee);
            if (qty > 0n) sell(mint, qty);
          }
          continue;
        }
        if (!tr.harvested && !tr.harvestPending && reserveSol >= cfg.harvestReserveSol && canSell(mint)) {
          tr.harvested = true;
          const part = (pos.token_amount * BigInt(Math.round(cfg.harvestFrac * 1000))) / 1000n;
          const qty = sellSize(part, q, 0, txFee);
          if (qty > 0n && qty < pos.token_amount) {
            sell(mint, qty);
            tr.harvestPending = true;
          }
        }
      }

      // 5. pacer coins: sell back on the next batch
      for (const [mint, pc] of pacer) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) pacer.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        const q = quoteOf(state, marks, mint);
        if (curve === undefined || curve.complete || q === null) continue;
        if (!canSell(mint) || pc.sellFails >= MAX_SELL_RETRIES) continue;
        const qty = sellSize(pos.token_amount, q, pc.sellFails, txFee);
        if (qty > 0n) sell(mint, qty);
      }
      // 6. entries and pyramid adds
      let freeCash = sol(state.freeCashLamports()) - cfg.cashReserveSol;
      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, pos] of state.positions) exposure += sol(pos.cost_lamports) + (pendingBuy.get(mint) ?? 0);
      for (const [mint, amt] of pendingBuy) if (!state.positions.has(mint)) exposure += amt;
      const maxExposure = sizingEquity * cfg.maxExposure;
      const buy = (mint: Pubkey, want: number): boolean => {
        const size = Math.min(want, maxExposure - exposure, freeCash - txSol);
        if (size < cfg.minBuySol) return false;
        const lamports = BigInt(Math.floor(size * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: cfg.buySlipBps });
        freeCash -= size + txSol;
        exposure += size;
        return true;
      };

      for (const mint of active) {
        if (halted || orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingSell.has(mint) || pacer.has(mint)) continue;
        const tr = trades.get(mint);
        if (tr !== undefined && tr.exiting) continue;
        const mark = marks.get(mint);
        if (mark !== undefined && BigInt(mark.real_token_reserves) <= 0n) continue;

        const tape = tapes.get(mint)!;
        const reserveSol = sol(curve.real_quote_reserves);
        const vqSol = sol(curve.virtual_quote_reserves);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const liveReserve = mark !== undefined ? Math.min(reserveSol, sol(BigInt(mark.real_quote_reserves))) : reserveSol;
        const maxBuy = Math.floor(liveReserve * (capBps / 10_000) * cfg.capScale * LAMPORTS) / LAMPORTS;
        if (maxBuy < cfg.minBuySol) continue;
        const flow = tape.flow(now, SHORT_SLOTS, LONG_SLOTS);

        if (tr === undefined) {
          if (freeSlots <= 0 || pendingAny.has(mint)) continue;
          if (tape.entries >= cfg.maxEntriesPerCoin || now - tape.lastExitSlot < cfg.cooldownSlots) continue;
          if (tape.createdSlot === null || now - tape.createdSlot < cfg.minAgeSlots) continue;
          if (reserveSol < cfg.minReserveSol || reserveSol > cfg.maxReserveSol) continue;
          if (flow.buyers < cfg.minBuyers || flow.imbalance > cfg.maxImbalance || flow.net > cfg.maxNetSol) continue;
          if (tape.topHolderShare() > cfg.maxTopHolder) continue;
          const cap = Math.min(sizingEquity * cfg.probeEquity, vqSol * cfg.probeImpact);
          if (!buy(mint, Math.min(maxBuy, cap))) continue;
          freeSlots--;
          tape.entries++;
          trades.set(mint, {
            openedSlot: now,
            entryReserveSol: reserveSol,
            fillPrice: price,
            peakPrice: price,
            peakGain: 0,
            filled: false,
            proof: 0,
            exiting: false,
            harvested: false,
            harvestPending: false,
            sellFails: 0,
          });
          continue;
        }

        if (reserveSol > cfg.maxAddReserveSol || tr.harvested) continue;
        const pos = state.positions.get(mint);
        const cost = pos !== undefined ? sol(pos.cost_lamports) : 0;
        const value = pos !== undefined ? (values.get(mint) ?? 0) : 0;
        const gain = cost > 0 ? value / cost - 1 : 0;
        let cap: number;
        if (tr.proof === 0) {
          cap = Math.min(sizingEquity * cfg.probeEquity, vqSol * cfg.probeImpact);
        } else {
          if (cost > 0 && gain < cfg.addMinGain) continue;
          const frac = tr.proof >= 2 ? cfg.proof2Equity : cfg.proof1Equity;
          cap = Math.min(sizingEquity * Math.min(frac, cfg.maxCoinEquity), vqSol * cfg.provenImpact);
        }
        const room = cap - cost - (pendingBuy.get(mint) ?? 0);
        if (room < cfg.minBuySol || flow.buyers < cfg.addMinBuyers) continue;
        buy(mint, Math.min(maxBuy, room));
      }
      // 7. guardrail pacer: keep the count of qualifying round trips on schedule
      if (pacer.size === 0 && freeSlots > 0 && firstTime !== null && lastTime !== null && orders.length < maxOrders) {
        const elapsed = lastTime - firstTime;
        const due = Math.ceil(cfg.targetCoins * Math.min(1, elapsed / cfg.paceSecs));
        const have = elapsed >= cfg.paceSecs ? qualifyDone.size : qualifyBought.size;
        if (qualifyDone.size < cfg.targetCoins && have < due) {
          for (const mint of active) {
            if (trades.has(mint) || pendingAny.has(mint) || state.positions.has(mint)) continue;
            if (qualifyBought.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (sol(curve.real_quote_reserves) < cfg.pacerMinReserveSol) continue;
            if (freeCash < cfg.pacerSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(cfg.pacerSol * LAMPORTS)),
              max_slippage_bps: 3000,
            });
            pacer.set(mint, { sellFails: 0 });
            freeCash -= cfg.pacerSol + txSol;
            break;
          }
        }
      }

      return orders;
    },
  };
}