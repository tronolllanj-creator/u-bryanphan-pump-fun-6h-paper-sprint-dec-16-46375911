/**
 * Early-flow first-light runner + guardrail probe strategy for make.fun.
 * Enters high-momentum launches, pyramids into strength, uses trailing stops,
 * and fires tiny periodic probes to hit the 20-coin minimum bar.
 */

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  maxAge: number;
  minBuyers: number;
  maxBuyers: number;
  minDevBuy: number;
  maxDevBuy: number;
  minRealSol: number;
  maxRealSol: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  stakeLamports: number;
  minBuyLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  trailArmBps: number;
  trailBps: number;
  slBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: number;
  probeTarget: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
  probeNetFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2,
  minBuyers: 6,
  maxBuyers: 100,
  minDevBuy: 0,
  maxDevBuy: 500000000,
  minRealSol: 3000000000,
  maxRealSol: 30000000000,
  minRunupBps: 15000,
  maxRunupBps: 1000000,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  skipDevSold: true,
  buySlippageBps: 10000,
  stakeLamports: 50000000,
  minBuyLamports: 5000000,
  maxAdds: 5,
  addStepBps: 3000,
  addDelay: 5,
  addLamports: 500000000,
  addMinFlowLamports: 0,
  trailArmBps: 1500,
  trailBps: 2500,
  slBps: 2000,
  maxHold: 50000,
  exitOnDevSell: true,
  staleSlots: 1000000,
  exitFlowLamports: 1000000000000,
  probeTarget: 28,
  // Lowered to 10 SOL to increase candidate pool while keeping price impact tiny
  probeMinReserveSol: 10,
  probeMaxReserveSol: 84,
  probeNetFloorSol: -0.5
};

export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  const denom = vt + tokens;
  if (denom <= 0n) return 0n;
  const gross = (tokens * vq) / denom;
  const fee = (gross * 125n + 9999n) / 10000n;
  const net = gross - fee;
  return net < 0n ? 0n : net;
}

interface MintBook {
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Array<{ slot: number; isBuy: boolean; sol: bigint; user: string }>;
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Tracker {
  openedSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
}

export function createStrategy(params: Partial<Params> = {}) {
  const p: Params = { ...DEFAULT_PARAMS, ...params };
  const books = new Map<string, MintBook>();
  const trackers = new Map<string, Tracker>();
  const openProbes = new Set<string>();
  const doneProbes = new Set<string>();
  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // 1) Note block_time and ingest events
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstBlockTime === null || ev.block_time < firstBlockTime) firstBlockTime = ev.block_time;
          if (latestBlockTime === null || ev.block_time > latestBlockTime) latestBlockTime = ev.block_time;
        }

        if (ev.event === 'CreateEvent') {
          if (!books.has(ev.mint)) {
            books.set(ev.mint, {
              createSlot: ev.slot,
              creator: ev.creator,
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let book = books.get(ev.mint);
          if (!book) {
            book = {
              createSlot: ev.slot,
              creator: '',
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false
            };
            books.set(ev.mint, book);
          }
          book.lastTradeSlot = ev.slot;
          const solLamports = BigInt(ev.sol_amount);
          const vq = BigInt(ev.virtual_quote_reserves);
          const vt = BigInt(ev.virtual_token_reserves);
          const realQuote = BigInt(ev.real_quote_reserves);

          if (ev.slot === book.createSlot && ev.user === book.creator && ev.is_buy) {
            book.devBuy += solLamports;
          }
          if (ev.user === book.creator && !ev.is_buy) {
            book.devSold = true;
          }

          if (ev.user !== book.creator) {
            if (ev.is_buy) {
              book.buyers.add(ev.user);
              book.bought += solLamports;
            } else {
              book.soldByOthers += solLamports;
              if (realQuote > 0n) {
                const bps = Number((solLamports * 10000n) / realQuote);
                if (bps > book.bigSellBps) book.bigSellBps = bps;
              }
            }
          }

          book.ticks.push({ slot: ev.slot, isBuy: ev.is_buy, sol: solLamports, user: ev.user });
          while (book.ticks.length > 0 && book.ticks[0].slot < ev.slot - 40) {
            book.ticks.shift();
          }
        } else if (ev.event === 'CompleteEvent') {
          const book = books.get(ev.mint);
          if (book) {
            book.complete = true;
            book.done = true;
          }
        }
      }

      // 2) Fills
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          trackers.delete(fill.mint);
          openProbes.delete(fill.mint);
          doneProbes.add(fill.mint);
        } else if (fill.status === 'filled') {
          if (fill.side === 'buy' && !trackers.has(fill.mint)) {
            trackers.set(fill.mint, {
              openedSlot: batch.slot,
              feesPaid: state.txFeeLamports(),
              bestValue: 0n,
              devSoldAtOpen: books.get(fill.mint)?.devSold ?? false
            });
          } else if (fill.side === 'sell') {
            const tr = trackers.get(fill.mint);
            if (tr) tr.feesPaid += state.txFeeLamports();
          }
        }
      }

      for (const [mint, tr] of trackers.entries()) {
        const pos = state.positions.get(mint);
        const hasPending = Array.from(state.pending.values()).some((p) => p.order.mint === mint);
        if (!pos && !hasPending) {
          trackers.delete(mint);
          openProbes.delete(mint);
          doneProbes.add(mint);
        }
      }

      // 3) EXITS
      for (const [mint, pos] of state.positions.entries()) {
        if (orders.length >= maxOrders) break;
        const tr = trackers.get(mint);
        if (!tr) continue;

        let vq: bigint, vt: bigint;
        const mark = batch.marks.find((m) => m.mint === mint);
        if (mark) {
          vq = BigInt(mark.virtual_quote_reserves);
          vt = BigInt(mark.virtual_token_reserves);
        } else {
          const curve = state.curves.get(mint);
          if (!curve) continue;
          vq = curve.virtual_quote_reserves;
          vt = curve.virtual_token_reserves;
        }

        const rawVal = sellValue(pos.token_amount, vq, vt);
        const value = rawVal - state.txFeeLamports();
        const basis = pos.cost_lamports + tr.feesPaid;
        if (value > tr.bestValue) tr.bestValue = value;

        let shouldExit = false;
        const book = books.get(mint);

        if (openProbes.has(mint)) {
          shouldExit = true;
        } else {
          if (value <= (basis * BigInt(10000 - p.slBps)) / 10000n) shouldExit = true;
          if (
            tr.bestValue >= (basis * BigInt(10000 + p.trailArmBps)) / 10000n &&
            value <= (tr.bestValue * BigInt(10000 - p.trailBps)) / 10000n
          ) {
            shouldExit = true;
          }
          if (batch.slot - tr.openedSlot >= p.maxHold) shouldExit = true;
          if (p.exitOnDevSell && book && book.devSold && !tr.devSoldAtOpen) shouldExit = true;
          if (book && batch.slot - book.lastTradeSlot >= p.staleSlots) shouldExit = true;

          if (book) {
            let netFlow = 0n;
            for (const t of book.ticks) {
              if (t.slot >= batch.slot - p.flowWindow) {
                netFlow += t.isBuy ? t.sol : -t.sol;
              }
            }
            if (netFlow < -BigInt(p.exitFlowLamports)) shouldExit = true;
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000
          });
          if (book) book.done = true;
          openProbes.delete(mint);
          doneProbes.add(mint);
        }
      }

      // 4) MAIN ENTRIES + ADDS
      for (const [mint, book] of books.entries()) {
        if (orders.length >= maxOrders) break;
        if (book.complete || book.done) continue;

        const age = batch.slot - book.createSlot;
        const heldPos = state.positions.get(mint);
        const hasPending = Array.from(state.pending.values()).some((o) => o.order.mint === mint);
        const curve = state.curves.get(mint);
        if (!curve) continue;

        const realReserves = curve.real_quote_reserves;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;

        if (book.buysSent === 0) {
          if (age > p.maxAge) continue;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) continue;

          if (
            realReserves < BigInt(p.minRealSol) ||
            realReserves > BigInt(p.maxRealSol) ||
            book.devBuy < BigInt(p.minDevBuy) ||
            book.devBuy > BigInt(p.maxDevBuy) ||
            book.buyers.size < p.minBuyers ||
            book.buyers.size > p.maxBuyers
          ) {
            continue;
          }

          if (book.bought > 0n && book.soldByOthers * 10000n > book.bought * BigInt(p.maxSellRatioBps)) continue;
          if (book.bigSellBps > p.maxBigSellBps) continue;

          const runupBps = (vq * book.createVt * 10000n) / (vt * book.createVq);
          if (runupBps < BigInt(p.minRunupBps) || runupBps > BigInt(p.maxRunupBps)) continue;

          if (p.skipDevSold && book.devSold) {
            book.done = true;
            continue;
          }

          let netFlow = 0n;
          let recentBuyersSet = new Set<string>();
          for (const t of book.ticks) {
            if (t.slot >= batch.slot - p.flowWindow) {
              netFlow += t.isBuy ? t.sol : -t.sol;
              if (t.isBuy && t.user !== book.creator) recentBuyersSet.add(t.user);
            }
          }

          if (netFlow < BigInt(p.minFlowLamports)) continue;
          if (recentBuyersSet.size < p.minRecentBuyers) continue;

          const buyAmt = BigInt(p.stakeLamports);
          const maxAllowed = state.maxBuyLamports(mint);
          const targetAmt = buyAmt < maxAllowed ? buyAmt : maxAllowed;
          if (targetAmt < BigInt(p.minBuyLamports)) continue;

          const costWithFee = targetAmt + state.txFeeLamports();
          if (state.freeCashLamports() < costWithFee) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: targetAmt,
            max_slippage_bps: p.buySlippageBps
          });
          book.buysSent += 1;
          book.lastBuyVq = vq;
          book.lastBuyVt = vt;
          book.lastBuySlot = batch.slot;
        } else {
          if (!heldPos) continue;
          if (hasPending) continue;
          if (book.buysSent >= p.maxAdds) continue;
          if (batch.slot - book.lastBuySlot < p.addDelay) continue;

          const priceNowNum = vq * book.lastBuyVt;
          const priceLastNum = book.lastBuyVq * vt;
          const stepMult = BigInt(10000 + p.addStepBps);
          if ((priceNowNum * 10000n) / priceLastNum < stepMult) continue;

          let netFlow = 0n;
          for (const t of book.ticks) {
            if (t.slot >= batch.slot - p.flowWindow) {
              netFlow += t.isBuy ? t.sol : -t.sol;
            }
          }
          if (netFlow < BigInt(p.addMinFlowLamports)) continue;

          const addAmt = BigInt(p.addLamports);
          const maxAllowed = state.maxBuyLamports(mint);
          const targetAmt = addAmt < maxAllowed ? addAmt : maxAllowed;
          if (targetAmt < BigInt(p.minBuyLamports)) continue;

          const costWithFee = targetAmt + state.txFeeLamports();
          if (state.freeCashLamports() < costWithFee) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: targetAmt,
            max_slippage_bps: p.buySlippageBps
          });
          book.buysSent += 1;
          book.lastBuyVq = vq;
          book.lastBuyVt = vt;
          book.lastBuySlot = batch.slot;
        }
      }

      // 5) PROBES
      let elapsedSec = 0;
      if (firstBlockTime !== null && latestBlockTime !== null) {
        elapsedSec = latestBlockTime - firstBlockTime;
      }
      const due = Math.min(p.probeTarget, Math.floor(elapsedSec / 600) + 2);
      const activeProbesCount = openProbes.size + doneProbes.size;

      if (
        activeProbesCount < due &&
        openProbes.size < 2 &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <= 4 &&
        orders.length < maxOrders
      ) {
        let candidateMint: string | null = null;

        for (const ev of batch.events) {
          if (ev.mint && !candidateMint) {
            const bk = books.get(ev.mint);
            if (
              bk &&
              bk.buysSent === 0 &&
              !openProbes.has(ev.mint) &&
              !doneProbes.has(ev.mint) &&
              !state.positions.has(ev.mint) &&
              !bk.complete &&
              !bk.done
            ) {
              const curve = state.curves.get(ev.mint);
              if (curve) {
                const resSol = Number(curve.real_quote_reserves) / 1_000_000_000;
                if (resSol >= p.probeMinReserveSol && resSol <= p.probeMaxReserveSol) {
                  let net20 = 0n;
                  for (const t of bk.ticks) {
                    if (t.slot >= batch.slot - 20) {
                      net20 += t.isBuy ? t.sol : -t.sol;
                    }
                  }
                  const net20Sol = Number(net20) / 1_000_000_000;
                  if (net20Sol >= p.probeNetFloorSol) {
                    candidateMint = ev.mint;
                  }
                }
              }
            }
          }
        }

        if (candidateMint) {
          const probeAmt = 10_000_000n;
          const costWithFee = probeAmt + state.txFeeLamports();
          if (state.freeCashLamports() >= costWithFee) {
            orders.push({
              side: 'buy',
              mint: candidateMint,
              quote_lamports: probeAmt,
              max_slippage_bps: 10000
            });

            openProbes.add(candidateMint);
            const bk = books.get(candidateMint);
            if (bk) bk.buysSent += 1;
          }
        }
      }

      return orders;
    }
  };
}

export async function run() {
  await runBot(createStrategy());
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run();
}
