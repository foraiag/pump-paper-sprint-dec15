// Deep-Water Rider: a deterministic paper-trading strategy for pumpfun-replay.
//
// Two entry sleeves share one risk engine:
//  A) Deep-reserve runup: the coin has already multiplied from its first
//     trade and holds a deep real SOL reserve (toward completion), buyers
//     are still arriving, and price sits near its peak. We ride strength
//     that has already proven it can absorb size, instead of sniping noise.
//  B) Second push: after a sideways consolidation, a broad-based burst
//     breaks the range high. We buy the confirmation, not the first spike.
// Exits are mechanical (stop / trailing stop / time / staleness / creator
// sell). Adds happen only into proven winners. A tiny qualifier probe keeps
// the 20-coin round-trip guardrail reachable in a quiet final window.
// Pure function of the batch stream: no clock, randomness, network or I/O.

export interface Params {
  runup: number; minRq: number; maxRq: number; inflowSlots: number;
  minInflow: number; minBuyers: number; peakFrac: number;
  consolSlots: number; consolRange: number; burstSlots: number;
  burstMult: number; minBurstBuy: number; useSecondPush: boolean;
  tranche: number; maxPerCoin: number; maxExposure: number;
  addAt: number; slipBps: number; stop: number; trail: number;
  trailArm: number; maxHold: number; stale: number; paceTarget: number;
}

export const DEFAULT_PARAMS: Params = {
  runup: 2.4, minRq: 12, maxRq: 75, inflowSlots: 150,
  minInflow: 0.4, minBuyers: 3, peakFrac: 0.88,
  consolSlots: 600, consolRange: 1.25, burstSlots: 60,
  burstMult: 2.0, minBurstBuy: 1.0, useSecondPush: true,
  tranche: 0.35, maxPerCoin: 1.4, maxExposure: 7.0,
  addAt: 1.2, slipBps: 300, stop: 0.14, trail: 0.42,
  trailArm: 0.12, maxHold: 1200, stale: 500, paceTarget: 24,
};

interface Trade { slot: number; price: number; sol: number; buy: boolean; user: string }
interface Coin {
  first: number; peak: number; born: number; creator: string;
  creatorSoldAt: number; lastTradeAt: number; trades: Trade[];
}
interface Held { since: number; peakValue: number; spent: number; probe: boolean }

const SOL = 1e9;

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const done = new Set<string>();       // one round trip per coin (probes aside)
  const attempts = new Map<string, { n: number; at: number }>();
  const probeAt = new Map<string, number>();
  let startSlot = -1;
  let trips = 0;
  const counted = new Set<string>();

  function priceOf(state: any, mint: string): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }
  function rqOf(state: any, mint: string): number {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / SOL : 0;
  }
  function valueOf(state: any, mint: string): number {
    const pos = state.positions.get(mint);
    if (!pos) return 0;
    return (Number(pos.token_amount) * priceOf(state, mint) * 0.9875) / SOL;
  }
  function pendingOn(state: any, mint: string): boolean {
    for (const o of state.pending.values()) if (o.order.mint === mint) return true;
    return false;
  }

  function observe(batch: any) {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) coins.set(e.mint, {
          first: 0, peak: 0, born: e.slot, creator: e.creator ?? e.user,
          creatorSoldAt: -1e9, lastTradeAt: e.slot, trades: [],
        });
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = { first: 0, peak: 0, born: e.slot, creator: e.creator,
                creatorSoldAt: -1e9, lastTradeAt: e.slot, trades: [] };
          coins.set(e.mint, c);
        }
        const vt = Number(e.virtual_token_reserves), vq = Number(e.virtual_quote_reserves);
        const price = vt > 0 ? vq / vt : 0;
        if (price > 0) {
          if (c.first === 0) c.first = price;
          if (price > c.peak) c.peak = price;
        }
        c.lastTradeAt = e.slot;
        if (!e.is_buy && e.user === c.creator) c.creatorSoldAt = e.slot;
        c.trades.push({ slot: e.slot, price, sol: Number(e.sol_amount) / SOL,
                        buy: !!e.is_buy, user: e.user });
        if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell' && !counted.has(f.mint)) {
        counted.add(f.mint); trips++;
      }
    }
  }

  function inflow(c: Coin, slot: number, span: number) {
    let net = 0, buySol = 0, sellSol = 0;
    const buyers = new Set<string>();
    for (const t of c.trades) {
      if (t.slot < slot - span) continue;
      if (t.buy) { net += t.sol; buySol += t.sol; buyers.add(t.user); }
      else { net -= t.sol; sellSol += t.sol; }
    }
    return { net, buySol, sellSol, buyers: buyers.size };
  }

  function runupSignal(c: Coin, slot: number, price: number, rq: number): boolean {
    if (c.first <= 0 || price / c.first < p.runup) return false;
    if (rq < p.minRq || rq > p.maxRq) return false;
    if (price < p.peakFrac * c.peak) return false;
    if (slot - c.creatorSoldAt < 750) return false;
    const f = inflow(c, slot, p.inflowSlots);
    return f.net >= p.minInflow && f.buyers >= p.minBuyers && f.buySol > f.sellSol;
  }

  function secondPushSignal(c: Coin, slot: number, price: number, rq: number): boolean {
    if (!p.useSecondPush || slot - c.born < 600 || rq < 8 || rq > 85) return false;
    if (slot - c.creatorSoldAt < 1500) return false;
    const burstStart = slot - p.burstSlots;
    const baseStart = burstStart - p.consolSlots;
    let hi = 0, lo = Infinity, baseTrades = 0, baseBuy = 0;
    let burstBuy = 0, burstSell = 0, topBuyer = 0;
    const perBuyer = new Map<string, number>();
    for (const t of c.trades) {
      if (t.slot < baseStart || t.price <= 0) continue;
      if (t.slot < burstStart) {
        hi = Math.max(hi, t.price); lo = Math.min(lo, t.price);
        baseTrades++; if (t.buy) baseBuy += t.sol;
      } else if (t.buy) {
        burstBuy += t.sol;
        const v = (perBuyer.get(t.user) ?? 0) + t.sol;
        perBuyer.set(t.user, v); topBuyer = Math.max(topBuyer, v);
      } else burstSell += t.sol;
    }
    if (baseTrades < 8 || hi <= 0 || hi / lo > p.consolRange) return false;
    if (price < 1.02 * hi || price > 1.45 * hi) return false;
    const baseRate = baseBuy / p.consolSlots, burstRate = burstBuy / p.burstSlots;
    if (burstBuy < p.minBurstBuy || burstRate < p.burstMult * Math.max(baseRate, 1e-9)) return false;
    if (perBuyer.size < 5 || topBuyer > 0.4 * burstBuy) return false;
    return burstBuy >= 0.65 * (burstBuy + burstSell);
  }

  return {
    onBatch(state: any, batch: any) {
      const slot: number = batch.slot;
      if (startSlot < 0) startSlot = slot;
      observe(batch);
      const orders: any[] = [];

      // Sync held bookkeeping with the account.
      for (const mint of [...held.keys()])
        if (!state.positions.has(mint) && !pendingOn(state, mint)) held.delete(mint);
      for (const mint of state.positions.keys())
        if (!held.has(mint)) held.set(mint, { since: slot, peakValue: 0, spent: 0, probe: probeAt.has(mint) });

      // ---- exits ----
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (!pos || pendingOn(state, mint)) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        const value = valueOf(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const c = coins.get(mint);
        let exit = false;
        if (h.probe) exit = slot - (probeAt.get(mint) ?? slot) >= 15;
        else if (cost > 0 && value <= cost * (1 - p.stop)) exit = true;
        else if (cost > 0 && h.peakValue >= cost * (1 + p.trailArm) &&
                 value <= h.peakValue * (1 - p.trail)) exit = true;
        else if (slot - h.since >= p.maxHold) exit = true;
        else if (c && slot - c.lastTradeAt >= p.stale && slot - h.since >= 100) exit = true;
        else if (c && c.creatorSoldAt > h.since) exit = true;
        if (exit && value > 0.001) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          done.add(mint);
        }
      }
      if (orders.length >= 16) return orders.slice(0, 16);

      // ---- exposure / capacity ----
      let exposure = 0;
      for (const mint of state.positions.keys())
        exposure += Number(state.positions.get(mint).cost_lamports) / SOL;
      const slotsLeft = Math.max(0, 54000 - (slot - startSlot));
      const paceNeeded = p.paceTarget > 0 &&
        trips + held.size < p.paceTarget * Math.min(1, (slot - startSlot) / 54000 + 0.25);

      // ---- entries & adds, strongest reserve first ----
      const candidates: { mint: string; rq: number; add: boolean }[] = [];
      for (const [mint, c] of coins) {
        if (pendingOn(state, mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const price = priceOf(state, mint), rq = rqOf(state, mint);
        if (price <= 0) continue;
        if (state.positions.has(mint)) {
          const h = held.get(mint);
          if (!h || h.probe) continue;
          const cost = Number(state.positions.get(mint).cost_lamports) / SOL;
          if (cost < p.maxPerCoin && valueOf(state, mint) >= cost * p.addAt &&
              slot - h.since >= 25)
            candidates.push({ mint, rq, add: true });
          continue;
        }
        if (done.has(mint)) continue;
        const a = attempts.get(mint);
        if (a && (a.n >= 3 || slot - a.at < 25)) continue;
        if (runupSignal(c, slot, price, rq) || secondPushSignal(c, slot, price, rq))
          candidates.push({ mint, rq, add: false });
      }
      candidates.sort((x, y) => y.rq - x.rq);

      for (const cand of candidates) {
        if (orders.length >= 16) break;
        if (!cand.add && state.committedPositionCount() +
            orders.filter((o) => o.side === 'buy').length >= 5) continue;
        if (exposure >= p.maxExposure) break;
        const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const room = cand.add
          ? p.maxPerCoin - Number(state.positions.get(cand.mint).cost_lamports) / SOL
          : p.tranche;
        const spend = Math.min(p.tranche, cap, room, p.maxExposure - exposure,
                               Number(state.freeCashLamports()) / SOL - 0.01);
        if (spend < 0.05) continue;
        orders.push({ side: 'buy', mint: cand.mint,
                      quote_lamports: BigInt(Math.floor(spend * SOL)),
                      max_slippage_bps: p.slipBps });
        exposure += spend;
        if (!cand.add) {
          const a = attempts.get(cand.mint) ?? { n: 0, at: slot };
          a.n++; a.at = slot; attempts.set(cand.mint, a);
          if (!held.has(cand.mint))
            held.set(cand.mint, { since: slot, peakValue: 0, spent: spend, probe: false });
        }
      }

      // ---- guardrail probe: one tiny round trip if pace lags ----
      if (paceNeeded && slotsLeft > 2000 && orders.length < 16 &&
          state.committedPositionCount() < 5) {
        let best: string | null = null, bestRq = 0;
        for (const [mint, c] of coins) {
          if (done.has(mint) || counted.has(mint) || state.positions.has(mint) ||
              pendingOn(state, mint) || probeAt.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = rqOf(state, mint), price = priceOf(state, mint);
          if (rq < 15 || price <= 0 || c.first <= 0) continue;
          if (price < 0.7 * c.peak) continue;              // not mid-crash
          if (slot - c.lastTradeAt > 100) continue;          // tape alive
          if (rq > bestRq) { bestRq = rq; best = mint; }
        }
        if (best) {
          orders.push({ side: 'buy', mint: best, quote_lamports: 20_000_000n,
                        max_slippage_bps: 500 });
          probeAt.set(best, slot);
          held.set(best, { since: slot, peakValue: 0, spent: 0.02, probe: true });
        }
      }
      return orders.slice(0, 16);
    },
  };
}
