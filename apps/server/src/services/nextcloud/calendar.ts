import type { AddressDTO, CalendarDTO, EventDTO, EventInput, EventInstanceDTO } from '@postwerk/shared';
import { badRequest, HttpError } from '../../lib/errors.js';
import { readOnlyFrom } from './contacts.js';
import { decodeId, decodeSourceId, encodeId, encodeSourceId, text, xmlEscape, type DavClient } from './dav.js';
import {
  attendeesOf,
  createEvent,
  deleteOccurrence,
  expand,
  fieldsOf,
  occurrence,
  organizerOf,
  parseCalendar,
  partstatFor,
  recurrenceOf,
  reminderOf,
  updateEvent,
  type ApplyResult,
  type ParsedCalendar,
} from './ical.js';
import type { PimSources } from '../dav/sources.js';

const LIST_TTL_MS = 15_000;
const MAX_RANGE_MS = 400 * 86_400_000;
const RANGE_CACHE = 8;

interface Cal {
  dto: CalendarDTO;
  href: string;
  ctag: string;
  /** Quelle ('nc' oder ID des DAV-Kontos) */
  source: string;
  dav: DavClient;
}

type Log = { warn: (obj: object, msg: string) => void };

export interface CalObject {
  href: string;
  etag: string;
  parsed: ParsedCalendar;
}

const DEFAULT_COLOR = '#0F6E78';

/** iCal-Zeitstempel für time-range (UTC) */
function icalUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function normalizeColor(c: string): string {
  const m = /^#([0-9a-f]{6})/i.exec(c.trim());
  return m ? `#${m[1].toUpperCase()}` : DEFAULT_COLOR;
}

/** Kalender und Termine aus CalDAV – Nextcloud und fremde CalDAV-Konten zusammen */
export class CalendarService {
  private lists = new Map<string, { at: number; cals: Cal[] }>();
  /** Termine pro Kalender und Zeitraum, gültig solange sich der ctag nicht ändert */
  private ranges = new Map<string, { ctag: string; entries: Map<string, CalObject[]> }>();

  constructor(
    private pim: PimSources,
    private log?: Log,
  ) {}

  forget(userId: string) {
    this.lists.delete(userId);
    for (const k of this.ranges.keys()) if (k.startsWith(`${userId}|`)) this.ranges.delete(k);
  }

  private rangeKey(userId: string, c: Cal) {
    return `${userId}|${c.source}|${c.href}`;
  }

  private invalidate(userId: string, c: Cal) {
    this.lists.delete(userId);
    this.ranges.delete(this.rangeKey(userId, c));
  }

  private async list(userId: string, force = false): Promise<Cal[]> {
    const hit = this.lists.get(userId);
    if (hit && !force && Date.now() - hit.at < LIST_TTL_MS) return hit.cals;
    const sources = (await this.pim.sources(userId)).filter((s) => s.cal?.calendarHome);
    if (!sources.length) throw badRequest('Keine Kalender verbunden');
    // eine nicht erreichbare Quelle blockiert die anderen nicht
    const results = await Promise.allSettled(sources.map((s) => this.listSource(s.key, s.name, s.cal!)));
    const cals: Cal[] = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') cals.push(...r.value);
      else this.log?.warn({ err: r.reason, source: sources[i].name }, 'Kalender konnten nicht geladen werden');
    });
    // alle Quellen fehlgeschlagen: Fehler melden statt leerer Liste
    if (!cals.length && results.every((r) => r.status === 'rejected')) throw (results[0] as PromiseRejectedResult).reason;
    this.lists.set(userId, { at: Date.now(), cals });
    return cals;
  }

  private async listSource(source: string, sourceName: string, dav: DavClient): Promise<Cal[]> {
    const res = await dav.propfind(
      dav.calendarHome!,
      '1',
      '<d:resourcetype/><d:displayname/><cs:getctag/><d:sync-token/><x1:calendar-color/><c:supported-calendar-component-set/><d:current-user-privilege-set/>',
    );
    const cals: Cal[] = [];
    for (const r of res) {
      const rt = r.props.resourcetype;
      if (!rt || typeof rt !== 'object' || !('calendar' in rt)) continue;
      // nur Kalender mit Terminen (keine reinen Aufgabenlisten)
      const comps = (r.props['supported-calendar-component-set'] as { comp?: { '@_name'?: string }[] } | undefined)?.comp;
      if (comps && !comps.some((c) => String(c['@_name']).toUpperCase() === 'VEVENT')) continue;
      const href = r.href.endsWith('/') ? r.href : `${r.href}/`;
      cals.push({
        href,
        source,
        dav,
        ctag: text(r.props.getctag) || text(r.props['sync-token']),
        dto: {
          id: encodeSourceId(source, href),
          name: text(r.props.displayname) || decodeURIComponent(href.split('/').filter(Boolean).pop() ?? ''),
          color: normalizeColor(text(r.props['calendar-color'])),
          readOnly: readOnlyFrom(r.props),
          source: sourceName,
        },
      });
    }
    return cals;
  }

  async calendars(userId: string): Promise<CalendarDTO[]> {
    return (await this.list(userId, true)).map((c) => c.dto);
  }

  private async cal(userId: string, calId: string): Promise<Cal> {
    const { source, href } = decodeSourceId(calId);
    const match = (x: Cal) => x.href === href && x.source === source;
    let c = (await this.list(userId)).find(match);
    if (!c) c = (await this.list(userId, true)).find(match);
    if (!c) throw new HttpError(404, 'Kalender nicht gefunden', 'not_found');
    return c;
  }

  private async writable(userId: string, calId: string): Promise<Cal> {
    const c = await this.cal(userId, calId);
    if (c.dto.readOnly) throw new HttpError(403, 'Dieser Kalender ist schreibgeschützt', 'forbidden');
    return c;
  }

  private async query(dav: DavClient, href: string, filter: string): Promise<CalObject[]> {
    const res = await dav.report(
      href,
      `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">${filter}</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`,
    );
    const out: CalObject[] = [];
    for (const r of res) {
      const raw = text(r.props['calendar-data']);
      if (!raw) continue;
      try {
        out.push({ href: r.href, etag: text(r.props.getetag), parsed: parseCalendar(raw) });
      } catch {
        // fehlerhafte Objekte überspringen
      }
    }
    return out;
  }

  private async objectsInRange(userId: string, c: Cal, from: number, to: number): Promise<CalObject[]> {
    const key = this.rangeKey(userId, c);
    let entry = this.ranges.get(key);
    if (!entry || !c.ctag || entry.ctag !== c.ctag) {
      entry = { ctag: c.ctag, entries: new Map() };
      this.ranges.set(key, entry);
    }
    const rk = `${from}|${to}`;
    const hit = entry.entries.get(rk);
    if (hit) return hit;
    const objs = await this.query(c.dav, c.href, `<c:time-range start="${icalUtc(from)}" end="${icalUtc(to)}"/>`);
    entry.entries.set(rk, objs);
    if (entry.entries.size > RANGE_CACHE) entry.entries.delete(entry.entries.keys().next().value!);
    return objs;
  }

  /** Termine aller Kalender im Zeitraum (Serien expandiert) */
  async events(userId: string, from: number, to: number, myAddresses: Set<string>): Promise<EventInstanceDTO[]> {
    if (!(to > from)) throw badRequest('Ungültiger Zeitraum');
    if (to - from > MAX_RANGE_MS) throw badRequest('Zeitraum zu groß (max. 1 Jahr)');
    const cals = await this.list(userId, true);
    const out: EventInstanceDTO[] = [];
    await Promise.all(
      cals.map(async (c) => {
        const objs = await this.objectsInRange(userId, c, from, to).catch((err: unknown) => {
          this.log?.warn({ err, calendar: c.dto.name }, 'Termine konnten nicht geladen werden');
          return [] as CalObject[];
        });
        for (const o of objs) out.push(...this.instances(c, o, from, to, myAddresses));
      }),
    );
    return out.sort((a, b) => a.start.localeCompare(b.start));
  }

  private instances(c: Cal, o: CalObject, from: number, to: number, myAddresses: Set<string>): EventInstanceDTO[] {
    return expand(o.parsed, from, to).map((i) => {
      const f = fieldsOf(i.vevent, { start: i.start, end: i.end });
      return {
        id: encodeId(o.href),
        calendarId: c.dto.id,
        uid: f.uid,
        recurrenceId: i.recurrenceId,
        title: f.title,
        start: f.start,
        end: f.end,
        allDay: f.allDay,
        location: f.location,
        color: c.dto.color,
        recurring: i.recurring,
        readOnly: c.dto.readOnly,
        hasAttendees: i.vevent.getAllProperties('attendee').length > 0,
        myPartstat: partstatFor(i.vevent, myAddresses),
      };
    });
  }

  private async load(c: Cal, id: string): Promise<{ dav: DavClient; href: string; etag: string; parsed: ParsedCalendar }> {
    const href = decodeId(id, c.href);
    const res = await c.dav.get(href);
    return { dav: c.dav, href, etag: res.etag, parsed: parseCalendar(res.body) };
  }

  toDTO(c: Cal, o: { href: string; etag: string; parsed: ParsedCalendar }, recurrenceId?: string | null): EventDTO {
    const p = o.parsed;
    const base = p.master ?? p.overrides[0];
    if (!base) throw badRequest('Termin enthält kein Ereignis');
    let vevent = base;
    let f = fieldsOf(base);
    let rid: string | null = null;
    if (recurrenceId && (p.master?.hasProperty('rrule') || !p.master)) {
      const occ = occurrence(p, recurrenceId);
      vevent = occ.vevent;
      f = fieldsOf(occ.vevent, occ.isOverride ? undefined : { start: occ.start, end: occ.end });
      rid = recurrenceId;
    }
    const rec = recurrenceOf(p.master ?? base);
    return {
      id: encodeId(o.href),
      calendarId: c.dto.id,
      etag: o.etag,
      uid: f.uid,
      title: f.title,
      start: f.start,
      end: f.end,
      allDay: f.allDay,
      timezone: f.timezone,
      location: f.location,
      description: f.description,
      recurrence: rec.recurrence,
      recurrenceCustom: rec.custom,
      recurrenceId: rid,
      reminderMinutes: reminderOf(vevent),
      organizer: organizerOf(vevent),
      attendees: attendeesOf(vevent),
      sequence: f.sequence,
      readOnly: c.dto.readOnly,
    };
  }

  async get(userId: string, calId: string, id: string, recurrenceId?: string | null): Promise<EventDTO> {
    const c = await this.cal(userId, calId);
    return this.toDTO(c, await this.load(c, id), recurrenceId);
  }

  async create(userId: string, calId: string, input: EventInput, organizer: AddressDTO | null): Promise<{ event: EventDTO; result: ApplyResult }> {
    const c = await this.writable(userId, calId);
    const result = createEvent(input, organizer);
    const href = `${c.href}${result.uid}.ics`;
    const etag = await c.dav.put(href, result.ics, 'text/calendar', null);
    this.invalidate(userId, c);
    return { event: this.toDTO(c, { href, etag, parsed: parseCalendar(result.ics) }), result };
  }

  async update(
    userId: string,
    calId: string,
    id: string,
    input: EventInput,
    opts: { scope: 'all' | 'this'; recurrenceId?: string | null; organizer: AddressDTO | null; targetCalId?: string; etag?: string },
  ): Promise<{ event: EventDTO; result: ApplyResult; previousOrganizer: AddressDTO | null }> {
    const c = await this.writable(userId, calId);
    const cur = await this.load(c, id);
    if (opts.etag && cur.etag && opts.etag !== cur.etag) throw new HttpError(409, 'Der Termin wurde inzwischen geändert – bitte neu laden', 'conflict');
    const base = cur.parsed.master ?? cur.parsed.overrides[0];
    const previousOrganizer = base ? organizerOf(base) : null;
    const result = updateEvent(cur.parsed, input, opts);
    let etag = await cur.dav.put(cur.href, result.ics, 'text/calendar', cur.etag || '*');
    let href = cur.href;
    let target = c;
    if (opts.targetCalId && opts.targetCalId !== calId) {
      target = await this.writable(userId, opts.targetCalId);
      const dest = `${target.href}${href.split('/').pop()}`;
      if (target.source === c.source) {
        await cur.dav.move(href, dest);
        etag = '';
      } else {
        // anderer Server: im Ziel anlegen, dann im Ursprung löschen
        etag = await target.dav.put(dest, result.ics, 'text/calendar', null);
        await cur.dav.delete(href, null);
      }
      href = dest;
      this.invalidate(userId, target);
    }
    this.invalidate(userId, c);
    const event = this.toDTO(target, { href, etag, parsed: parseCalendar(result.ics) }, opts.scope === 'this' ? opts.recurrenceId : null);
    return { event, result, previousOrganizer };
  }

  /** Löschen; bei Serien mit scope 'this' nur den Einzeltermin. Liefert das Objekt vor dem Löschen (für Absagen). */
  async remove(userId: string, calId: string, id: string, scope: 'all' | 'this', recurrenceId?: string | null): Promise<{ before: ParsedCalendar; after: ParsedCalendar | null }> {
    const c = await this.writable(userId, calId);
    const cur = await this.load(c, id);
    const before = parseCalendar(cur.parsed.cal.toString());
    if (scope === 'this' && recurrenceId && cur.parsed.master?.hasProperty('rrule')) {
      const ics = deleteOccurrence(cur.parsed, recurrenceId);
      await cur.dav.put(cur.href, ics, 'text/calendar', cur.etag || '*');
      this.invalidate(userId, c);
      return { before, after: parseCalendar(ics) };
    }
    await cur.dav.delete(cur.href, cur.etag || null);
    this.invalidate(userId, c);
    return { before, after: null };
  }

  /* --------------------------- für Einladungen --------------------------- */

  /** Termin mit dieser UID in einem der Kalender suchen */
  async findByUid(userId: string, uid: string): Promise<(CalObject & { cal: Cal }) | null> {
    for (const c of await this.list(userId)) {
      const objs = await this.query(
        c.dav,
        c.href,
        `<c:prop-filter name="UID"><c:text-match collation="i;octet">${xmlEscape(uid)}</c:text-match></c:prop-filter>`,
      );
      const hit = objs.find((o) => (o.parsed.master ?? o.parsed.overrides[0])?.getFirstPropertyValue('uid') === uid);
      if (hit) return { ...hit, cal: c };
    }
    return null;
  }

  /** Kalenderobjekt unverändert speichern (Einladung annehmen, Antwort übernehmen) */
  async putObject(userId: string, calId: string, href: string | null, ics: string, uid: string, etag: string | null): Promise<string> {
    const c = await this.writable(userId, calId);
    const target = href ?? `${c.href}${encodeURIComponent(uid).replace(/%/g, '')}.ics`;
    if (!target.startsWith(c.href)) throw badRequest('Ungültiger Kalender');
    await c.dav.put(target, ics, 'text/calendar', etag);
    this.invalidate(userId, c);
    return encodeId(target);
  }

  async deleteObject(userId: string, calId: string, href: string, etag: string | null) {
    const c = await this.writable(userId, calId);
    if (!href.startsWith(c.href)) throw badRequest('Ungültiger Kalender');
    await c.dav.delete(href, etag);
    this.invalidate(userId, c);
  }

  /** Kalender für neue Termine: Einstellung oder erster beschreibbarer */
  async defaultCalendarId(userId: string): Promise<string> {
    const settings = await this.pim.settings(userId);
    const cals = await this.list(userId);
    const pref = cals.find((c) => c.dto.id === settings.defaultCalendar && !c.dto.readOnly);
    const first = pref ?? cals.find((c) => !c.dto.readOnly);
    if (!first) throw badRequest('Kein beschreibbarer Kalender vorhanden');
    return first.dto.id;
  }
}
