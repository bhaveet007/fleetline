// Small seeded generator. Integer-only so Go and TypeScript give the same stream.
export interface Rng { s: number }

export function nextU32(r: Rng): number {
  r.s = (r.s + 0x6d2b79f5) >>> 0;
  let t = r.s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t = (t ^ (t + Math.imul(t ^ (t >>> 7), t | 61))) | 0;
  return (t ^ (t >>> 14)) >>> 0;
}

/** Integer in [0, n). */
export const below = (r: Rng, n: number): number => nextU32(r) % n;

/** True with a probability of p in 1000. */
export const chance = (r: Rng, perMille: number): boolean => below(r, 1000) < perMille;
