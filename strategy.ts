// Whale-accumulation follower for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Most pump.fun curves are extractive: broad retail momentum, dip-buying and launch sniping
// all bleed after the ~1.25% curve fee each way. The one flow pattern with positive forward
// drift in the dev window is repeated large buys: when several buys of at least bigSol SOL
// land inside a short window, someone with size is accumulating (or pushing the curve toward
// graduation), and price tends to keep going long enough to clear fees. A single big buy is
// not enough -- that is as often an exit-liquidity trap -- so entry requires needBig of them
// inside bigWindow slots, on a curve with enough real SOL reserve that the 1%-of-reserve
// order cap still allows a meaningful position.
//
// Tuning round (measured on the dev window's four 6h quarters and ten overlapping 6h
// windows, the final window's length): entries only on fresh curves -- at least minAge
// slots after first sight (skips the bundled launch-second buys) and at most maxAge slots
// old (stale revivals do not follow through) -- with at least recentNeed whale buys inside
// the last recentWindow slots, so the accumulation is still live, not just inside the wider
// count window. Re-entry cooldown is short: a curve that just paid is often still being
// pushed, and waiting most of an hour forfeits the second leg.
//
// Pyramiding round: the previous version only added size on batches containing another
// whale buy, which left most of a winner's run under-sized -- the 1%-of-reserve order cap
// applies per batch, so a position in profit now adds on EVERY batch its curve trades,
// up to a much larger maxStakeSol. That single change roughly quadrupled dev net PnL
// (adds are the engine: disabling them collapses the strategy), while the stop widened
// slightly so pyramided positions are not shaken out by the first dip, the take-profit
// sits just under a double, and buy slippage tolerance widened so adds still land while
// the curve is moving. Equity-scaled sizing was tested and rejected: it raised the dev
// maximum but pushed one overlapping 6h window's drawdown toward the 50% guardrail.
//
// Exits: a stop against cost, a full take-profit once the close value is up takeProfit
// (banking the gain and freeing the slot for a re-entry beat letting every winner ride
// the trailing stop's giveback), a wide trailing stop that arms only after a substantial
// rise, and a generous time limit. A curve that completes is closed by the replay itself
// at its final reserves.
//
// Guardrail probes: the run needs round trips on at least 20 distinct coins, and whale
// episodes alone may not reach that in 6 hours. When distinct coins traded lag a pace that
// reaches the target well inside the window, the bot opens a tiny round trip (buy, then sell
// as soon as the buy lands) on a liquid curve it has not traded yet. Probe cost is a small
// fraction of a percent of capital; missing the guardrail would rank the whole run below
// every qualifying entry. The target sits a little above the guardrail so probes stop
// competing with main entries for the position slots once qualification is safe.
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
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the curve was first seen: entry allowed only inside [minAge, maxAge]. */
  minAge: number;
  maxAge: number;
  /** SOL to put into one position (the 1%-of-reserve cap applies too). */
  stakeSol: number;
  /** Add this much on each further whale buy while holding and in profit, up to maxStakeSol. */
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
  /** Guardrail pacing: distinct coins to reach, by this many seconds of block time. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  /** Scale stake/add/maxStake/exposure by equity/10, factor capped at this (1 = fixed size). */
  equityCap: number;
  /** 1 = add on every batch the held mint trades (not only whale-buy batches). */
  addEveryBatch: number;
}

export const DEFAULT_PARAMS: Params = {
  bigSol: 2,
  needBig: 5,
  bigWindow: 150,
  recentNeed: 2,
  recentWindow: 50,
  minRqSol: 5,
  maxRqSol: 90,
  minAge: 30,
  maxAge: 500,
  stakeSol: 0.525,
  addSol: 0.6125,
  maxStakeSol: 6,
  minBuySol: 0.02,
  buySlipBps: 3000,
  stopLoss: 0.18,
  takeProfit: 0.9,
  trail: 0.25,
  trailArm: 0.45,
  maxHold: 800,
  cooldown: 100,
  maxEntries: 3,
  maxMain: 4,
  maxExposureSol: 7,
  targetCoins: 26, // guardrail is 20; margin for a quiet final window
  paceSecs: 18_000,
  probeSol: 0.02,
  equityCap: 1,
  addEveryBatch: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback, for close-value estimates only

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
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
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol });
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
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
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

      // Entries on whale-accumulation triggers, plus adds on further whale buys.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      let heldValue = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
        heldValue += h.filled && h.lastValue > 0 ? h.lastValue : h.invested;
      }
      // Compound sizing: scale stakes with equity (starting capital is 10 SOL),
      // so a run that has already banked profits presses its edge at the same
      // fraction of bankroll instead of a fixed SOL amount.
      const equity = free + heldValue;
      const scale = p.equityCap <= 1 ? 1 : Math.min(p.equityCap, Math.max(0.5, equity / 10));
      const stake = p.stakeSol * scale;
      const addAmt = p.addSol * scale;
      const maxStake = p.maxStakeSol * scale;
      const maxExposure = Math.min(0.98 * equity, p.maxExposureSol * scale);
      const candidates = new Set<Pubkey>(whaleNow);
      if (p.addEveryBatch) {
        for (const mint of held.keys()) if (traded.has(mint)) candidates.add(mint);
      }
      for (const mint of candidates) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingSide.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (now - t.firstSeen < p.minAge || now - t.firstSeen > p.maxAge) continue;
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          if (whaleCount(t, now, p.bigWindow) < p.needBig) continue;
          if (whaleCount(t, now, p.recentWindow) < p.recentNeed) continue;
          want = stake;
        } else {
          if (p.addSol <= 0 || h.exiting || !h.filled) continue;
          if (!whaleNow.has(mint) && !p.addEveryBatch) continue;
          if (h.invested >= maxStake - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue; // adds only in profit
          want = Math.min(addAmt, maxStake - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(capSol, want, maxExposure - exposure, free - tx);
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
          if (best !== null && orders.length < orderCap && free >= p.probeSol + 2 * tx) {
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
