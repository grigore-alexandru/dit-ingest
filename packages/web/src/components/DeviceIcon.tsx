import type { DeviceKind } from '@dit/shared';
import type { ReactElement } from 'react';

const S = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinejoin: 'round' as const,
  strokeLinecap: 'round' as const,
};

/** Custom 32×32 line icons, auto-selected from the engine's device classification. */
const PATHS: Record<DeviceKind, ReactElement> = {
  'sd-card': (
    <g {...S}>
      <path d="M9 4h11l5 5v19H9z" />
      <path d="M12.5 4v4M15.5 4v4M18.5 4v4" />
      <rect x="12" y="15" width="10" height="8" />
    </g>
  ),
  ssd: (
    <g {...S}>
      <rect x="6" y="5" width="20" height="22" rx="3" />
      <path d="M12 27v-2.5h8V27" />
      <path d="M10 11h12M10 14h8" />
      <circle cx="22" cy="20" r="1" fill="currentColor" stroke="none" />
    </g>
  ),
  hdd: (
    <g {...S}>
      <rect x="5" y="4" width="22" height="24" rx="2" />
      <circle cx="16" cy="14" r="6.5" />
      <circle cx="16" cy="14" r="1.5" />
      <path d="M21 22.5l-4.2-7" />
      <path d="M9 24.5h4" />
    </g>
  ),
  'internal-laptop': (
    <g {...S}>
      <rect x="7" y="7" width="18" height="12" rx="1" />
      <path d="M3.5 24h25l-2-4h-21z" />
      <path d="M14 22h4" />
    </g>
  ),
  'internal-desktop': (
    <g {...S}>
      <rect x="4" y="5" width="24" height="16" rx="1.5" />
      <path d="M13 21l-1.5 5h9L19 21" />
      <path d="M10 26h12" />
    </g>
  ),
  network: (
    <g {...S}>
      <rect x="6" y="5" width="20" height="8" rx="1" />
      <path d="M16 13v6M8 23h16M16 19v4" />
      <circle cx="10" cy="9" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="8" cy="23" r="1.8" />
      <circle cx="24" cy="23" r="1.8" />
    </g>
  ),
  'disk-image': (
    <g {...S}>
      <path d="M8 4h11l5 5v19H8z" />
      <path d="M19 4v5h5" />
      <circle cx="16" cy="18" r="5" />
      <circle cx="16" cy="18" r="1.2" />
    </g>
  ),
  unknown: (
    <g {...S}>
      <rect x="6" y="6" width="20" height="20" rx="2" />
      <path d="M13 13a3 3 0 1 1 4.2 2.8c-.8.4-1.2 1-1.2 1.9V19" />
      <circle cx="16" cy="22.5" r="0.9" fill="currentColor" stroke="none" />
    </g>
  ),
};

export const DEVICE_LABEL: Record<DeviceKind, string> = {
  'sd-card': 'SD card',
  ssd: 'SSD',
  hdd: 'HDD',
  'internal-laptop': 'Laptop internal disk',
  'internal-desktop': 'Desktop internal disk',
  network: 'Network volume',
  'disk-image': 'Disk image',
  unknown: 'Unknown device',
};

export function DeviceIcon({ kind, size = 32 }: { kind: DeviceKind; size?: number }) {
  return (
    <svg
      className="devicon"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role="img"
      aria-label={DEVICE_LABEL[kind]}
    >
      {PATHS[kind]}
    </svg>
  );
}

/** Same icon drawn inside an outer SVG (schematic) at x,y. */
export function DeviceGlyph({
  kind,
  x,
  y,
  size = 32,
}: {
  kind: DeviceKind;
  x: number;
  y: number;
  size?: number;
}) {
  return (
    <g
      transform={`translate(${String(x)} ${String(y)}) scale(${String(size / 32)})`}
      className="devicon"
      aria-label={DEVICE_LABEL[kind]}
    >
      {PATHS[kind]}
    </g>
  );
}
