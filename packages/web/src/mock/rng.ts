/** Small deterministic PRNG (mulberry32) so mock data is identical on every load and in tests. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic UUID v4-shaped id from a name. */
export function mockUuid(name: string): string {
  const r = rng(hashString(name));
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(r() * 4)] ?? '8'}${hex(3)}-${hex(12)}`;
}

/** Deterministic lowercase hex of `len` chars (fake hashes). */
export function mockHex(name: string, len: number): string {
  const r = rng(hashString(name));
  return Array.from({ length: len }, () => Math.floor(r() * 16).toString(16)).join('');
}
