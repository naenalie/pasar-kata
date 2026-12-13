// The price model. Every number that decides a price lives here.

export const RULES = Object.freeze({
  basePrice: 100,          // listing (IPO) price
  heatScale: 5,            // how much heat doubles-ish the price
  priceExponent: 0.6,      // < 1 so prices grow slower than demand
  halfLifeMs: 3 * 60 * 60 * 1000,   // demand halves every 3 hours
  blueChipWeight: 0.2,     // common words move slowly
  repeatWindowMs: 10 * 60 * 1000,   // same visitor, same word, inside 10 minutes...
  araWindowMs: 5 * 60 * 1000,       // auto reject: +50% inside 5 minutes
  araLimit: 1.5,
  haltMs: 10 * 60 * 1000,           // ...halts trading in the word for 10 minutes
  minHeat: 0.001,
});

/** Demand left after `elapsedMs` of exponential decay. */
export function decayHeat(heat, elapsedMs) {
  if (heat <= 0 || elapsedMs <= 0) return Math.max(0, heat);
  const h = heat * Math.pow(0.5, elapsedMs / RULES.halfLifeMs);
  return h < RULES.minHeat ? 0 : h;
}

/** Price for a given demand. Monotonic, starts at basePrice when heat = 0. */
export function priceFor(heat) {
  const p = RULES.basePrice * Math.pow(1 + Math.max(0, heat) / RULES.heatScale, RULES.priceExponent);
  return Math.round(p * 100) / 100;
}

/**
 * Weight of one mention. The k-th repeat by the same visitor inside the
 * repeat window counts 1/(k+1), so one person cannot pump a word alone.
 */
export function mentionWeight({ blueChip, repeats }) {
  const base = blueChip ? RULES.blueChipWeight : 1;
  return base / (1 + Math.max(0, repeats));
}

export const pct = (price, ref) => (ref > 0 ? ((price - ref) / ref) * 100 : 0);
export const round2 = (n) => Math.round(n * 100) / 100;
