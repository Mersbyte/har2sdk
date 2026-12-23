/** Seeded randomness: everything the fuzzer does follows from one number, so a failure is reproduced from its seed. */
export interface Rng {
  next(): number;
  int(lo: number, hi: number): number;
  pick<T>(xs: readonly T[]): T;
  chance(p: number): boolean;
  /** A random subset, in the original order. */
  some<T>(xs: readonly T[], p: number): T[];
  shuffle<T>(xs: readonly T[]): T[];
  chars(n: number, alphabet: string): string;
}

export function rng(seed: number): Rng {
  // Spread neighbouring seeds: seed 1 and seed 2 must not start alike.
  let a = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  return {
    next,
    int,
    pick,
    chance: (p) => next() < p,
    some: (xs, p) => xs.filter(() => next() < p),
    shuffle: (xs) => xs.map((x) => [next(), x] as const).sort((p, q) => p[0] - q[0]).map(([, x]) => x),
    chars: (n, alphabet) => Array.from({ length: n }, () => pick([...alphabet])).join(""),
  };
}
