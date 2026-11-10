const formatters = new Map<string, Intl.DateTimeFormat>();

/** UTC epoch ms → "YYYY-MM-DDTHH:mm:ss" wall clock in an IANA zone. */
export function localIn(ms: number, zone: string): string {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(zone, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(new Date(ms))) p[part.type] = part.value;
  return `${p.year ?? ''}-${p.month ?? ''}-${p.day ?? ''}T${p.hour ?? ''}:${p.minute ?? ''}:${p.second ?? ''}`;
}

/** Project day of a local wall clock with a day cutoff ("04:00"): times before the cutoff belong to the previous day. */
export function projectDay(local: string, cutoff: string): string {
  const [h, m] = cutoff.split(':').map(Number);
  const asUtc = Date.parse(`${local}Z`) - ((h ?? 0) * 60 + (m ?? 0)) * 60_000;
  return new Date(asUtc).toISOString().slice(0, 10);
}

export function dayNumber(day: string, startDate: string): number {
  return (
    Math.round(
      (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000,
    ) + 1
  );
}

/** "2026-11-05" → "05.11.2026" */
export function euroDate(day: string): string {
  const [y, m, d] = day.split('-');
  return `${d ?? ''}.${m ?? ''}.${y ?? ''}`;
}

export function dayLabel(day: string, startDate: string): string {
  const n = Math.max(0, dayNumber(day, startDate));
  return `Day ${String(n).padStart(2, '0')} - ${euroDate(day)}`;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export function monthLabel(startDate: string): string {
  const [y, m] = startDate.split('-');
  return `${MONTHS[Number(m) - 1] ?? ''} ${y ?? ''}`;
}
