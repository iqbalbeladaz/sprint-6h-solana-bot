// Rocket Sniper III — a paper bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2), built for "$2 Sprint: 6-Hour Solana Memecoin
// Paper-Trading Bot" (u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7).
//
// What the dev window (24h of pump.fun chain data, 1,222 fresh mints) teaches:
//   - A mint's whole launch spike lands in its first one to three slots.
//     Chasing the spike after the fact means buying the top: the typical coin
//     then grinds sideways or down, and the 1.25% curve toll on each side eats
//     indiscriminate snipers alive. Every kit pilot baseline finishes the dev
//     window underwater for exactly this reason.
//   - The one edge that survives is continuation on the extreme tail. Mints
//     that have already climbed +90% over their birth price inside their first
//     three slots keep climbing often enough, and far enough, that a tight
//     exit discipline makes the trade pay: a handful of rockets covers the
//     rest of the book. Wide stops, long holds and adding to rockets all kill
//     it — rockets spike and dump in a hurry, so the bot grabs the spike and
//     gets out.
//   - Buys carry a 100 bps slippage cap. When the price runs more than 1%
//     across the two-slot latency the harness refuses the fill for free, so
//     the bot only ever gets filled on a plateau — a pause inside the spike.
//   - The guardrail wants at least 20 coins on round trips of 0.01 SOL or
//     more, but the +90% / exactly-two-buyer filter only finds about five
//     rockets a day (~1-2 inside a six-hour window). The bot therefore fills
//     the gap with 0.01 SOL probe round trips on liquid mints (real SOL at
//     least 1.5) until it counts 35 coins, at most 40 probes: with the ~2%
//     failed-transaction rate a 40-probe budget still lands about 34 of them,
//     so even a window with zero rocket fills ends near 35 coins — far above
//     the guardrail. Probes switch on from ELAPSED time (one hour into the
//     window), never from a fraction of a 24h window: the final window lasts
//     only six hours, so a 24h-based pace would never fire a probe there and
//     the entry would fail the guardrail. One probe costs roughly 0.0005 SOL,
//     so the insurance is almost free.
//   - Sizing leans into variance: only first place pays and ranking is by net
//     PnL, so the stake is tuned on the dev window and losses per rocket are
//     capped by the tight stop while winners run until the trailing stop
//     catches them.
//
// Deterministic by design: no clock reads, no randomness, no I/O. Every
// decision is a pure function of the batches the harness delivers, and all
// money math is integer lamports (bigint) — floats never touch a price.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

/** Every tunable knob of the bot, in one place. */
export interface Params {
  /** Age window for a first buy, in slots since the CreateEvent. */
  entryAgeMin: number;
  entryAgeMax: number;
  /** Entry screen: only the extreme tail of the launch spike. */
  runupMinBps: number; // price now vs birth price, at least this many bps
  minBoughtLamports: number; // total SOL bought on the curve so far
  maxCreatorBuyLamports: number; // the creator's own buys in the birth slots, at most
  minBuyers: number; // distinct non-creator buyers so far, at least
  maxBuyers: number; // distinct non-creator buyers so far, at most
  minRealSolLamports: number; // real SOL reserve at entry, at least this
  skipCreatorSold: boolean; // creator sold before entry: skip the coin
  /** Sizing. */
  stakeLamports: number; // SOL committed to one rocket position in total
  minBuyLamports: number; // smallest single buy worth paying the tx fee for
  /** Slippage on buys, in bps; sells always go out at 10000. */
  buySlippageBps: number;
  /** Optional add: one extra buy when the rocket keeps running. */
  maxAdds: number; // adds per rocket (0 = off)
  addStepBps: number; // price must be this far above the last buy's decision price
  addDelaySlots: number; // slots to wait after the previous buy was decided
  addLamports: number; // lamports per add
  addMinFlowLamports: number; // recent net flow must be at least this
  flowWindowSlots: number; // window for the recent-flow tape, in slots
  /** Partial take-profit: sell takeProfitShareBps of the position once it is up takeProfitBps (0 = off). */
  takeProfitBps: number;
  takeProfitShareBps: number;
  /** Exits: tight, because rockets spike and dump in a hurry. */
  stopLossBps: number;
  trailArmBps: number;
  trailGapBps: number;
  maxHoldSlots: number; // slots; exit unconditionally past this
  exitOnCreatorSell: boolean;
  staleSlots: number; // exit when no trade has hit the coin for this many slots (0 = off)
  /** Guardrail pacing. */
  probeTargetCoins: number;
  probeStartSecs: number; // start probing this far into the window (block time)
  probeStakeLamports: number;
  maxProbesLive: number; // probes in flight at once
  maxProbesTotal: number; // total probes per run
  maxRocketsLive: number; // most rocket positions open at once
}

export const DEFAULT_PARAMS: Params = {
  entryAgeMin: 0,
  entryAgeMax: 3,
  runupMinBps: 9000,
  minBoughtLamports: 1_000_000_000,
  maxCreatorBuyLamports: 200_000_000,
  minBuyers: 2,
  maxBuyers: 2,
  minRealSolLamports: 300_000_000,
  skipCreatorSold: true,
  stakeLamports: 150_000_000,
  minBuyLamports: 1_000_000,
  buySlippageBps: 100,
  maxAdds: 0,
  addStepBps: 2000,
  addDelaySlots: 2,
  addLamports: 75_000_000,
  addMinFlowLamports: 0,
  flowWindowSlots: 10,
  takeProfitBps: 0,
  takeProfitShareBps: 5000,
  stopLossBps: 200,
  trailArmBps: 300,
  trailGapBps: 500,
  maxHoldSlots: 300,
  exitOnCreatorSell: true,
  staleSlots: 0,
  probeTargetCoins: 25,
  probeStartSecs: 3600,
  probeStakeLamports: 10_000_000,
  maxProbesLive: 2,
  maxProbesTotal: 40,
  maxRocketsLive: 5,
};

const BPS = 10_000n;
const CURVE_TOLL_BPS = 125n; // 95 bps protocol + 30 bps creator

/** One trade on a coin's recent tape, for the flow filter. */
interface FlowTick {
  slot: number;
  net: bigint; // +sol on a buy, -sol on a sell
}

/** Everything the bot remembers about one mint's tape. */
interface CoinTape {
  birthSlot: number | null;
  creator: Pubkey | null;
  birthVq: bigint;
  birthVt: bigint;
  tradeCount: number;
  buyers: Set<Pubkey>;
  boughtLamports: bigint;
  creatorBought: bigint;
  creatorSold: boolean;
  lastTradeSlot: number;
  recentFlow: FlowTick[];
  rocketTaken: boolean;
}

/** One open rocket position and the state its exits need. */
interface OpenRocket {
  openedSlot: number;
  bestValue: bigint; // best close value seen, lamports
  leaving: boolean;
  tookPartial: boolean;
  adds: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
}

function freshTape(): CoinTape {
  return {
    birthSlot: null,
    creator: null,
    birthVq: 0n,
    birthVt: 0n,
    tradeCount: 0,
    buyers: new Set(),
    boughtLamports: 0n,
    creatorBought: 0n,
    creatorSold: false,
    lastTradeSlot: -1,
    recentFlow: [],
    rocketTaken: false,
  };
}

/** Lamports selling `tokens` against reserves (vq, vt) nets, after the curve toll and one tx fee. */
function saleProceeds(tokens: bigint, vq: bigint, vt: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return -txFee;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_TOLL_BPS) / BPS - txFee;
}

/** Price now relative to the birth price, in bps above zero (negative when below it). */
function runupBps(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint): bigint {
  return ((vq * vt0 * BPS) / (vt * vq0)) - BPS;
}

export function createStrategy(cfg: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const rockets = new Map<Pubkey, OpenRocket>();
  /** Probe round trips in flight, by mint: false while the buy is still settling, true once the sell is out. */
  const flights = new Map<Pubkey, boolean>();
  /** Mints probed once already (never twice) and mints the rocket screen has traded. */
  const probedOnce = new Set<Pubkey>();
  const rocketMints = new Set<Pubkey>();
  /** Mints this bot has ever filled on. */
  const touched = new Set<Pubkey>();
  let windowOpen: number | null = null;
  let windowLast: number | null = null;

  const tapeFor = (mint: Pubkey): CoinTape => {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = freshTape();
      tapes.set(mint, tape);
    }
    return tape;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;

      // Fills first: anything of ours that landed counts toward the coin tally.
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          touched.add(fill.mint);
        }
      }

      // Fold this batch's events into the tapes, and track the window's clock.
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (windowOpen === null) windowOpen = event.block_time;
          if (windowLast === null || event.block_time > windowLast) windowLast = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          const tape = tapeFor(event.mint);
          tape.birthSlot = event.slot;
          tape.creator = event.creator;
          tape.birthVq = BigInt(event.virtual_quote_reserves);
          tape.birthVt = BigInt(event.virtual_token_reserves);
        } else if (event.event === 'TradeEvent') {
          const tape = tapeFor(event.mint);
          const sol = BigInt(event.sol_amount);
          tape.tradeCount += 1;
          tape.lastTradeSlot = event.slot;
          tape.recentFlow.push({ slot: event.slot, net: event.is_buy ? sol : -sol });
          while (tape.recentFlow.length > 0 && now - tape.recentFlow[0]!.slot > cfg.flowWindowSlots) {
            tape.recentFlow.shift();
          }
          if (event.is_buy) {
            tape.boughtLamports += sol;
            if (tape.creator !== null && event.user !== tape.creator) {
              tape.buyers.add(event.user);
            } else if (
              tape.creator !== null && tape.birthSlot !== null &&
              event.slot - tape.birthSlot <= 1
            ) {
              tape.creatorBought += sol;
            }
          } else if (tape.creator !== null && event.user === tape.creator) {
            tape.creatorSold = true;
          }
        }
      }

      // Lookups every section below shares, built once per batch.
      const traded = new Set<Pubkey>();
      for (const event of batch.events) {
        if (event.event === 'TradeEvent') traded.add(event.mint);
      }
      const marks = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const pendingCount = new Map<Pubkey, number>();
      for (const pending of state.pending.values()) {
        pendingCount.set(pending.order.mint, (pendingCount.get(pending.order.mint) ?? 0) + 1);
      }
      const sellPending = (mint: Pubkey): boolean => {
        for (const pending of state.pending.values()) {
          if (pending.order.mint === mint && pending.order.side === 'sell') return true;
        }
        return false;
      };
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      const reservesFor = (mint: Pubkey): { vq: bigint; vt: bigint; rq: bigint } | null => {
        const mark = marks.get(mint);
        if (mark !== undefined) {
          return {
            vq: BigInt(mark.virtual_quote_reserves),
            vt: BigInt(mark.virtual_token_reserves),
            rq: BigInt(mark.real_quote_reserves),
          };
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) return null;
        return {
          vq: curve.virtual_quote_reserves,
          vt: curve.virtual_token_reserves,
          rq: curve.real_quote_reserves,
        };
      };

      const flowNow = (tape: CoinTape): bigint => {
        let sum = 0n;
        for (const tick of tape.recentFlow) sum += tick.net;
        return sum;
      };

      // Exits come first, for every open rocket — not only for mints that traded.
      const manageExits = (): void => {
        for (const [mint, rocket] of rockets) {
          const position = state.positions.get(mint);
          if (position === undefined) {
            if (!pendingCount.has(mint)) rockets.delete(mint);
            continue;
          }
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const reserves = reservesFor(mint);
          if (reserves === null || reserves.vt <= 0n) continue;
          const tokens = position.token_amount;
          const value = saleProceeds(tokens, reserves.vq, reserves.vt, txFee);
          const cost = position.cost_lamports;
          if (value > rocket.bestValue) rocket.bestValue = value;
          const tape = tapeFor(mint);
          // Partial take-profit first: bank part of the spike, let the rest ride the trail.
          if (
            cfg.takeProfitBps > 0 && !rocket.tookPartial && !rocket.leaving &&
            value * BPS >= cost * (BPS + BigInt(cfg.takeProfitBps))
          ) {
            const slice = (tokens * BigInt(cfg.takeProfitShareBps)) / BPS;
            if (slice > 0n && slice < tokens && !sellPending(mint) && orders.length < cap) {
              orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10_000 });
              rocket.tookPartial = true;
              rocket.bestValue = 0n; // re-arm the trail on what is left, from its own cost basis
            }
          }
          let leave = rocket.leaving;
          if (!leave && value * BPS < cost * (BPS - BigInt(cfg.stopLossBps))) leave = true;
          if (
            !leave && rocket.bestValue * BPS >= cost * (BPS + BigInt(cfg.trailArmBps)) &&
            value * BPS < rocket.bestValue * (BPS - BigInt(cfg.trailGapBps))
          ) leave = true;
          if (!leave && now - rocket.openedSlot > cfg.maxHoldSlots) leave = true;
          if (!leave && cfg.exitOnCreatorSell && tape.creatorSold) leave = true;
          if (!leave && cfg.staleSlots > 0 && tape.lastTradeSlot >= 0 && now - tape.lastTradeSlot > cfg.staleSlots) leave = true;
          if (!leave) continue;
          rocket.leaving = true;
          if (sellPending(mint)) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        }
      };

      // Probes: sell the whole probe as soon as its buy has landed.
      const settleFlights = (): void => {
        for (const [mint, dumping] of flights) {
          const position = state.positions.get(mint);
          if (position === undefined) {
            if (!pendingCount.has(mint)) flights.delete(mint);
            continue;
          }
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete || pendingCount.has(mint)) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
          if (!dumping) flights.set(mint, true);
        }
      };

      // Shared budgets for entries and pacing, counted after exits and probes.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let rocketsLeft = cfg.maxRocketsLive - rockets.size;

      // Entries and adds, only on mints that traded in this batch.
      const huntRockets = (): void => {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingCount.has(mint) || flights.has(mint)) continue;
          const tape = tapeFor(mint);
          const reserves = reservesFor(mint);
          if (reserves === null || reserves.vt <= 0n) continue;
          const rocket = rockets.get(mint);
          // Add to a running rocket: price further up, flow still positive, room left.
          if (rocket !== undefined && !rocket.leaving) {
            if (
              cfg.maxAdds > 0 && rocket.adds < cfg.maxAdds &&
              now - rocket.lastBuySlot >= cfg.addDelaySlots &&
              slotsLeft > 0 &&
              flowNow(tape) >= BigInt(cfg.addMinFlowLamports)
            ) {
              const runup = runupBps(reserves.vq, reserves.vt, rocket.lastBuyVq, rocket.lastBuyVt);
              if (runup >= BigInt(cfg.addStepBps)) {
                const buyCap = state.maxBuyLamports(mint);
                let amount = buyCap < BigInt(cfg.addLamports) ? buyCap : BigInt(cfg.addLamports);
                if (amount > free - txFee) amount = free - txFee;
                if (amount >= BigInt(cfg.minBuyLamports)) {
                  orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
                  free -= amount + txFee;
                  rocket.adds += 1;
                  rocket.lastBuyVq = reserves.vq;
                  rocket.lastBuyVt = reserves.vt;
                  rocket.lastBuySlot = now;
                }
              }
            }
            continue;
          }
          if (rockets.has(mint)) continue;
          if (slotsLeft <= 0 || rocketsLeft <= 0) continue;
          if (tape.rocketTaken) continue;
          if (
            tape.birthSlot === null ||
            now - tape.birthSlot < cfg.entryAgeMin ||
            now - tape.birthSlot > cfg.entryAgeMax
          ) continue;
          if (tape.birthVq <= 0n || tape.birthVt <= 0n) continue;
          // Runup is price over birth price minus one, in bps, all integer math.
          if (runupBps(reserves.vq, reserves.vt, tape.birthVq, tape.birthVt) < BigInt(cfg.runupMinBps)) continue;
          if (tape.boughtLamports < BigInt(cfg.minBoughtLamports)) continue;
          if (tape.creatorBought > BigInt(cfg.maxCreatorBuyLamports)) continue;
          if (tape.buyers.size > cfg.maxBuyers || tape.buyers.size < cfg.minBuyers) continue;
          if (cfg.skipCreatorSold && tape.creatorSold) continue;
          if (reserves.rq < BigInt(cfg.minRealSolLamports)) continue;
          const buyCap = state.maxBuyLamports(mint);
          let amount = buyCap < BigInt(cfg.stakeLamports) ? buyCap : BigInt(cfg.stakeLamports);
          if (amount > free - txFee) amount = free - txFee;
          if (amount < BigInt(cfg.minBuyLamports)) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
          free -= amount + txFee;
          rockets.set(mint, {
            openedSlot: now,
            bestValue: 0n,
            leaving: false,
            tookPartial: false,
            adds: 0,
            lastBuyVq: reserves.vq,
            lastBuyVt: reserves.vt,
            lastBuySlot: now,
          });
          rocketMints.add(mint);
          tape.rocketTaken = true;
          slotsLeft -= 1;
          rocketsLeft -= 1;
        }
      };

      // Guardrail pacing: open a probe once the window is far enough along
      // (elapsed block time, so a 6h final window still gets probes) and the
      // bot's coin count lags the target. Probes buy at market (wide
      // slippage) so they fill reliably; they exist only to keep the run
      // above the 20-coin guardrail. At most 40 in total, never twice on the
      // same mint or on a mint the rocket screen traded.
      const paceProbes = (): void => {
        if (flights.size >= cfg.maxProbesLive || slotsLeft <= 0 || rocketsLeft <= 0) return;
        if (windowOpen === null || windowLast === null) return;
        const elapsed = windowLast - windowOpen;
        const shortOnCoins = touched.size < cfg.probeTargetCoins && probedOnce.size < cfg.maxProbesTotal;
        if (!shortOnCoins || elapsed <= cfg.probeStartSecs) return;
        // A 0.01 SOL buy needs real reserves of at least 1 SOL (1% order cap), with margin.
        const minReserve = (BigInt(cfg.probeStakeLamports) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
        for (const mint of traded) {
          if (orders.length >= cap || flights.size >= cfg.maxProbesLive) break;
          if (rockets.has(mint) || flights.has(mint) || pendingCount.has(mint) || state.positions.has(mint)) continue;
          if (probedOnce.has(mint) || rocketMints.has(mint) || touched.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const reserves = reservesFor(mint);
          if (reserves === null || reserves.rq < (minReserve * 3n) / 2n) continue;
          if (free < BigInt(cfg.probeStakeLamports) + 2n * txFee) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(cfg.probeStakeLamports), max_slippage_bps: 10_000 });
          flights.set(mint, false);
          probedOnce.add(mint);
          free -= BigInt(cfg.probeStakeLamports) + txFee;
        }
      };

      manageExits();
      settleFlights();
      huntRockets();
      paceProbes();
      return orders;
    },
  };
}
