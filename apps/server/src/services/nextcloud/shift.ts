import type { EventDTO } from '@postwerk/shared';

export interface EventTime {
  allDay: boolean;
  /** ganztägig YYYY-MM-DD (Ende exklusiv), sonst lokale Uhrzeit YYYY-MM-DDTHH:mm in `timezone` */
  start: string;
  end: string;
  timezone: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Wanduhrzeit als Zahl (Minuten, als wäre sie UTC) – Differenzen sind so unabhängig von Sommerzeit */
function wall(local: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(local);
  if (!m) throw new Error(`Ungültige Zeit: ${local}`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0)) / 60_000;
}

function fromWall(minutes: number, withTime: boolean): string {
  const d = new Date(minutes * 60_000);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return withTime ? `${date}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : date;
}

/** ISO-Zeitpunkt als lokale Uhrzeit YYYY-MM-DDTHH:mm in einer Zeitzone */
export function localIn(iso: string, timezone: string): string {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch {
    fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  }
  const p = Object.fromEntries(fmt.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/**
 * Neue Zeit des Serienbeginns, wenn ein Einzeltermin (`occurrence`) einer Serie auf `moved`
 * gezogen und „alle Termine“ gewählt wurde: Serienbeginn um dieselbe Wanduhr-Differenz
 * verschieben, Dauer aus `moved` übernehmen.
 */
export function shiftSeries(series: EventDTO, occurrence: EventDTO, moved: EventTime): EventTime {
  // Wechsel zwischen ganztägig und mit Uhrzeit: nicht verschiebbar, Zeit wie angegeben
  if (series.allDay !== moved.allDay || occurrence.allDay !== moved.allDay) return moved;
  const tz = moved.timezone || 'UTC';
  const local = (v: string) => (moved.allDay ? v : localIn(v, tz));
  const delta = wall(moved.start) - wall(local(occurrence.start));
  const duration = wall(moved.end) - wall(moved.start);
  const start = wall(local(series.start)) + delta;
  return { allDay: moved.allDay, timezone: tz, start: fromWall(start, !moved.allDay), end: fromWall(start + duration, !moved.allDay) };
}
