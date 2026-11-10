import { nfc } from './text.js';

export type SanitizeReason =
  'forbidden-char' | 'control-char' | 'trailing-dot-or-space' | 'reserved-name' | 'empty';

export interface SanitizeResult {
  value: string;
  /** True when the visible name differs from the (NFC) input; the preview must show it. */
  changed: boolean;
  reasons: SanitizeReason[];
  /** Human-readable note for the preview, null when unchanged. */
  note: string | null;
}

/** Characters Windows forbids in a name, plus both path separators. */
const FORBIDDEN_CHARS = new Set([':', '?', '*', '"', '<', '>', '|', '\\', '/']);
const REPLACEMENT = '-';
const RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((i) => [`COM${String(i)}`, `LPT${String(i)}`]),
]);

const REASON_TEXT: Record<SanitizeReason, string> = {
  'forbidden-char': 'forbidden characters replaced',
  'control-char': 'control characters removed',
  'trailing-dot-or-space': 'trailing dots/spaces removed',
  'reserved-name': 'Windows reserved name altered',
  empty: 'empty name replaced',
};

/** True when `name` (or its part before the first dot) is a Windows reserved device name. */
export function isReservedName(name: string): boolean {
  const dot = name.indexOf('.');
  const base = (dot === -1 ? name : name.slice(0, dot)).trimEnd();
  return RESERVED_NAMES.has(base.toUpperCase());
}

/**
 * Makes one path segment (a folder or file name) valid on both macOS and Windows:
 * NFC; `: ? * " < > |` and `\` `/` → `-`; control characters removed; trailing dots and spaces
 * removed; reserved names (CON, PRN, AUX, NUL, COM1–9, LPT1–9, also with an extension) get `_`
 * appended to their base name. Returns the value plus a visible note when anything changed.
 */
export function sanitizeSegment(input: string): SanitizeResult {
  const original = nfc(input);
  const reasons = new Set<SanitizeReason>();

  let value = '';
  for (const ch of original) {
    if (FORBIDDEN_CHARS.has(ch)) {
      value += REPLACEMENT;
      reasons.add('forbidden-char');
    } else if (ch.charCodeAt(0) < 0x20 || ch === '\u007f') {
      reasons.add('control-char');
    } else {
      value += ch;
    }
  }

  const trimmed = value.replace(/[. ]+$/u, '');
  if (trimmed !== value) reasons.add('trailing-dot-or-space');
  value = trimmed;

  if (value === '') {
    value = '_';
    reasons.add('empty');
  }

  if (isReservedName(value)) {
    const dot = value.indexOf('.');
    value = dot === -1 ? `${value}_` : `${value.slice(0, dot)}_${value.slice(dot)}`;
    reasons.add('reserved-name');
  }

  const list = [...reasons];
  const changed = value !== original;
  return {
    value,
    changed,
    reasons: list,
    note: changed
      ? `"${original}" → "${value}" (${list.map((r) => REASON_TEXT[r]).join(', ')})`
      : null,
  };
}
