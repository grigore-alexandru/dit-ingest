/**
 * Flow-line particle density is proportional to real throughput: one particle per
 * BYTES_PER_PARTICLE transferred, emitted at a constant travel speed, capped for rendering cost.
 * Zero throughput (or no live data) → zero particles; nothing is animated without data.
 */
export const BYTES_PER_PARTICLE = 8_000_000; // 8 MB → 100 MB/s = 12.5 particles/s
export const MAX_PARTICLES_PER_SEC = 60;
/** Seconds for a particle to cross a flow line (constant, so on-screen density ∝ emission rate). */
export const PARTICLE_TRAVEL_SEC = 1.6;

export function particlesPerSecond(bytesPerSec: number | null): number {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return 0;
  return Math.min(MAX_PARTICLES_PER_SEC, bytesPerSec / BYTES_PER_PARTICLE);
}

/** Expected number of particles visible on a line at a steady rate. */
export function visibleParticles(bytesPerSec: number | null): number {
  return particlesPerSecond(bytesPerSec) * PARTICLE_TRAVEL_SEC;
}

/**
 * Deterministic emitter: accumulates fractional particles over `dtSec`, returns how many to spawn
 * now and the carried remainder.
 */
export function emit(
  carry: number,
  bytesPerSec: number | null,
  dtSec: number,
): { spawn: number; carry: number } {
  const rate = particlesPerSecond(bytesPerSec);
  if (rate === 0 || dtSec <= 0) return { spawn: 0, carry: rate === 0 ? 0 : carry };
  const total = carry + rate * Math.min(dtSec, 0.25); // clamp long frames (tab in background)
  const spawn = Math.floor(total);
  return { spawn, carry: total - spawn };
}
