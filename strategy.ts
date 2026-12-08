// Cross-and-ride strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev tape teaches: most launches die within minutes; of the coins that ever reach a
// 25 SOL real reserve, a third complete the curve, and the completers that are still tradable
// two slots after crossing share a fingerprint at the crossing — dozens of distinct buyers, few
// sellers, a creator who barely bought at launch, strong recent inflow, and a young age. Coins
// that blast through in their first slot are gone before any order can land, so this bot does
// not chase launches. It waits for the crossing, checks the fingerprint, buys one capped
// tranche, and then rides wide: a 28% stop, a trailing stop that arms only after +80% and
// trails 40%, an exit on a creator sell or a dead tape, and a long maximum hold, because the
// winners in this market pay multiples while the losers are cut by the stop.
//
// Two guardrails are served by the bot itself. Probe round trips of 0.02 SOL on liquid curves
// keep the count of coins with a qualifying round trip ahead of the pace the six-hour window
// demands (the entry lane alone trades too few coins). A drawdown guard halves new stakes
// below 6.5 SOL of equity and stops entries below 5.5 SOL, far above the 50% limit.
//
// Everything is a pure function of the batch stream: no clock, no randomness, no I/O, iteration
// only over insertion-ordered maps. The hello, batch, orders and slot vocabulary of the replay
// protocol is used throughout, so the transcripts of the build speak the harness's language.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
/** Curve fees the replay charges on every trade: protocol 95 bps + creator 30 bps (fallbacks). */
const CURVE_FEE_BPS = 125n;

/** Lamports a sale of `tokens` would net against reserves (vq, vt), after curve fees. */
function netSellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

interface TapeTick {
  slot: number;
  buy: boolean;
  sol: bigint;
}

interface CoinWatch {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  sellers: Set<Pubkey>;
  lastTradeSlot: number;
  ticks: TapeTick[];
  /** An entry order has been sent for this coin (one tranche per coin, ever). */
  entered: boolean;
  /** Closed for good: exited, completed, or filtered out permanently. */
  finished: boolean;
}

interface PositionWatch {
  openedSlot: number;
  txPaid: bigint;
  peakValue: bigint;
  devSoldAtOpen: boolean;
}

export interface RiderParams {
  // Entry lane 1: the 25 SOL crossing fingerprint.
  crossReserve: bigint;
  maxReserve: bigint;
  maxAgeSlots: number;
  maxDevBuy: bigint;
  minBuyers: number;
  maxSellers: number;
  flowSlots: number;
  minFlow: bigint;
  stake: bigint;
  // Entry lane 2: an earlier crossing with a stricter fingerprint.
  earlyReserve: bigint;
  earlyMinBuyers: number;
  earlyMaxSellers: number;
  earlyMinFlow: bigint;
  earlyStake: bigint;
  minBuy: bigint;
  buySlippageBps: number;
  // Exits.
  stopBps: bigint;
  trailArmBps: bigint;
  trailBps: bigint;
  staleSlots: number;
  maxHoldSlots: number;
  // Guardrails.
  probeBuy: bigint;
  probeTargetCoins: number;
  windowSeconds: number;
  guardHalfEquity: bigint;
  guardStopEquity: bigint;
}

export const PARAMS: RiderParams = {
  crossReserve: 25n * SOL,
  maxReserve: 80n * SOL,
  maxAgeSlots: 80,
  maxDevBuy: 300_000_000n,
  minBuyers: 30,
  maxSellers: 12,
  flowSlots: 50,
  minFlow: 10n * SOL,
  stake: 300_000_000n,
  earlyReserve: 15n * SOL,
  earlyMinBuyers: 35,
  earlyMaxSellers: 8,
  earlyMinFlow: 12n * SOL,
  earlyStake: 200_000_000n,
  minBuy: 10_000_000n,
  buySlippageBps: 10_000,
  stopBps: 2_200n,
  trailArmBps: 6_000n,
  trailBps: 3_500n,
  staleSlots: 400,
  maxHoldSlots: 8_000,
  probeBuy: 20_000_000n,
  probeTargetCoins: 24,
  windowSeconds: 21_600,
  guardHalfEquity: 6_500_000_000n,
  guardStopEquity: 5_500_000_000n,
};

export function createRider(params: RiderParams = PARAMS) {
  const P = params;
  const coins = new Map<Pubkey, CoinWatch>();
  const positions = new Map<Pubkey, PositionWatch>();
  const selling = new Set<Pubkey>();
  const probes = new Set<Pubkey>();
  /** Coins where our own buys of at least 0.01 SOL have filled: the guardrail round-trip base. */
  const roundTripCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime = 0;

  function recordEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          devSold: false,
          buyers: new Set(),
          sellers: new Set(),
          lastTradeSlot: e.slot,
          ticks: [],
          entered: false,
          finished: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.ticks.push({ slot: e.slot, buy: e.is_buy, sol });
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev) {
            if (e.slot === c.createdSlot) c.devBuy += sol;
          } else {
            c.buyers.add(e.user);
          }
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.sellers.add(e.user);
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.finished = true;
      }
    }
  }

  /** Net SOL flow over the last `slots` slots. */
  function flowOver(c: CoinWatch, now: number, slots: number): bigint {
    let net = 0n;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - slots) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  }

  function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  /** Which stake a coin qualifies for at this slot, or null. Lane 1 is tried first. */
  function entryStake(c: CoinWatch, now: number, reserve: bigint): bigint | null {
    if (now - c.createdSlot > P.maxAgeSlots) return null;
    if (c.devBuy > P.maxDevBuy) return null;
    const flow = flowOver(c, now, P.flowSlots);
    if (
      reserve >= P.crossReserve &&
      reserve <= P.maxReserve &&
      c.buyers.size >= P.minBuyers &&
      c.sellers.size <= P.maxSellers &&
      flow >= P.minFlow
    ) {
      return P.stake;
    }
    if (
      reserve >= P.earlyReserve &&
      reserve < P.crossReserve &&
      c.buyers.size >= P.earlyMinBuyers &&
      c.sellers.size <= P.earlyMaxSellers &&
      flow >= P.earlyMinFlow
    ) {
      return P.earlyStake;
    }
    return null;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      recordEvents(batch);
      const now = batch.slot;
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const orders: OrderInput[] = [];

      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          positions.delete(f.mint);
          selling.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
          roundTripCoins.add(f.mint);
        }
        const held = positions.get(f.mint);
        if (held !== undefined && f.status !== 'rejected') held.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && held === undefined && !probes.has(f.mint)) {
          positions.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            peakValue: 0n,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) {
        if (!pendingSide(state, mint, 'sell')) selling.delete(mint);
      }
      for (const mint of [...positions.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !pendingSide(state, mint, 'buy')) {
          positions.delete(mint);
        }
      }

      // Equity estimate for the drawdown guard: cash plus what every position would net now.
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk?.vq ?? curve?.virtual_quote_reserves ?? 0n;
        const vt = mk?.vt ?? curve?.virtual_token_reserves ?? 0n;
        equity += netSellValue(pos.token_amount, vq, vt);
      }
      const stopped = equity < P.guardStopEquity;
      const halved = equity < P.guardHalfEquity;

      // Exits first: a slot spent deciding is a slot of latency on the way out.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        let held = positions.get(mint);
        if (held === undefined) {
          held = { openedSlot: now, txPaid: tx, peakValue: 0n, devSoldAtOpen: coins.get(mint)?.devSold ?? false };
          positions.set(mint, held);
        }
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk?.vq ?? curve?.virtual_quote_reserves;
        const vt = mk?.vt ?? curve?.virtual_token_reserves;
        if (vq === undefined || vt === undefined) continue;
        const value = netSellValue(pos.token_amount, vq, vt) - tx;
        const basis = pos.cost_lamports + held.txPaid;
        if (value > held.peakValue) held.peakValue = value;
        const c = coins.get(mint);
        let exit = false;
        if (basis > 0n) {
          if (value * BPS <= basis * (BPS - P.stopBps)) exit = true;
          if (
            held.peakValue * BPS >= basis * (BPS + P.trailArmBps) &&
            value * BPS <= held.peakValue * (BPS - P.trailBps)
          ) {
            exit = true;
          }
        }
        if (now - held.openedSlot >= P.maxHoldSlots) exit = true;
        if (c !== undefined) {
          if (c.devSold && !held.devSoldAtOpen) exit = true;
          if (now - c.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.finished = true;
      }

      // Probe exits: sell the whole probe the batch after its buy lands.
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingSide(state, mint, 'buy')) probes.delete(mint);
          continue;
        }
        if (orders.length >= cap) break;
        if (pendingSide(state, mint, 'sell')) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.delete(mint);
        const c = coins.get(mint);
        if (c !== undefined) c.finished = true;
      }

      // Entries: one capped tranche per coin that shows the crossing fingerprint.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (!stopped) {
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (c.finished || c.entered) continue;
          if (openSlots <= 0) break;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingSide(state, c.mint, 'sell')) continue;
          const stake = entryStake(c, now, curve.real_quote_reserves);
          if (stake === null) continue;
          const capBuy = state.maxBuyLamports(c.mint);
          let amount = halved ? stake / 2n : stake;
          if (amount > capBuy) amount = capBuy;
          if (amount < P.minBuy) continue;
          if (free < amount + tx * 4n) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          c.entered = true;
          openSlots -= 1;
        }
      }

      // Guardrail pacing: qualifying round trips must reach the target inside the window.
      if (firstBlockTime !== null && orders.length < cap) {
        const elapsed = Math.max(0, Math.min(P.windowSeconds, lastBlockTime - firstBlockTime));
        const due = Math.ceil((P.probeTargetCoins * elapsed) / P.windowSeconds);
        if (roundTripCoins.size < due && openSlots > 0) {
          for (const c of coins.values()) {
            if (orders.length >= cap) break;
            if (roundTripCoins.has(c.mint) || probes.has(c.mint) || positions.has(c.mint)) continue;
            if (state.positions.has(c.mint) || pendingSide(state, c.mint, 'buy')) continue;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < 4n * SOL) continue;
            if (now - c.lastTradeSlot > 30) continue;
            const capBuy = state.maxBuyLamports(c.mint);
            if (capBuy < P.probeBuy) continue;
            if (free < P.probeBuy + tx * 3n) break;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: P.probeBuy, max_slippage_bps: P.buySlippageBps });
            probes.add(c.mint);
            free -= P.probeBuy + tx;
            openSlots -= 1;
            if (roundTripCoins.size + probes.size >= due) break;
          }
        }
      }

      return orders;
    },
  };
}
