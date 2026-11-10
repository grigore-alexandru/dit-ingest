import { hashString, rng } from './rng.js';

/** Flat, deterministic placeholder "photo" (horizon, sun, hills, buildings) as SVG markup. */
export function thumbnailSvg(id: string): string {
  const r = rng(hashString(id));
  const tone = (base: number, spread: number) => {
    const v = Math.round(base + (r() - 0.5) * spread);
    return `rgb(${String(v)},${String(v + 2)},${String(v + 6)})`;
  };
  const w = 160;
  const h = 107;
  const horizon = 45 + r() * 30;
  const parts: string[] = [
    `<rect width="${String(w)}" height="${String(h)}" fill="${tone(200, 60)}"/>`,
    `<circle cx="${String(20 + r() * 120)}" cy="${String(15 + r() * 25)}" r="${String(6 + r() * 8)}" fill="${tone(240, 20)}"/>`,
  ];
  let x = 0;
  while (x < w) {
    const bw = 8 + r() * 22;
    const bh = 10 + r() * 35;
    parts.push(
      `<rect x="${x.toFixed(1)}" y="${(horizon - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" fill="${tone(110, 50)}"/>`,
    );
    x += bw + r() * 4;
  }
  parts.push(
    `<rect y="${horizon.toFixed(1)}" width="${String(w)}" height="${(h - horizon).toFixed(1)}" fill="${tone(70, 40)}"/>`,
  );
  if (id.includes('video')) {
    parts.push(`<path d="M72 42 L92 53.5 L72 65 Z" fill="rgba(255,255,255,0.85)"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(w)} ${String(h)}">${parts.join('')}</svg>`;
}
