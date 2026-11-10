import { useEffect, useRef } from 'react';
import { emit, PARTICLE_TRAVEL_SEC } from '../lib/particles.js';

export interface Pt {
  x: number;
  y: number;
}

/** Point on the horizontal-tangent cubic from a to b at t∈[0,1]. */
export function curvePoint(a: Pt, b: Pt, t: number): Pt {
  const mx = (a.x + b.x) / 2;
  const u = 1 - t;
  const x = u * u * u * a.x + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * b.x;
  const y = u * u * u * a.y + 3 * u * u * t * a.y + 3 * u * t * t * b.y + t * t * t * b.y;
  return { x, y };
}

export function curvePath(a: Pt, b: Pt): string {
  const mx = (a.x + b.x) / 2;
  return `M${String(a.x)} ${String(a.y)} C${String(mx)} ${String(a.y)} ${String(mx)} ${String(b.y)} ${String(b.x)} ${String(b.y)}`;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Source → destination line. Particles are emitted at a rate proportional to `bytesPerSec`
 * (see lib/particles) and travel at constant speed; null/0 throughput draws no particles.
 * Particles are drawn imperatively (no React re-render per frame).
 */
export function FlowLine({
  from,
  to,
  bytesPerSec,
}: {
  from: Pt;
  to: Pt;
  bytesPerSec: number | null;
}) {
  const layer = useRef<SVGGElement>(null);
  const rateRef = useRef(bytesPerSec);
  useEffect(() => {
    rateRef.current = bytesPerSec;
  }, [bytesPerSec]);
  const active = bytesPerSec !== null && bytesPerSec > 0;
  const { x: ax, y: ay } = from;
  const { x: bx, y: by } = to;

  useEffect(() => {
    const a = { x: ax, y: ay };
    const b = { x: bx, y: by };
    const g = layer.current;
    if (!g || typeof requestAnimationFrame === 'undefined') return;
    if (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;
    const particles: { t: number; el: SVGCircleElement }[] = [];
    let carry = 0;
    let last = performance.now();
    let raf = requestAnimationFrame(function frame(now) {
      const dt = (now - last) / 1000;
      last = now;
      const rate = rateRef.current;
      if (rate === null || rate <= 0) {
        // No data → no motion. Clear immediately rather than letting particles drain.
        for (const p of particles) p.el.remove();
        particles.length = 0;
        carry = 0;
      } else {
        const out = emit(carry, rate, dt);
        carry = out.carry;
        for (let i = 0; i < out.spawn; i++) {
          const el = document.createElementNS(SVG_NS, 'circle');
          el.setAttribute('r', '2.2');
          el.setAttribute('class', 'particle');
          g.appendChild(el);
          // Spread spawns within the frame so bursts don't stack on one point.
          particles.push({
            t: (i / Math.max(1, out.spawn)) * (Math.min(dt, 0.25) / PARTICLE_TRAVEL_SEC),
            el,
          });
        }
        for (let i = particles.length - 1; i >= 0; i--) {
          const p = particles[i];
          if (!p) continue;
          p.t += Math.min(dt, 0.25) / PARTICLE_TRAVEL_SEC;
          if (p.t >= 1) {
            p.el.remove();
            particles.splice(i, 1);
            continue;
          }
          const pt = curvePoint(a, b, p.t);
          p.el.setAttribute('cx', pt.x.toFixed(1));
          p.el.setAttribute('cy', pt.y.toFixed(1));
        }
      }
      raf = requestAnimationFrame(frame);
    });
    return () => {
      cancelAnimationFrame(raf);
      for (const p of particles) p.el.remove();
    };
  }, [ax, ay, bx, by]);

  return (
    <g>
      <path d={curvePath(from, to)} className={active ? 'flow flow-active' : 'flow'} />
      <g ref={layer} />
    </g>
  );
}
