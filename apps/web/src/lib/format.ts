/** Formatting helpers shared by every panel. Values are formatted defensively: telemetry can be missing or null. */

export function formatNumber(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '--';
  const abs = Math.abs(value);
  if (abs >= 100_000) return `${Math.round(value / 1000).toLocaleString('en-US')}k`;
  if (abs >= 1000) return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '--';
  return Math.round(value).toLocaleString('en-US');
}

export function formatPercent(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '--';
  return `${value.toFixed(digits)}%`;
}

/** Simulated-millisecond timestamp -> local wall clock. */
export function formatClock(ts: number | null | undefined): string {
  if (!ts) return '--:--:--';
  const date = new Date(ts);
  return date.toLocaleTimeString('en-GB', { hour12: false });
}

export function formatDateTime(ts: number | null | undefined): string {
  if (!ts) return '--';
  const date = new Date(ts);
  return `${date.toLocaleDateString('en-GB')} ${date.toLocaleTimeString('en-GB', { hour12: false })}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '--';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes}m ${s % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function formatAge(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return 'never';
  return `${formatDuration((now - ts) / 1000)} ago`;
}

export function formatValue(value: unknown, unit?: string | null): string {
  if (value === null || value === undefined) return '--';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') {
    const text = Number.isInteger(value) ? formatInt(value) : formatNumber(value, 2);
    return unit ? `${text} ${unit}` : text;
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Telemetry freshness -> a colour intent the panels already understand. */
export function freshnessIntent(stalenessS: number | null, warnS = 180, badS = 600): 'good' | 'warn' | 'bad' | 'neutral' {
  if (stalenessS === null) return 'neutral';
  if (stalenessS > badS) return 'bad';
  if (stalenessS > warnS) return 'warn';
  return 'good';
}
