// Ember Lottery: pump.fun curves are a lottery with a fat right tail. My dev-data scan showed
// coins crossing a few SOL of real reserve hit +50% within 250 slots ~40% of the time while
// the median outcome is deeply negative, so this bot buys ignition early, takes profit fast,
// cuts losers, and lets rare runners trail. Deterministic: no clock, no randomness.
import { runBot } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

interface Track {
  peak: number; // peak price (virtual quote per token)
  lastPrice: number;
  buyVol: number; // recent buy volume, SOL
  sellVol: number; // recent sell volume, SOL
  lastSlot: number;
  trades: number;
}
interface Held {
  entrySlot: number;
  entryPrice: number; // price at decision time
  peakGain: number;
  selling: boolean;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
let firstSlot = -1;
let lastBuySlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) { firstSlot = batch.slot; lastBuySlot = batch.slot; }
    const orders: any[] = [];

    // Update trackers from this batch's events.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let t = tracks.get(e.mint);
      if (!t) { t = { peak: 0, lastPrice: 0, buyVol: 0, sellVol: 0, lastSlot: batch.slot, trades: 0 }; tracks.set(e.mint, t); }
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      // Decay recent volume by slot distance so it reflects the last ~200 slots.
      const decay = Math.pow(0.5, Math.max(0, batch.slot - t.lastSlot) / 200);
      t.buyVol *= decay; t.sellVol *= decay; t.lastSlot = batch.slot;
      const q = Number(BigInt(e.quote_amount)) / 1e9;
      if (e.is_buy) t.buyVol += q; else t.sellVol += q;
      t.lastPrice = p;
      if (p > t.peak) t.peak = p;
      t.trades++;
    }

    // Exits first: take profit, stop loss, trailing runner, time stop.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!h || !curve || h.selling) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0 || h.entryPrice <= 0) continue;
      const gain = p / h.entryPrice - 1;
      if (gain > h.peakGain) h.peakGain = gain;
      const age = batch.slot - h.entrySlot;
      const trailHit = h.peakGain > 0.8 && gain < h.peakGain - 0.35;
      if (gain >= 0.55 || gain <= -0.08 || trailHit || age > 600) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
        h.selling = true;
      }
    }
    // Forget positions that are gone.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && held.get(mint)!.selling) held.delete(mint);
    }

    // Entries: ignition = real reserve in band, price near peak, buy flow dominant.
    const committed = state.committedPositionCount();
    if (committed < 5 && orders.length < 10 && batch.slot - lastBuySlot >= 1500) {
      const stale = batch.slot - lastBuySlot > 6000 && everBought.size < 24;
      const minReserve = stale ? 3n * SOL : 20n * SOL;
      const candidates: { mint: string; score: number; reserve: bigint }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || everBought.has(mint) || state.positions.has(mint)) continue;
        const reserve = curve.real_quote_reserves;
        if (reserve < minReserve || reserve > 80n * SOL) continue;
        const t = tracks.get(mint);
        if (!t || t.trades < 15 || t.peak <= 0) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p < t.peak * 0.97) continue; // must be pressing the highs, not fading
        if (t.buyVol < 5 || t.buyVol < t.sellVol * 8) continue;
        candidates.push({ mint, score: t.buyVol / (t.sellVol + 0.1), reserve });
      }
      candidates.sort((a, b) => b.score - a.score);
      let slotsLeft = 1; // one new entry per batch at most; selectivity over churn
      for (const c of candidates) {
        if (slotsLeft <= 0) break;
        const cap = state.maxBuyLamports(c.mint);
        let size = stale ? SOL / 33n : (SOL * 30n) / 100n; // 0.03 filler / 0.15 main
        if (size > cap) size = cap;
        if (size < SOL / 100n) continue; // below 0.01 round-trip minimum
        if (size > state.freeCashLamports() / 2n) continue;
        const curve = state.curves.get(c.mint)!;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: 800 });
        held.set(c.mint, { entrySlot: batch.slot, entryPrice: p, peakGain: 0, selling: false });
        everBought.add(c.mint);
        lastBuySlot = batch.slot;
        slotsLeft--;
      }
    }
    return orders.slice(0, 16);
  },
});
