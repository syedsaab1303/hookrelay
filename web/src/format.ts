/** Small display helpers. Times are shown in the viewer's local time zone. */

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

export function formatClock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** 850 ms, 4.2 s, 3 min 5 s, 1 h 2 min. */
export function formatDuration(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < 1000) return `${Math.round(abs)} ms`;
  if (abs < 60_000) return `${(abs / 1000).toFixed(abs < 10_000 ? 1 : 0)} s`;
  if (abs < 3_600_000) {
    const min = Math.floor(abs / 60_000);
    const sec = Math.round((abs % 60_000) / 1000);
    return sec ? `${min} min ${sec} s` : `${min} min`;
  }
  const h = Math.floor(abs / 3_600_000);
  const min = Math.round((abs % 3_600_000) / 60_000);
  return min ? `${h} h ${min} min` : `${h} h`;
}

/** "in 12 s" or "3 min ago", relative to `now`. */
export function relative(iso: string, now: number = Date.now()): string {
  const diff = Date.parse(iso) - now;
  if (Math.abs(diff) < 1000) return 'now';
  return diff > 0 ? `in ${formatDuration(diff)}` : `${formatDuration(diff)} ago`;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}

export function percent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return '—';
  return `${(rate * 100).toFixed(rate === 1 || rate === 0 ? 0 : 1)}%`;
}

const compactFormat = new Intl.NumberFormat(undefined, { notation: 'compact' });
const fullFormat = new Intl.NumberFormat();

/** 1,284 under 10,000; 12K above. */
export function count(n: number): string {
  return n < 10_000 ? fullFormat.format(n) : compactFormat.format(n);
}
