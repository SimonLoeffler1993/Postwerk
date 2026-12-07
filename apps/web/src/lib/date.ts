import type { EventInstanceDTO } from '@postwerk/shared';
import { locale } from './format';

export const DAY_MS = 86_400_000;

const pad = (n: number) => String(n).padStart(2, '0');

/** Lokales Datum als YYYY-MM-DD */
export function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Lokale Uhrzeit als HH:mm */
export function hm(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** YYYY-MM-DD → lokale Mitternacht */
export function parseYmd(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function addDays(d: Date, n: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

export function addMonths(d: Date, n: number): Date {
  const x = new Date(d.getFullYear(), d.getMonth() + n, 1);
  // Tag beibehalten, soweit der Monat ihn hat
  x.setDate(Math.min(d.getDate(), new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate()));
  return x;
}

export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Wochenbeginn Montag */
export function startOfWeek(d: Date): Date {
  const x = startOfDay(d);
  return addDays(x, -((x.getDay() + 6) % 7));
}

export function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

export function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** ISO-Kalenderwoche */
export function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - y0.getTime()) / DAY_MS + 1) / 7);
}

/** Beginn/Ende eines Termins als lokale Date-Objekte (ganztägig: Mitternacht, Ende exklusiv) */
export function eventBounds(e: Pick<EventInstanceDTO, 'start' | 'end' | 'allDay'>): { start: Date; end: Date } {
  if (e.allDay) {
    const start = parseYmd(e.start);
    let end = parseYmd(e.end);
    if (end <= start) end = addDays(start, 1);
    return { start, end };
  }
  return { start: new Date(e.start), end: new Date(e.end) };
}

/** Termin berührt den Tag d */
export function onDay(e: EventInstanceDTO, d: Date): boolean {
  const { start, end } = eventBounds(e);
  const s = startOfDay(d);
  const n = addDays(s, 1);
  if (e.allDay) return start < n && end > s;
  return start < n && (end > s || (end.getTime() === start.getTime() && start >= s));
}

export function fmt(d: Date, opts: Intl.DateTimeFormatOptions): string {
  return d.toLocaleString(locale(), opts);
}

export function fmtTime(d: Date): string {
  return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
}

/** Wochentagsnamen ab Montag (kurz) */
export function weekdayNames(style: 'short' | 'narrow' = 'short'): string[] {
  const mon = new Date(2024, 0, 1); // ein Montag
  return Array.from({ length: 7 }, (_, i) => addDays(mon, i).toLocaleDateString(locale(), { weekday: style }));
}

/** Zeitzone des Browsers */
export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}
