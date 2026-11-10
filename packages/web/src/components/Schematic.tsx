import type {
  DestinationProgress,
  DeviceKind,
  ProgressSnapshot,
  SourceProgress,
} from '@dit/shared';
import { buildFolderTree, flattenTree } from '../lib/folders.js';
import { formatBytes, formatRate } from '../lib/format.js';
import { DeviceGlyph } from './DeviceIcon.js';
import { FlowLine, type Pt } from './FlowLine.js';

export interface SchematicSource {
  volumeKey: string;
  title: string;
  subtitle: string;
  kind: DeviceKind;
  progress: SourceProgress | null;
}
export interface SchematicDestination {
  key: string;
  title: string;
  subtitle: string;
  kind: DeviceKind;
  progress: DestinationProgress | null;
}

const W = 1000;
const PAD = 20;
const SRC_X = PAD;
const SRC_W = 250;
const SRC_H = 92;
const DST_X = 580;
const DST_W = W - DST_X - PAD;
const DST_HEAD = 78;
const ROW_H = 21;
const GAP = 18;

const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Line throughput: the destination's write rate, split by each source's share of the reads. */
export function lineRate(
  src: SourceProgress | null,
  dst: DestinationProgress | null,
  allSources: readonly SourceProgress[],
): number {
  if (!src || !dst) return 0;
  const total = allSources.reduce((s, x) => s + x.bytesPerSec, 0);
  if (total <= 0) return 0;
  return dst.bytesPerSec * (src.bytesPerSec / total);
}

/**
 * Live source → destination schematic. Sources on the left, destinations on the right with their
 * folder tree and "X of Y" counters; flow-line particles follow real throughput. When `live` is false
 * (engine disconnected / job not running) nothing moves.
 */
export function Schematic({
  sources,
  destinations,
  snapshot,
  live,
}: {
  sources: SchematicSource[];
  destinations: SchematicDestination[];
  snapshot: ProgressSnapshot | null;
  live: boolean;
}) {
  const srcY = sources.map((_, i) => PAD + i * (SRC_H + GAP));
  const srcBottom = PAD + sources.length * (SRC_H + GAP);
  let y: number;
  const trees = destinations.map((d) => flattenTree(buildFolderTree(d.progress?.folders ?? [])));
  const dstY: number[] = [];
  y = PAD;
  for (let i = 0; i < destinations.length; i++) {
    dstY.push(y);
    y += DST_HEAD + (trees[i]?.length ?? 0) * ROW_H + (trees[i]?.length ? 10 : 0) + GAP;
  }
  const height = Math.max(srcBottom, y, 240) + PAD - GAP;
  const allSrc = snapshot?.sources ?? [];

  return (
    <svg
      className="schematic"
      viewBox={`0 0 ${String(W)} ${String(height)}`}
      role="img"
      aria-label="Source to destination schematic"
    >
      {sources.map((s, si) =>
        destinations.map((d, di) => {
          const from: Pt = { x: SRC_X + SRC_W, y: (srcY[si] ?? 0) + SRC_H / 2 };
          const to: Pt = { x: DST_X, y: (dstY[di] ?? 0) + 34 };
          const rate = live ? lineRate(s.progress, d.progress, allSrc) : null;
          return (
            <FlowLine key={`${s.volumeKey}>${d.key}`} from={from} to={to} bytesPerSec={rate} />
          );
        }),
      )}

      {sources.map((s, i) => {
        const y0 = srcY[i] ?? 0;
        const p = s.progress;
        const frac = p && p.bytesTotal > 0 ? p.bytesRead / p.bytesTotal : 0;
        return (
          <g key={s.volumeKey} data-testid={`src-${s.volumeKey}`}>
            <rect className="node" x={SRC_X} y={y0} width={SRC_W} height={SRC_H} rx={4} />
            <DeviceGlyph kind={s.kind} x={SRC_X + 12} y={y0 + 14} size={30} />
            <text className="sv-title" x={SRC_X + 54} y={y0 + 27}>
              {trunc(s.title, 22)}
            </text>
            <text className="sv-sub" x={SRC_X + 54} y={y0 + 44}>
              {trunc(s.subtitle, 30)}
            </text>
            <text className="sv-num" x={SRC_X + 12} y={y0 + 68}>
              {p ? `${formatBytes(p.bytesRead)} / ${formatBytes(p.bytesTotal)}` : '—'}
            </text>
            <text className="sv-num sv-strong" x={SRC_X + SRC_W - 12} y={y0 + 68} textAnchor="end">
              {live && p ? formatRate(p.bytesPerSec) : '—'}
            </text>
            <rect className="sv-track" x={SRC_X + 12} y={y0 + 77} width={SRC_W - 24} height={3} />
            <rect
              className="sv-fill"
              x={SRC_X + 12}
              y={y0 + 77}
              width={(SRC_W - 24) * frac}
              height={3}
            />
          </g>
        );
      })}

      {destinations.map((d, i) => {
        const y0 = dstY[i] ?? 0;
        const p = d.progress;
        const rows = trees[i] ?? [];
        const h = DST_HEAD + rows.length * ROW_H + (rows.length ? 10 : 0);
        const frac = p && p.bytesTotal > 0 ? p.bytesDone / p.bytesTotal : 0;
        return (
          <g key={d.key} data-testid={`dst-${d.key}`}>
            <rect className="node" x={DST_X} y={y0} width={DST_W} height={h} rx={4} />
            <DeviceGlyph kind={d.kind} x={DST_X + 12} y={y0 + 14} size={30} />
            <text className="sv-title" x={DST_X + 54} y={y0 + 27}>
              {trunc(d.title, 30)}
            </text>
            <text className="sv-sub" x={DST_X + 54} y={y0 + 44}>
              {trunc(d.subtitle, 44)}
            </text>
            <text className="sv-num sv-strong" x={DST_X + DST_W - 12} y={y0 + 27} textAnchor="end">
              {live && p ? formatRate(p.bytesPerSec) : '—'}
            </text>
            <text className="sv-num" x={DST_X + DST_W - 12} y={y0 + 44} textAnchor="end">
              {p ? `${String(p.filesDone)} of ${String(p.filesTotal)} files` : ''}
            </text>
            <rect className="sv-track" x={DST_X + 12} y={y0 + 60} width={DST_W - 24} height={3} />
            <rect
              className="sv-fill"
              x={DST_X + 12}
              y={y0 + 60}
              width={(DST_W - 24) * frac}
              height={3}
            />
            {rows.map(({ node, depth }, r) => {
              const ry = y0 + DST_HEAD + r * ROW_H;
              const complete = node.total > 0 && node.done === node.total;
              const barW = 56;
              return (
                <g
                  key={node.path}
                  className={complete ? 'sv-row done' : 'sv-row'}
                  data-testid={`folder-${node.path}`}
                >
                  <line
                    className="sv-sep"
                    x1={DST_X + 12}
                    x2={DST_X + DST_W - 12}
                    y1={ry - 4}
                    y2={ry - 4}
                  />
                  <path
                    className="sv-folder"
                    d={`M${String(DST_X + 14 + depth * 14)} ${String(ry + 1)}h4l1.5 1.5h5.5v6h-11z`}
                  />
                  <text className="sv-row-name" x={DST_X + 32 + depth * 14} y={ry + 9}>
                    {trunc(node.name, 40 - depth * 2)}
                  </text>
                  <text
                    className={complete ? 'sv-num' : 'sv-num sv-count-live'}
                    x={DST_X + DST_W - 82}
                    y={ry + 9}
                    textAnchor="end"
                  >
                    {`${String(node.done)} of ${String(node.total)}`}
                  </text>
                  <rect
                    className="sv-track"
                    x={DST_X + DST_W - 12 - barW}
                    y={ry + 3}
                    width={barW}
                    height={3}
                  />
                  <rect
                    className="sv-fill"
                    x={DST_X + DST_W - 12 - barW}
                    y={ry + 3}
                    width={node.total > 0 ? (barW * node.done) / node.total : 0}
                    height={3}
                  />
                </g>
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}
