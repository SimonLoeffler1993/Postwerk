import { randomUUID } from 'node:crypto';
import ICAL from 'ical.js';
import { tzlib_get_ical_block, tzlib_get_timezones } from 'timezones-ical-library';
import type { AddressDTO, AttendeeDTO, AttendeeRole, EventInput, PartStat, RecurrenceDTO } from '@postwerk/shared';
import { badRequest } from '../../lib/errors.js';

type Component = InstanceType<typeof ICAL.Component>;
type Property = InstanceType<typeof ICAL.Property>;
type Time = InstanceType<typeof ICAL.Time>;
type Timezone = InstanceType<typeof ICAL.Timezone>;

export const PRODID = '-//Postwerk//Postwerk//DE';
const DAY_MS = 86_400_000;
/** Sicherheitsgrenze für die Serien-Expansion */
const MAX_ITERATIONS = 50_000;

/* ------------------------------- Zeitzonen ------------------------------- */

let knownZones: Set<string> | null = null;
function libraryZones(): Set<string> {
  if (!knownZones) {
    const list = tzlib_get_timezones();
    knownZones = new Set(Array.isArray(list) ? list : (JSON.parse(list) as string[]));
  }
  return knownZones;
}

/** VTIMEZONE-Block aus der Zeitzonen-Bibliothek (null = unbekannt) */
function vtimezoneComponent(tzid: string): Component | null {
  if (!libraryZones().has(tzid)) return null;
  const r = tzlib_get_ical_block(tzid);
  const block = Array.isArray(r) ? r[0] : null;
  if (!block?.includes('BEGIN:VTIMEZONE')) return null;
  return new ICAL.Component(ICAL.parse(`BEGIN:VCALENDAR\r\n${block}\r\nEND:VCALENDAR`)).getFirstSubcomponent('vtimezone');
}

/** Zeitzone für Berechnungen bereitstellen (eingebettete VTIMEZONE hat Vorrang) */
export function ensureTimezone(tzid: string): Timezone | null {
  if (tzid === 'UTC' || tzid === 'Etc/UTC' || tzid === 'Z') return ICAL.Timezone.utcTimezone;
  if (ICAL.TimezoneService.has(tzid)) return ICAL.TimezoneService.get(tzid) ?? null;
  const comp = vtimezoneComponent(tzid);
  if (!comp) return null;
  ICAL.TimezoneService.register(comp);
  return ICAL.TimezoneService.get(tzid) ?? null;
}

function registerTimezones(cal: Component, raw: string) {
  for (const vtz of cal.getAllSubcomponents('vtimezone')) {
    const id = vtz.getFirstPropertyValue('tzid');
    if (typeof id === 'string' && !ICAL.TimezoneService.has(id)) ICAL.TimezoneService.register(vtz);
  }
  // TZIDs ohne eingebettete Definition (kommt vor) aus der Bibliothek nachladen
  for (const m of raw.matchAll(/TZID=("?)([^;:"\r\n]+)\1/g)) ensureTimezone(m[2]);
}

/* -------------------------------- Parsen -------------------------------- */

export interface ParsedCalendar {
  cal: Component;
  /** Hauptereignis (ohne RECURRENCE-ID); fehlt bei Einladungen zu einem Einzeltermin */
  master: Component | null;
  overrides: Component[];
}

export function parseCalendar(raw: string): ParsedCalendar {
  let cal: Component;
  try {
    cal = new ICAL.Component(ICAL.parse(raw));
  } catch {
    throw badRequest('Kalenderdaten konnten nicht gelesen werden');
  }
  if (cal.name !== 'vcalendar') throw badRequest('Keine Kalenderdaten');
  registerTimezones(cal, raw);
  const vevents = cal.getAllSubcomponents('vevent');
  return {
    cal,
    master: vevents.find((v) => !v.hasProperty('recurrence-id')) ?? null,
    overrides: vevents.filter((v) => v.hasProperty('recurrence-id')),
  };
}

/* ------------------------------- Zeitwerte ------------------------------- */

/** Zeitpunkt in ms; ganztägige Daten als UTC-Mitternacht */
export function instant(t: Time): number {
  if (t.isDate) return Date.UTC(t.year, t.month - 1, t.day);
  return t.toJSDate().getTime();
}

/** DTO-Darstellung: YYYY-MM-DD bzw. ISO-Zeitpunkt in UTC */
export function timeString(t: Time): string {
  if (t.isDate) return dateString(t);
  return new Date(instant(t)).toISOString();
}

function dateString(t: Time): string {
  return `${String(t.year).padStart(4, '0')}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`;
}

function tzidOf(p: Property | null): string | null {
  if (!p) return null;
  const v = p.getFirstValue() as Time | null;
  if (v && !v.isDate && v.zone === ICAL.Timezone.utcTimezone) return 'UTC';
  const tzid = p.getParameter('tzid');
  return typeof tzid === 'string' ? tzid : null;
}

/** Beginn/Ende eines VEVENT (Ende aus DTEND, DURATION oder Standarddauer) */
function bounds(ev: Component): { start: Time; end: Time } | null {
  const start = ev.getFirstPropertyValue('dtstart') as Time | null;
  if (!start) return null;
  let end = ev.getFirstPropertyValue('dtend') as Time | null;
  if (!end) {
    const dur = ev.getFirstPropertyValue('duration') as InstanceType<typeof ICAL.Duration> | null;
    end = start.clone();
    if (dur) end.addDuration(dur);
    else if (start.isDate) end.day += 1;
  }
  return { start, end };
}

/** Lokale Uhrzeit "YYYY-MM-DDTHH:mm" bzw. Datum "YYYY-MM-DD" in ein ICAL.Time umwandeln */
function inputTime(value: string, allDay: boolean, tz: Timezone | null): Time {
  if (allDay) return ICAL.Time.fromDateString(value.slice(0, 10));
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) throw badRequest('Ungültige Zeitangabe');
  return ICAL.Time.fromData(
    { year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5], second: m[6] ? +m[6] : 0, isDate: false },
    tz ?? ICAL.Timezone.utcTimezone,
  );
}

function setTime(ev: Component, name: string, t: Time, tzid: string | null) {
  ev.removeAllProperties(name);
  const p = new ICAL.Property(name, ev);
  p.setValue(t);
  if (!t.isDate && tzid && tzid !== 'UTC') p.setParameter('tzid', tzid);
  ev.addProperty(p);
}

/** VTIMEZONE in den Kalender aufnehmen, falls noch nicht vorhanden */
function ensureVtimezone(cal: Component, tzid: string | null) {
  if (!tzid || tzid === 'UTC') return;
  if (cal.getAllSubcomponents('vtimezone').some((v) => v.getFirstPropertyValue('tzid') === tzid)) return;
  const comp = vtimezoneComponent(tzid);
  if (comp) cal.addSubcomponent(comp);
}

/** Recurrence-ID aus dem DTO-String im Format des DTSTART der Serie */
function parseRecurrenceId(value: string, master: Component): Time {
  const dt = master.getFirstProperty('dtstart');
  const start = dt?.getFirstValue() as Time | null;
  let t: Time;
  try {
    t = value.length === 10 ? ICAL.Time.fromDateString(value) : ICAL.Time.fromDateTimeString(value.replace(/Z$/, ''));
  } catch {
    throw badRequest('Ungültiger Einzeltermin');
  }
  if (value.endsWith('Z')) t.zone = ICAL.Timezone.utcTimezone;
  else if (start && !start.isDate && start.zone) t.zone = start.zone;
  return t;
}

/** RECURRENCE-ID als Zeichenkette (Schlüssel für Einzeltermine) */
export function recurrenceIdString(t: Time): string {
  if (t.isDate) return dateString(t);
  return t.toString();
}

function sameInstant(a: Time, b: Time) {
  return instant(a) === instant(b);
}

/* ------------------------------ Teilnehmer ------------------------------ */

const mailto = (v: unknown) => (typeof v === 'string' ? v.replace(/^mailto:/i, '').trim() : '');

function addressOf(p: Property): AddressDTO {
  const cn = p.getParameter('cn');
  return { address: mailto(p.getFirstValue()), ...(typeof cn === 'string' && cn ? { name: cn } : {}) };
}

export function organizerOf(ev: Component): AddressDTO | null {
  const p = ev.getFirstProperty('organizer');
  if (!p) return null;
  const a = addressOf(p);
  return a.address ? a : null;
}

export function attendeesOf(ev: Component): AttendeeDTO[] {
  return ev.getAllProperties('attendee').map((p) => {
    const a = addressOf(p);
    const ps = String(p.getParameter('partstat') ?? 'NEEDS-ACTION').toUpperCase() as PartStat;
    const role = String(p.getParameter('role') ?? 'REQ-PARTICIPANT').toUpperCase() as AttendeeRole;
    return { ...a, partstat: ps, role };
  });
}

export function partstatFor(ev: Component, addresses: Set<string>): PartStat | null {
  for (const a of attendeesOf(ev)) if (addresses.has(a.address.toLowerCase())) return a.partstat;
  return null;
}

/* ------------------------------- Expansion ------------------------------- */

export interface Instance {
  vevent: Component;
  start: Time;
  end: Time;
  recurrenceId: string | null;
  recurring: boolean;
}

/** Alle Termine eines Kalenderobjekts im Zeitraum [from, to) – Serien werden expandiert */
export function expand(p: ParsedCalendar, from: number, to: number, limit = 3000): Instance[] {
  const out: Instance[] = [];
  const overlaps = (s: Time, e: Time) => {
    const si = instant(s);
    let ei = instant(e);
    if (ei <= si) ei = si + (s.isDate ? DAY_MS : 0);
    return si < to && (ei > from || si >= from);
  };
  const push = (vevent: Component, start: Time, end: Time, recurrenceId: string | null, recurring: boolean) => {
    if (end.compare(start) <= 0 && start.isDate) {
      end = start.clone();
      end.day += 1;
    }
    out.push({ vevent, start, end, recurrenceId, recurring });
  };

  if (!p.master) {
    // nur Einzeltermine einer Serie (z.B. Einladung zu einem einzelnen Termin)
    for (const o of p.overrides) {
      const b = bounds(o);
      if (b && overlaps(b.start, b.end)) push(o, b.start, b.end, recurrenceIdString(o.getFirstPropertyValue('recurrence-id') as Time), true);
    }
    return out;
  }

  const event = new ICAL.Event(p.master);
  for (const o of p.overrides) event.relateException(o);
  if (!event.isRecurring()) {
    const b = bounds(p.master);
    if (b && overlaps(b.start, b.end)) push(p.master, b.start, b.end, null, false);
    return out;
  }

  const it = event.iterator();
  let next: Time | null;
  let guard = 0;
  while ((next = it.next()) && guard++ < MAX_ITERATIONS) {
    if (instant(next) >= to + DAY_MS) break;
    const d = event.getOccurrenceDetails(next);
    if (overlaps(d.startDate, d.endDate)) {
      push(d.item.component, d.startDate, d.endDate, recurrenceIdString(d.recurrenceId), true);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/* --------------------------- Lesen für das DTO --------------------------- */

const SIMPLE_FREQ = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
const WEEKDAYS = new Set(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']);

/** RRULE → einfache Wiederholung; komplexe Regeln als Text (`custom`) */
export function recurrenceOf(ev: Component): { recurrence: RecurrenceDTO | null; custom: string | null } {
  const p = ev.getFirstProperty('rrule');
  if (!p) return { recurrence: null, custom: null };
  const r = p.getFirstValue() as InstanceType<typeof ICAL.Recur>;
  const parts = Object.keys(r.parts ?? {});
  const byDay = (r.parts?.BYDAY as string[] | undefined) ?? [];
  const simple =
    SIMPLE_FREQ.has(r.freq) &&
    !ev.hasProperty('rdate') &&
    parts.every((k) => k === 'BYDAY') &&
    (byDay.length === 0 || (r.freq === 'WEEKLY' && byDay.every((d) => WEEKDAYS.has(d))));
  if (!simple) return { recurrence: null, custom: r.toString() };
  let until: string | null = null;
  if (r.until) {
    const u = r.until.clone();
    const start = ev.getFirstPropertyValue('dtstart') as Time | null;
    if (!u.isDate && start?.zone && start.zone !== ICAL.Timezone.utcTimezone) {
      until = dateString(u.convertToZone(start.zone));
    } else until = dateString(u);
  }
  return {
    recurrence: {
      freq: r.freq as RecurrenceDTO['freq'],
      interval: r.interval || 1,
      ...(byDay.length ? { byDay } : {}),
      until,
      count: r.count ?? null,
    },
    custom: null,
  };
}

export function reminderOf(ev: Component): number | null {
  for (const a of ev.getAllSubcomponents('valarm')) {
    const trig = a.getFirstProperty('trigger');
    const v = trig?.getFirstValue();
    if (v instanceof ICAL.Duration && String(trig?.getParameter('related') ?? 'START').toUpperCase() === 'START') {
      return Math.max(0, Math.round(-v.toSeconds() / 60));
    }
  }
  return null;
}

export interface EventFields {
  uid: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  timezone: string | null;
  location: string;
  description: string;
  sequence: number;
}

/** Felder eines VEVENT; bei einem Einzeltermin ohne eigenes VEVENT mit verschobenen Zeiten */
export function fieldsOf(ev: Component, occurrence?: { start: Time; end: Time }): EventFields {
  const b = occurrence ?? bounds(ev);
  const start = b?.start;
  let end = b?.end;
  if (start && end && start.isDate && end.compare(start) <= 0) {
    end = start.clone();
    end.day += 1;
  }
  return {
    uid: String(ev.getFirstPropertyValue('uid') ?? ''),
    title: String(ev.getFirstPropertyValue('summary') ?? ''),
    start: start ? timeString(start) : '',
    end: end ? timeString(end) : '',
    allDay: !!start?.isDate,
    timezone: tzidOf(ev.getFirstProperty('dtstart')),
    location: String(ev.getFirstPropertyValue('location') ?? ''),
    description: String(ev.getFirstPropertyValue('description') ?? ''),
    sequence: Number(ev.getFirstPropertyValue('sequence') ?? 0) || 0,
  };
}

/** Einzeltermin einer Serie finden: eigenes VEVENT oder berechnete Zeiten */
export function occurrence(p: ParsedCalendar, recurrenceId: string): { vevent: Component; start: Time; end: Time; isOverride: boolean } {
  if (!p.master) {
    const o = p.overrides.find((x) => recurrenceIdString(x.getFirstPropertyValue('recurrence-id') as Time) === recurrenceId) ?? p.overrides[0];
    if (!o) throw badRequest('Termin nicht gefunden');
    const b = bounds(o)!;
    return { vevent: o, ...b, isOverride: true };
  }
  const rid = parseRecurrenceId(recurrenceId, p.master);
  const ov = p.overrides.find((o) => sameInstant(o.getFirstPropertyValue('recurrence-id') as Time, rid));
  if (ov) return { vevent: ov, ...bounds(ov)!, isOverride: true };
  const mb = bounds(p.master)!;
  const end = rid.clone();
  end.addDuration(mb.end.subtractDate(mb.start));
  return { vevent: p.master, start: rid, end, isOverride: false };
}

/* ------------------------------- Bearbeiten ------------------------------- */

export interface ApplyResult {
  ics: string;
  uid: string;
  /** Teilnehmer vorher (für Absagen an entfernte Teilnehmer) */
  removedAttendees: AttendeeDTO[];
  attendees: AttendeeDTO[];
  /** Termin hat Teilnehmer und eine Einladung ist nötig */
  needsInvite: boolean;
  /** bearbeitetes VEVENT (für den Text der Einladung) */
  vevent: Component;
  cal: Component;
}

function newCalendar(): Component {
  const cal = new ICAL.Component('vcalendar');
  cal.updatePropertyWithValue('prodid', PRODID);
  cal.updatePropertyWithValue('version', '2.0');
  cal.updatePropertyWithValue('calscale', 'GREGORIAN');
  return cal;
}

function setText(ev: Component, name: string, value: string) {
  if (value) ev.updatePropertyWithValue(name, value);
  else ev.removeAllProperties(name);
}

function nowUtc(): Time {
  return ICAL.Time.fromJSDate(new Date(), true);
}

function buildRrule(r: RecurrenceDTO, allDay: boolean, tz: Timezone | null): string {
  const parts = [`FREQ=${r.freq}`];
  if (r.interval > 1) parts.push(`INTERVAL=${r.interval}`);
  if (r.freq === 'WEEKLY' && r.byDay?.length) parts.push(`BYDAY=${r.byDay.join(',')}`);
  if (r.count) parts.push(`COUNT=${r.count}`);
  else if (r.until) {
    if (allDay) parts.push(`UNTIL=${r.until.replace(/-/g, '')}`);
    else {
      // Ende des Tages in der Zeitzone des Termins, als UTC
      const t = inputTime(`${r.until}T23:59:59`, false, tz);
      const u = ICAL.Time.fromJSDate(t.toJSDate(), true);
      parts.push(`UNTIL=${u.toICALString()}`);
    }
  }
  return parts.join(';');
}

function attendeeProperty(ev: Component, a: { address: string; name?: string; role?: AttendeeRole }, existing?: Property): Property {
  const p = existing ?? new ICAL.Property('attendee', ev);
  if (!existing) {
    p.setValue(`mailto:${a.address}`);
    p.setParameter('cutype', 'INDIVIDUAL');
    p.setParameter('partstat', 'NEEDS-ACTION');
    p.setParameter('rsvp', 'TRUE');
  }
  if (a.name) p.setParameter('cn', a.name);
  p.setParameter('role', a.role ?? (String(p.getParameter('role') ?? '') || 'REQ-PARTICIPANT'));
  // Postwerk verschickt Einladungen selbst – die Nextcloud soll keine eigenen senden
  p.setParameter('schedule-agent', 'CLIENT');
  return p;
}

function organizerProperty(ev: Component, o: AddressDTO): Property {
  const p = new ICAL.Property('organizer', ev);
  p.setValue(`mailto:${o.address}`);
  if (o.name) p.setParameter('cn', o.name);
  p.setParameter('schedule-agent', 'CLIENT');
  return p;
}

/** Felder aus dem Formular in ein VEVENT schreiben; liefert true bei wesentlichen Änderungen */
function applyFields(
  cal: Component,
  ev: Component,
  input: EventInput,
  opts: { isNew: boolean; allowRrule: boolean; organizer: AddressDTO | null },
): boolean {
  let significant = false;
  const tzid = input.allDay ? null : input.timezone || 'UTC';
  const tz = tzid ? ensureTimezone(tzid) : null;
  const effTzid = tz === ICAL.Timezone.utcTimezone || !tz ? 'UTC' : tzid;
  const start = inputTime(input.start, input.allDay, tz);
  const end = inputTime(input.end, input.allDay, tz);
  if (end.compare(start) < 0) throw badRequest('Das Ende liegt vor dem Beginn');

  setText(ev, 'summary', input.title);
  const oldLoc = String(ev.getFirstPropertyValue('location') ?? '');
  if (oldLoc !== input.location) significant = !opts.isNew;
  setText(ev, 'location', input.location);
  setText(ev, 'description', input.description);

  // Zeiten nur neu schreiben, wenn sie sich geändert haben (behält z.B. die Zeitzone des Erstellers)
  const cur = bounds(ev);
  const timeChanged = !cur || cur.start.isDate !== start.isDate || !sameInstant(cur.start, start) || !sameInstant(cur.end, end);
  if (timeChanged) {
    setTime(ev, 'dtstart', start, effTzid);
    ev.removeAllProperties('duration');
    setTime(ev, 'dtend', end, effTzid);
    ensureVtimezone(cal, effTzid);
    if (!opts.isNew) significant = true;
  }

  if (opts.allowRrule && input.recurrence !== undefined) {
    const before = ev.getFirstProperty('rrule')?.getFirstValue()?.toString() ?? null;
    if (input.recurrence === null) {
      ev.removeAllProperties('rrule');
      ev.removeAllProperties('exdate');
      ev.removeAllProperties('rdate');
    } else {
      ev.updatePropertyWithValue('rrule', ICAL.Recur.fromString(buildRrule(input.recurrence, input.allDay, tz)));
    }
    const after = ev.getFirstProperty('rrule')?.getFirstValue()?.toString() ?? null;
    if (before !== after && !opts.isNew) significant = true;
  }

  if (reminderOf(ev) !== input.reminderMinutes) {
    for (const a of ev.getAllSubcomponents('valarm')) ev.removeSubcomponent(a);
    if (input.reminderMinutes !== null) {
      const alarm = new ICAL.Component('valarm');
      alarm.updatePropertyWithValue('action', 'DISPLAY');
      alarm.updatePropertyWithValue('description', input.title || 'Erinnerung');
      alarm.updatePropertyWithValue('trigger', ICAL.Duration.fromSeconds(-input.reminderMinutes * 60));
      ev.addSubcomponent(alarm);
    }
  }

  // Teilnehmer: vorhandene behalten ihren Status
  const existing = new Map(ev.getAllProperties('attendee').map((p) => [mailto(p.getFirstValue()).toLowerCase(), p] as const));
  ev.removeAllProperties('attendee');
  const wanted = new Map(input.attendees.map((a) => [a.address.toLowerCase(), a] as const));
  for (const [key, a] of wanted) ev.addProperty(attendeeProperty(ev, a, existing.get(key)));
  if (wanted.size) {
    const org = organizerOf(ev);
    if (opts.organizer && (!org || org.address.toLowerCase() !== opts.organizer.address.toLowerCase())) {
      ev.removeAllProperties('organizer');
      ev.addProperty(organizerProperty(ev, opts.organizer));
    } else if (org) {
      ev.getFirstProperty('organizer')!.setParameter('schedule-agent', 'CLIENT');
    } else {
      throw badRequest('Für Teilnehmer wird ein Absender (Organisator) benötigt');
    }
  } else {
    ev.removeAllProperties('organizer');
  }
  return significant;
}

function touch(ev: Component, significant: boolean) {
  ev.updatePropertyWithValue('dtstamp', nowUtc());
  ev.updatePropertyWithValue('last-modified', nowUtc());
  if (significant) ev.updatePropertyWithValue('sequence', (Number(ev.getFirstPropertyValue('sequence') ?? 0) || 0) + 1);
}

/** Neuen Termin anlegen */
export function createEvent(input: EventInput, organizer: AddressDTO | null): ApplyResult {
  const cal = newCalendar();
  const ev = new ICAL.Component('vevent');
  const uid = randomUUID();
  ev.updatePropertyWithValue('uid', uid);
  ev.updatePropertyWithValue('created', nowUtc());
  ev.updatePropertyWithValue('sequence', 0);
  cal.addSubcomponent(ev);
  applyFields(cal, ev, input, { isNew: true, allowRrule: true, organizer });
  touch(ev, false);
  const attendees = attendeesOf(ev);
  return { ics: cal.toString(), uid, removedAttendees: [], attendees, needsInvite: attendees.length > 0, vevent: ev, cal };
}

/** Bestehenden Termin ändern; scope 'this' legt bzw. ändert einen Einzeltermin der Serie */
export function updateEvent(
  p: ParsedCalendar,
  input: EventInput,
  opts: { scope: 'all' | 'this'; recurrenceId?: string | null; organizer: AddressDTO | null },
): ApplyResult {
  const base = p.master ?? p.overrides[0];
  if (!base) throw badRequest('Termin enthält kein Ereignis');
  const before = attendeesOf(base);
  let ev: Component;
  let significant: boolean;

  if (opts.scope === 'this' && opts.recurrenceId && p.master && p.master.hasProperty('rrule')) {
    const occ = occurrence(p, opts.recurrenceId);
    if (occ.isOverride) {
      ev = occ.vevent;
      significant = applyFields(p.cal, ev, input, { isNew: false, allowRrule: false, organizer: opts.organizer });
    } else {
      // Einzeltermin als eigenes VEVENT mit RECURRENCE-ID anlegen
      ev = ICAL.Component.fromString(p.master.toString());
      for (const name of ['rrule', 'rdate', 'exdate', 'recurrence-id']) ev.removeAllProperties(name);
      setTime(ev, 'dtstart', occ.start, tzidOf(p.master.getFirstProperty('dtstart')));
      ev.removeAllProperties('duration');
      setTime(ev, 'dtend', occ.end, tzidOf(p.master.getFirstProperty('dtend')) ?? tzidOf(p.master.getFirstProperty('dtstart')));
      const rid = new ICAL.Property('recurrence-id', ev);
      rid.setValue(occ.start);
      const tzid = tzidOf(p.master.getFirstProperty('dtstart'));
      if (!occ.start.isDate && tzid && tzid !== 'UTC') rid.setParameter('tzid', tzid);
      ev.addProperty(rid);
      p.cal.addSubcomponent(ev);
      significant = applyFields(p.cal, ev, input, { isNew: false, allowRrule: false, organizer: opts.organizer });
    }
  } else {
    ev = base;
    significant = applyFields(p.cal, ev, input, { isNew: false, allowRrule: !!p.master, organizer: opts.organizer });
  }
  touch(ev, significant);
  const after = attendeesOf(ev);
  const keep = new Set(after.map((a) => a.address.toLowerCase()));
  return {
    ics: p.cal.toString(),
    uid: String(ev.getFirstPropertyValue('uid') ?? ''),
    removedAttendees: before.filter((a) => !keep.has(a.address.toLowerCase())),
    attendees: after,
    needsInvite: after.length > 0,
    vevent: ev,
    cal: p.cal,
  };
}

/** Einzeltermin einer Serie entfernen (EXDATE, eigenes VEVENT löschen) */
export function deleteOccurrence(p: ParsedCalendar, recurrenceId: string): string {
  if (!p.master) throw badRequest('Termin ist keine Serie');
  const rid = parseRecurrenceId(recurrenceId, p.master);
  for (const o of p.overrides) {
    if (sameInstant(o.getFirstPropertyValue('recurrence-id') as Time, rid)) p.cal.removeSubcomponent(o);
  }
  const ex = new ICAL.Property('exdate', p.master);
  ex.setValue(rid);
  const tzid = tzidOf(p.master.getFirstProperty('dtstart'));
  if (!rid.isDate && tzid && tzid !== 'UTC') ex.setParameter('tzid', tzid);
  p.master.addProperty(ex);
  touch(p.master, true);
  return p.cal.toString();
}

/** Eigenen Teilnahmestatus in allen (bzw. dem passenden) VEVENT setzen */
export function setPartstat(p: ParsedCalendar, addresses: Set<string>, partstat: PartStat, recurrenceId?: string | null): boolean {
  let found = false;
  for (const ev of p.cal.getAllSubcomponents('vevent')) {
    if (recurrenceId) {
      const rid = ev.getFirstPropertyValue('recurrence-id') as Time | null;
      if (rid && recurrenceIdString(rid) !== recurrenceId) continue;
    }
    for (const a of ev.getAllProperties('attendee')) {
      if (!addresses.has(mailto(a.getFirstValue()).toLowerCase())) continue;
      a.setParameter('partstat', partstat);
      a.removeParameter('rsvp');
      found = true;
    }
    // Antworten verschickt Postwerk selbst
    ev.getFirstProperty('organizer')?.setParameter('schedule-agent', 'CLIENT');
    ev.updatePropertyWithValue('dtstamp', nowUtc());
  }
  return found;
}

/* ---------------------------------- iTIP ---------------------------------- */

const SCHEDULE_PARAMS = ['schedule-agent', 'schedule-status', 'schedule-force-send'];

function stripScheduling(ev: Component) {
  for (const name of ['attendee', 'organizer']) {
    for (const p of ev.getAllProperties(name)) for (const param of SCHEDULE_PARAMS) p.removeParameter(param);
  }
}

/** Einladung (REQUEST) bzw. Absage (CANCEL) aus dem gespeicherten Kalenderobjekt */
export function buildItip(cal: Component, method: 'REQUEST' | 'CANCEL', onlyAttendees?: AttendeeDTO[]): string {
  const out = ICAL.Component.fromString(cal.toString());
  out.updatePropertyWithValue('prodid', PRODID);
  out.updatePropertyWithValue('method', method);
  for (const ev of out.getAllSubcomponents('vevent')) {
    for (const a of ev.getAllSubcomponents('valarm')) ev.removeSubcomponent(a);
    stripScheduling(ev);
    if (method === 'CANCEL') {
      ev.updatePropertyWithValue('status', 'CANCELLED');
      if (onlyAttendees) {
        const keep = new Set(onlyAttendees.map((a) => a.address.toLowerCase()));
        for (const p of ev.getAllProperties('attendee')) if (!keep.has(mailto(p.getFirstValue()).toLowerCase())) ev.removeProperty(p);
        // entfernte Teilnehmer sind im gespeicherten Objekt nicht mehr enthalten
        for (const a of onlyAttendees) {
          if (!ev.getAllProperties('attendee').some((p) => mailto(p.getFirstValue()).toLowerCase() === a.address.toLowerCase())) {
            const p = new ICAL.Property('attendee', ev);
            p.setValue(`mailto:${a.address}`);
            if (a.name) p.setParameter('cn', a.name);
            ev.addProperty(p);
          }
        }
      }
    }
  }
  return out.toString();
}

/** Antwort (REPLY) eines Teilnehmers an den Organisator */
export function buildReply(invite: ParsedCalendar, me: AddressDTO, partstat: PartStat, comment?: string): string {
  const src = invite.master ?? invite.overrides[0];
  if (!src) throw badRequest('Einladung enthält kein Ereignis');
  const cal = newCalendar();
  cal.updatePropertyWithValue('method', 'REPLY');
  const ev = new ICAL.Component('vevent');
  for (const name of ['uid', 'sequence', 'recurrence-id', 'dtstart', 'dtend', 'duration', 'summary', 'organizer']) {
    const p = src.getFirstProperty(name);
    if (p) ev.addProperty(ICAL.Property.fromString(p.toICALString()));
  }
  ev.updatePropertyWithValue('dtstamp', nowUtc());
  const att = new ICAL.Property('attendee', ev);
  att.setValue(`mailto:${me.address}`);
  if (me.name) att.setParameter('cn', me.name);
  att.setParameter('partstat', partstat);
  ev.addProperty(att);
  if (comment) ev.updatePropertyWithValue('comment', comment);
  stripScheduling(ev);
  // Zeitzonen-Definition für DTSTART mitschicken
  const tzid = tzidOf(src.getFirstProperty('dtstart'));
  const vtz = invite.cal.getAllSubcomponents('vtimezone').find((v) => v.getFirstPropertyValue('tzid') === tzid);
  if (vtz) cal.addSubcomponent(ICAL.Component.fromString(vtz.toString()));
  else ensureVtimezone(cal, tzid);
  cal.addSubcomponent(ev);
  return cal.toString();
}

/** Kalenderobjekt aus einer Einladung (ohne METHOD) für den eigenen Kalender */
export function calendarFromInvite(invite: ParsedCalendar): ParsedCalendar {
  const cal = ICAL.Component.fromString(invite.cal.toString());
  cal.removeAllProperties('method');
  return parseCalendar(cal.toString());
}

/** Status eines Teilnehmers aus einer REPLY übernehmen (Organisator-Kopie) */
export function applyReply(stored: ParsedCalendar, reply: ParsedCalendar): AttendeeDTO | null {
  const r = reply.master ?? reply.overrides[0];
  if (!r) return null;
  const from = attendeesOf(r)[0];
  if (!from) return null;
  const rid = r.getFirstPropertyValue('recurrence-id') as Time | null;
  let changed = false;
  for (const ev of stored.cal.getAllSubcomponents('vevent')) {
    const evRid = ev.getFirstPropertyValue('recurrence-id') as Time | null;
    if (rid && (!evRid || !sameInstant(evRid, rid))) continue;
    for (const a of ev.getAllProperties('attendee')) {
      if (mailto(a.getFirstValue()).toLowerCase() !== from.address.toLowerCase()) continue;
      a.setParameter('partstat', from.partstat);
      a.removeParameter('rsvp');
      changed = true;
    }
  }
  return changed ? from : null;
}

export function sequenceOf(p: ParsedCalendar): number {
  const ev = p.master ?? p.overrides[0];
  return Number(ev?.getFirstPropertyValue('sequence') ?? 0) || 0;
}
