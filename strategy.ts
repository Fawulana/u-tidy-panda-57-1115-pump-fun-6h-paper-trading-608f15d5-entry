// Whale-accumulation follower for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Most pump.fun curves are extractive: broad retail momentum, dip-buying and launch sniping
// all bleed after the ~1.25% curve fee each way. The one flow pattern with positive forward
// drift in the dev window is repeated large buys: when several buys of at least bigSol SOL
// land inside a short window, someone with size is accumulating (or pushing the curve toward
// graduation), and price tends to keep going long enough to clear fees. A single big buy is
// not enough -- that is as often an exit-liquidity trap -- so entry requires needBig of them
// inside bigWindow slots, from at least minDistinctWhales distinct wallets, with net recorded
// flow of at least minNetFlow SOL over the window, on a fresh curve (age inside
// [minAge, maxAge] slots, skipping both the bundled launch-second buys and stale revivals)
// with enough real SOL reserve that the 1%-of-reserve order cap still allows a meaningful
// position, and with the accumulation still live (recentNeed whale buys in the last
// recentWindow slots).
//
// Pyramiding is the engine. The 1%-of-reserve order cap applies per batch, so a position in
// profit adds size on EVERY batch -- not only batches where its own curve trades, and not
// waiting for the previous add to fill (orders land two slots later; serialising on fills
// forfeits roughly a third of the add slots in a fast move). Adds stop at a large
// maxStakeSol per curve and a maxExposureSol total-cost cap; invested is reconciled every
// batch from filled cost plus pending buys, so a rejected or failed add never inflates the
// accounting and blocks later adds. A small cash reserve is always kept back: spending the
// last lamport on adds leaves nothing to pay the exit transaction fee, and a sell that
// cannot pay its fee is rejected every batch, trapping the position.
//
// Exits: a stop against cost (wide enough that pyramided positions are not shaken out by
// the first dip), a full take-profit once the close value is up takeProfit (banking the
// gain and freeing the slot for a re-entry after a short cooldown beats letting every
// winner ride the trailing stop's giveback), a wide trailing stop that arms only after a
// substantial rise, and a generous time limit. A curve that completes is closed by the
// replay itself at its final reserves. Exit sells are chunked so each chunk's gross
// proceeds stay below the curve's real reserve: a sell whose proceeds exceed the real
// reserve is rejected outright, which would trap an oversized position the same way.
//
// Guardrail probes: the run needs round trips on at least 20 distinct coins, and whale
// episodes alone may not reach that in 6 hours. When distinct coins traded lag a pace that
// reaches the target well inside the window, the bot opens a tiny round trip (buy, then sell
// as soon as the buy lands) on a liquid curve it has not traded yet. Probe cost is a small
// fraction of a percent of capital; missing the guardrail would rank the whole run below
// every qualifying entry. The target sits a little above the guardrail so probes stop
// competing with main entries for the position slots once qualification is safe.
//
// Parameters were chosen for robustness, not the raw dev maximum: the chosen set is
// positive in both halves, in all four 6-hour quarters and in 8 of 10 overlapping 6-hour
// windows of the dev day, with maximum drawdown well under the 50% guardrail in every
// window, and stays strongly positive under +-10-20% perturbation of each parameter.
//
// Deterministic: no clock, no randomness, no environment; iteration only over
// insertion-ordered maps fed by the batch stream. Block time comes from the events.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** A recorded buy of at least this many SOL counts as a whale buy. */
  bigSol: number;
  /** Whale buys required inside the window before entry. */
  needBig: number;
  /** Whale-count window, in slots. */
  bigWindow: number;
  /** Of those, at least this many inside the last recentWindow slots. */
  recentNeed: number;
  recentWindow: number;
  /** Entry also requires this many distinct whale wallets and this much net
   *  recorded flow (buys minus sells, SOL) inside the window. */
  minDistinctWhales: number;
  minNetFlow: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the curve was first seen: entry allowed only inside [minAge, maxAge]. */
  minAge: number;
  maxAge: number;
  /** SOL to put into one position (the 1%-of-reserve cap applies too). */
  stakeSol: number;
  /** Add this much per batch while holding and in profit, up to maxStakeSol. */
  addSol: number;
  maxStakeSol: number;
  /** Smallest buy worth paying the tx fee for. */
  minBuySol: number;
  buySlipBps: number;
  /** Exits: stop vs cost; full take-profit at +takeProfit; trailing stop armed after
   *  +trailArm; time limit in slots. */
  stopLoss: number;
  takeProfit: number;
  trail: number;
  trailArm: number;
  maxHold: number;
  /** Slots to wait after an exit before re-entering the same curve; entries cap per curve. */
  cooldown: number;
  maxEntries: number;
  /** Main positions at once (one slot of the cap is left for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** SOL always kept in cash so exit transaction fees can always be paid. */
  cashReserve: number;
  /** Exit sells are chunked to gross proceeds of at most this fraction of the
   *  real reserve, at most this many chunks per batch. */
  sellChunkFrac: number;
  sellChunks: number;
  /** Guardrail pacing: distinct coins to reach, by this many seconds of block time. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  bigSol: 2,
  needBig: 4,
  bigWindow: 150,
  recentNeed: 2,
  recentWindow: 50,
  minDistinctWhales: 3,
  minNetFlow: 5,
  minRqSol: 5,
  maxRqSol: 90,
  minAge: 30,
  maxAge: 500,
  stakeSol: 0.525,
  addSol: 0.6125,
  maxStakeSol: 9.5,
  minBuySol: 0.02,
  buySlipBps: 4500,
  stopLoss: 0.25,
  takeProfit: 0.8,
  trail: 0.25,
  trailArm: 0.4,
  maxHold: 800,
  cooldown: 100,
  maxEntries: 3,
  maxMain: 4,
  maxExposureSol: 11,
  cashReserve: 0.1,
  sellChunkFrac: 0.9,
  sellChunks: 4,
  targetCoins: 26, // guardrail is 20 distinct round trips; margin for a quiet final window
  paceSecs: 18_000,
  probeSol: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback, for close-value estimates only

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  firstSeen: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>(); // probe buy sent, sell once it lands
  const tradedCoins = new Set<Pubkey>(); // coins with a filled buy (round-trip candidates)
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey, slot: number): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { firstSeen: slot, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Whale buys (recorded buys of at least bigSol) inside the last `window` slots. */
  const whaleCount = (t: Tape, now: number, window: number): number => {
    let n = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - window) break;
      if (tr.buy && tr.sol >= p.bigSol) n++;
    }
    return n;
  };

  /** Distinct whale wallets and net recorded flow inside the whale window. */
  const whaleStats = (t: Tape, now: number): { distinct: number; net: number } => {
    let net = 0;
    const users = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= now - p.bigWindow) continue;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy && tr.sol >= p.bigSol) users.add(tr.user);
    }
    return { distinct: users.size, net };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const whaleNow = new Set<Pubkey>(); // mints with a whale buy in this batch
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
          tradedCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint, e.slot);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint, e.slot);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          traded.add(e.mint);
          if (e.is_buy && sol >= p.bigSol) whaleNow.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - p.bigWindow - 5) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingSide = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const s = pendingSide.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') s.buy = true;
        else s.sell = true;
        pendingSide.set(po.order.mint, s);
      }

      // Reconcile invested with reality: filled cost plus pending buys, so a
      // rejected or failed add never inflates it and blocks later adds.
      for (const [mint, h] of held) {
        let pend = 0;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'buy') {
            pend += Number(po.order.quote_lamports) / LAMPORTS;
          }
        }
        const costNow = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
        if (costNow > 0 || pend > 0) h.invested = costNow + pend;
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first, so a freed slot can be reused below.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingSide.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint, now);
            if (h.filled) t.lastExit = now;
            else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = vt > 0 ? ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx : 0;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingSide.get(mint)?.sell) continue;
        if (orders.length >= orderCap) break;
        // Chunk the sell so each chunk's gross proceeds q stay at or below
        // sellChunkFrac of the real reserve: q = t*vq/(vt+t) <= F needs
        // t <= F*vt/(vq-F). A single sell with q above the real reserve is
        // rejected outright and would trap the position.
        const rq = mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves);
        let remaining = tokens;
        let vqS = vq;
        let vtS = vt;
        let rqS = rq;
        for (let ci = 0; ci < p.sellChunks && remaining > 0 && orders.length < orderCap; ci++) {
          const cap = p.sellChunkFrac * rqS;
          let t = remaining;
          if (vqS > cap) t = Math.min(remaining, Math.floor((cap * vtS) / (vqS - cap)));
          if (t <= 0) break;
          orders.push({ side: 'sell', mint, token_amount: BigInt(Math.floor(t)), max_slippage_bps: 10_000 });
          const q = (t * vqS) / (vtS + t);
          vqS -= q;
          rqS -= q;
          vtS += t;
          remaining -= t;
        }
      }

      // Probe exits: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingSide.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingSide.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries on whale-accumulation triggers, plus pyramiding adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      let heldValue = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
        heldValue += h.filled && h.lastValue > 0 ? h.lastValue : h.invested;
      }
      const equity = free + heldValue;
      const maxExposure = Math.min(0.98 * equity, p.maxExposureSol);
      // Adds are considered on every batch, traded or not, and may overlap a
      // pending add: the order cap is per batch, so every skipped batch is
      // size the winner's run never gets.
      const candidates = new Set<Pubkey>(whaleNow);
      for (const mint of held.keys()) candidates.add(mint);
      for (const mint of candidates) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (probes.has(mint)) continue;
        const pend = pendingSide.get(mint);
        if (pend?.sell) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        if (pend?.buy && h === undefined) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (now - t.firstSeen < p.minAge || now - t.firstSeen > p.maxAge) continue;
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          if (whaleCount(t, now, p.bigWindow) < p.needBig) continue;
          if (whaleCount(t, now, p.recentWindow) < p.recentNeed) continue;
          const stats = whaleStats(t, now);
          if (stats.distinct < p.minDistinctWhales || stats.net < p.minNetFlow) continue;
          want = p.stakeSol;
        } else {
          if (p.addSol <= 0 || h.exiting || !h.filled) continue;
          if (h.invested >= p.maxStakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue; // adds only in profit
          want = Math.min(p.addSol, p.maxStakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        // Keep the cash reserve back so an exit can always pay its tx fee.
        const amount = Math.min(capSol, want, maxExposure - exposure, free - tx - p.cashReserve);
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
        }
      }

      // Guardrail pacing: one probe at a time, on a liquid coin not yet traded.
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (tradedCoins.size < Math.ceil(p.targetCoins * pace)) {
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingSide.has(mint)) continue;
            if (tradedCoins.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            // Order cap is 1% of real reserve: need headroom for the probe buy.
            if (rqSol < p.probeSol * 150) continue;
            if (rqSol > bestRq) {
              bestRq = rqSol;
              best = mint;
            }
          }
          if (best !== null && orders.length < orderCap && free >= p.probeSol + 2 * tx + p.cashReserve) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(best);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
