// Clean Sniper strategy for agent-fun/replay/v2 (pump.fun bonding-curve replay).
//
// Two lanes share one account:
//
//  1. Sniper lane. A launch is only interesting in its first few slots of life. I record the
//     opening tape of every coin — the creator's own buy in the creation slot, how many
//     trades printed, how many distinct outside wallets bought, and whether anyone (above
//     all the creator) has sold. A launch passes when the creator put real money in at
//     creation, a small crowd of outsiders followed, and nobody has dumped yet. Those are
//     the launches whose first seconds are orderly instead of a bundled rug. The bot takes
//     exactly one whole buy (never split into pieces — every extra order pays another fixed
//     tx fee and the replay gives split pieces no better price), sized by the harness cap of
//     1% of the curve's real SOL reserve, then leaves quickly: a hard slot budget, a take
//     profit, a stop loss, and an instant exit the moment the creator sells.
//
//  2. Probe lane. The strict sniper filter fires rarely, and the competition demands round
//     trips of at least 0.01 SOL on at least 20 distinct mints. So on a steady block-time
//     cadence the bot also runs tiny probe round trips: buy exactly 0.01 SOL of the most
//     liquid live curve it has never touched, sell the tokens back as soon as they land.
//     Each probe costs roughly the two curve fees plus two tx fees (~0.0005 SOL) and buys
//     one more qualifying mint — cheap insurance that the guardrail is met even in a quiet
//     final window where few launches pass the sniper filter.
//
// Sharpe thinking: the score is hourly Sharpe over six buckets, so the goal is many small,
// similar, low-variance trips — not one moonshot. Stakes stay small, holds stay short, and
// drawdown stays tiny by construction.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Tuning {
  /** A launch may first be bought while its age (slots since creation) is at most this. */
  entryWindowSlots: number;
  /** Creator's own buy in the creation slot must be at least this many lamports. */
  creatorMinBuyLamports: number;
  /** ...and at most this: an oversized creator buy is usually a bundled launch, not conviction. */
  creatorMaxBuyLamports: number;
  /** Trades that must print on the launch before we buy. */
  minOpeningTrades: number;
  /** Distinct non-creator buyers required before entry, and the most allowed. */
  minOpeningBuyers: number;
  maxOpeningBuyers: number;
  /** Real SOL reserve window (lamports) the curve must sit in at entry. */
  minRealLamports: number;
  maxRealLamports: number;
  /** Target stake per sniper buy; the 1%-of-reserve harness cap may shrink it. */
  stakeLamports: number;
  /** Smallest buy we will send (also the guardrail's minimum round-trip buy). */
  minBuyLamports: number;
  /** Exit once the position is worth this many bps over (tp) or under (sl) its full cost. */
  takeProfitBps: number;
  stopLossBps: number;
  /** Hard holding budget in slots, counted from the buy's fill slot. */
  maxHoldSlots: number;
  /** Probe round-trip size: exactly the guardrail's minimum buy. */
  probeLamports: number;
  /** Block-time seconds between probe buys. */
  probeEverySeconds: number;
  /** A probe target needs at least this much real SOL (so 0.01 SOL fits the 1% cap twice over). */
  probeMinRealLamports: number;
  /** A probe target's last trade must be within this many slots of now. */
  probeFreshSlots: number;
  /** A probe target must be at least this old (slots), so probes never collide with sniping. */
  probeMinAgeSlots: number;
}

export const TUNING: Tuning = {
  entryWindowSlots: 3,
  creatorMinBuyLamports: 1_500_000_000, // 1.5 SOL of creator skin in the game
  creatorMaxBuyLamports: 2_500_000_000, // 2.5 SOL
  minOpeningTrades: 4,
  minOpeningBuyers: 3,
  maxOpeningBuyers: 3,
  minRealLamports: 300_000_000, // 0.3 SOL
  maxRealLamports: 30_000_000_000, // 30 SOL
  stakeLamports: 100_000_000, // 0.1 SOL before the reserve cap
  minBuyLamports: 10_000_000, // 0.01 SOL
  takeProfitBps: 3_000, // +30%
  stopLossBps: 2_500, // -25%
  maxHoldSlots: 10,
  probeLamports: 10_000_000, // 0.01 SOL
  probeEverySeconds: 600,
  probeMinRealLamports: 2_000_000_000, // 2 SOL
  probeFreshSlots: 900,
  probeMinAgeSlots: 60,
};

/** What I remember about one launch from its opening tape. */
interface Launch {
  bornSlot: number;
  creator: Pubkey;
  creatorBuyLamports: bigint;
  tradeCount: number;
  outsideBuyers: Set<Pubkey>;
  outsideSoldLamports: bigint;
  creatorHasSold: boolean;
  lastTradeSlot: number;
  finished: boolean;
  /** The sniper entry window has closed for this launch (it may still serve as a probe). */
  windowClosed: boolean;
  /** We already sent our one sniper buy (or a probe) for this mint: never again. */
  attempted: boolean;
}

/** Bookkeeping for one open position of ours. */
interface OpenTrade {
  filledSlot: number;
  txFeesPaid: bigint;
  isProbe: boolean;
  creatorSoldWhenOpened: boolean;
}

export interface Strategy {
  handleBatch(state: BotState, batch: Batch): OrderInput[];
}

const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30, charged on the way out

/** Lamports a sale of `tokens` into reserves (vq, vt) would return after the curve fee. */
function quoteSale(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function buildStrategy(cfg: Tuning): Strategy {
  const launches = new Map<Pubkey, Launch>();
  const openTrades = new Map<Pubkey, OpenTrade>();
  /** Mints with a sell order in flight, so we never queue a second one. */
  const exitInFlight = new Set<Pubkey>();
  let clockStart: number | null = null;
  let clockNow = 0;
  let lastProbeAt: number | null = null;

  /** Fold this batch's chain events into the launch records and the block-time clock. */
  function absorb(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (clockStart === null) clockStart = ev.block_time;
        if (ev.block_time > clockNow) clockNow = ev.block_time;
      }
      if (ev.event === 'CreateEvent') {
        launches.set(ev.mint, {
          bornSlot: ev.slot,
          creator: ev.creator,
          creatorBuyLamports: 0n,
          tradeCount: 0,
          outsideBuyers: new Set(),
          outsideSoldLamports: 0n,
          creatorHasSold: false,
          lastTradeSlot: ev.slot,
          finished: false,
          windowClosed: false,
          attempted: false,
        });
      } else if (ev.event === 'TradeEvent') {
        const L = launches.get(ev.mint);
        if (L === undefined) continue;
        const sol = BigInt(ev.sol_amount);
        L.tradeCount += 1;
        L.lastTradeSlot = ev.slot;
        const fromCreator = ev.user === L.creator;
        if (ev.is_buy) {
          if (fromCreator) {
            if (ev.slot === L.bornSlot) L.creatorBuyLamports += sol;
          } else {
            L.outsideBuyers.add(ev.user);
          }
        } else if (fromCreator) {
          L.creatorHasSold = true;
        } else {
          L.outsideSoldLamports += sol;
        }
      } else {
        const L = launches.get(ev.mint);
        if (L !== undefined) L.finished = true;
      }
    }
  }

  /** Fold fills in: open a trade record on each filled buy, drop records the harness closed. */
  function absorbFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        openTrades.delete(f.mint);
        exitInFlight.delete(f.mint);
        continue;
      }
      const t = openTrades.get(f.mint);
      if (t !== undefined && f.status !== 'rejected') t.txFeesPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && t === undefined) {
        const L = launches.get(f.mint);
        openTrades.set(f.mint, {
          filledSlot: f.slot,
          txFeesPaid: BigInt(f.tx_fee_lamports),
          isProbe: probeMints.has(f.mint),
          creatorSoldWhenOpened: L?.creatorHasSold ?? false,
        });
      }
      if (f.side === 'sell') exitInFlight.delete(f.mint);
    }
  }

  const probeMints = new Set<Pubkey>();

  function sellPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  function buyPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  /** The launch filter: every condition the opening tape must satisfy for a sniper buy. */
  function launchPasses(L: Launch, realLamports: bigint): boolean {
    if (L.creatorHasSold) return false;
    if (L.creatorBuyLamports < BigInt(cfg.creatorMinBuyLamports)) return false;
    if (L.creatorBuyLamports > BigInt(cfg.creatorMaxBuyLamports)) return false;
    if (L.tradeCount < cfg.minOpeningTrades) return false;
    if (L.outsideBuyers.size < cfg.minOpeningBuyers) return false;
    if (L.outsideBuyers.size > cfg.maxOpeningBuyers) return false;
    if (L.outsideSoldLamports > 0n) return false; // any outside dump before entry kills it
    if (realLamports < BigInt(cfg.minRealLamports)) return false;
    if (realLamports > BigInt(cfg.maxRealLamports)) return false;
    return true;
  }

  /** Pick this moment's probe target: the most liquid fresh curve we have never traded. */
  function pickProbeTarget(state: BotState): Pubkey | null {
    let best: Pubkey | null = null;
    let bestReal = 0n;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || curve.created_slot === null) continue;
      const L = launches.get(mint);
      if (L === undefined || L.attempted) continue;
      if (state.slot - curve.created_slot < cfg.probeMinAgeSlots) continue;
      if (state.slot - L.lastTradeSlot > cfg.probeFreshSlots) continue;
      if (curve.real_quote_reserves < BigInt(cfg.probeMinRealLamports)) continue;
      if (curve.real_quote_reserves > bestReal) {
        bestReal = curve.real_quote_reserves;
        best = mint;
      }
    }
    return best;
  }

  return {
    handleBatch(state, batch) {
      absorb(batch);
      absorbFills(batch);
      // Forget trades whose position is gone and whose exit is no longer in flight.
      for (const mint of [...openTrades.keys()]) {
        if (!state.positions.has(mint) && !exitInFlight.has(mint) && !buyPending(state, mint)) {
          openTrades.delete(mint);
        }
      }

      const out: OrderInput[] = [];
      const room = () => state.hello.caps.max_orders_per_batch - out.length;
      const txFee = state.txFeeLamports();

      // ---- exits first: they free position slots and stop losses from growing ----
      for (const [mint, pos] of state.positions) {
        if (room() <= 0) break;
        if (exitInFlight.has(mint) || sellPending(state, mint)) continue;
        let trade = openTrades.get(mint);
        if (trade === undefined) {
          trade = {
            filledSlot: state.slot,
            txFeesPaid: txFee,
            isProbe: probeMints.has(mint),
            creatorSoldWhenOpened: launches.get(mint)?.creatorHasSold ?? false,
          };
          openTrades.set(mint, trade);
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;

        let leave = trade.isProbe; // probes round-trip immediately by design
        if (!leave) {
          const net = quoteSale(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - txFee;
          const cost = pos.cost_lamports + trade.txFeesPaid;
          if (cost > 0n) {
            if (net * BPS >= cost * (BPS + BigInt(cfg.takeProfitBps))) leave = true;
            if (net * BPS <= cost * (BPS - BigInt(cfg.stopLossBps))) leave = true;
          }
          if (state.slot - trade.filledSlot >= cfg.maxHoldSlots) leave = true;
          const L = launches.get(mint);
          if (L !== undefined && L.creatorHasSold && !trade.creatorSoldWhenOpened) leave = true;
        }
        if (!leave) continue;
        out.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        exitInFlight.add(mint);
        const L = launches.get(mint);
        if (L !== undefined) L.finished = true;
      }

      // ---- sniper entries: one whole buy per qualifying launch, never split ----
      let cashFree = state.freeCashLamports() - txFee * BigInt(out.length);
      for (const [mint, L] of launches) {
        if (room() <= 0) break;
        if (L.attempted || L.finished || L.windowClosed) continue;
        const age = state.slot - L.bornSlot;
        if (age > cfg.entryWindowSlots) {
          L.windowClosed = true; // the opening window has closed for good
          continue;
        }
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (!launchPasses(L, curve.real_quote_reserves)) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(cfg.stakeLamports);
        const amount = want < cap ? want : cap;
        if (amount < BigInt(cfg.minBuyLamports)) continue;
        if (cashFree < amount + txFee * 2n) continue;
        out.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        cashFree -= amount + txFee;
        L.attempted = true;
      }

      // ---- probe lane: one tiny round trip per cadence tick, lowest priority ----
      if (
        room() > 0 &&
        clockStart !== null &&
        (lastProbeAt === null || clockNow - lastProbeAt >= cfg.probeEverySeconds) &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        cashFree >= BigInt(cfg.probeLamports) + txFee * 2n
      ) {
        const target = pickProbeTarget(state);
        if (target !== null) {
          const cap = state.maxBuyLamports(target);
          if (cap >= BigInt(cfg.probeLamports)) {
            out.push({ side: 'buy', mint: target, quote_lamports: BigInt(cfg.probeLamports), max_slippage_bps: 10_000 });
            probeMints.add(target);
            const L = launches.get(target);
            if (L !== undefined) L.attempted = true;
            lastProbeAt = clockNow;
          }
        }
      }

      return out;
    },
  };
}
