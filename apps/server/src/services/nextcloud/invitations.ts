import type { AddressDTO, AttendeeDTO, InvitationDTO, PartStat } from '@postwerk/shared';
import type { AppContext } from '../../context.js';
import { badRequest, HttpError } from '../../lib/errors.js';
import { wrapHtml } from '../../mail/mime.js';
import type { CalendarService } from './calendar.js';
import { encodeId } from './dav.js';
import {
  applyReply,
  attendeesOf,
  buildItip,
  buildReply,
  calendarFromInvite,
  deleteOccurrence,
  fieldsOf,
  organizerOf,
  parseCalendar,
  partstatFor,
  recurrenceIdString,
  sequenceOf,
  setPartstat,
  type ParsedCalendar,
} from './ical.js';
import type { PimSources } from '../dav/sources.js';

type Lang = 'de' | 'en';

const TEXT = {
  de: {
    invite: 'Einladung',
    updated: 'Aktualisiert',
    cancelled: 'Abgesagt',
    accepted: 'Angenommen',
    tentative: 'Vorläufig',
    declined: 'Abgelehnt',
    when: 'Wann',
    where: 'Ort',
    organizer: 'Organisator',
    attendees: 'Teilnehmer',
    inviteIntro: (n: string) => `${n} lädt Sie zu einem Termin ein.`,
    updateIntro: (n: string) => `${n} hat den Termin geändert.`,
    cancelIntro: (n: string) => `${n} hat den Termin abgesagt.`,
    replyIntro: (n: string, s: string) => `${n} hat die Einladung ${s}.`,
    replyVerb: { ACCEPTED: 'angenommen', TENTATIVE: 'vorläufig angenommen', DECLINED: 'abgelehnt' } as Record<string, string>,
    allDay: 'ganztägig',
  },
  en: {
    invite: 'Invitation',
    updated: 'Updated',
    cancelled: 'Cancelled',
    accepted: 'Accepted',
    tentative: 'Tentative',
    declined: 'Declined',
    when: 'When',
    where: 'Where',
    organizer: 'Organizer',
    attendees: 'Attendees',
    inviteIntro: (n: string) => `${n} invited you to an event.`,
    updateIntro: (n: string) => `${n} updated the event.`,
    cancelIntro: (n: string) => `${n} cancelled the event.`,
    replyIntro: (n: string, s: string) => `${n} has ${s} the invitation.`,
    replyVerb: { ACCEPTED: 'accepted', TENTATIVE: 'tentatively accepted', DECLINED: 'declined' } as Record<string, string>,
    allDay: 'all day',
  },
} as const;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const who = (a: AddressDTO | null | undefined) => (a ? a.name || a.address : '');

/** Zeitraum lesbar, in der Zeitzone des Termins */
export function formatWhen(f: { start: string; end: string; allDay: boolean; timezone: string | null }, lang: Lang): string {
  const locale = lang === 'de' ? 'de-DE' : 'en-GB';
  if (f.allDay) {
    const fmt = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone: 'UTC' });
    const s = new Date(`${f.start}T00:00:00Z`);
    const e = new Date(`${f.end}T00:00:00Z`);
    e.setUTCDate(e.getUTCDate() - 1);
    const range = e > s ? `${fmt.format(s)} – ${fmt.format(e)}` : fmt.format(s);
    return `${range} (${TEXT[lang].allDay})`;
  }
  let timeZone = f.timezone && f.timezone !== 'UTC' ? f.timezone : 'UTC';
  try {
    new Intl.DateTimeFormat(locale, { timeZone });
  } catch {
    timeZone = 'UTC';
  }
  const s = new Date(f.start);
  const e = new Date(f.end);
  const day = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone });
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone });
  const sameDay = day.format(s) === day.format(e);
  const tz = timeZone === 'UTC' ? ' (UTC)' : ` (${timeZone})`;
  return sameDay ? `${day.format(s)}, ${time.format(s)} – ${time.format(e)}${tz}` : `${day.format(s)}, ${time.format(s)} – ${day.format(e)}, ${time.format(e)}${tz}`;
}

function summaryHtml(p: ParsedCalendar, intro: string, lang: Lang): string {
  const ev = p.master ?? p.overrides[0]!;
  const f = fieldsOf(ev);
  const t = TEXT[lang];
  const rows: [string, string][] = [[t.when, esc(formatWhen(f, lang))]];
  if (f.location) rows.push([t.where, esc(f.location)]);
  const org = organizerOf(ev);
  if (org) rows.push([t.organizer, esc(who(org))]);
  const att = attendeesOf(ev);
  if (att.length) rows.push([t.attendees, att.map((a) => esc(who(a))).join(', ')]);
  return (
    `<p>${esc(intro)}</p>` +
    `<div style="border:1px solid #d0d7de;border-radius:8px;padding:12px 16px;margin:12px 0;max-width:560px">` +
    `<div style="font-size:16px;font-weight:600;margin-bottom:8px">${esc(f.title || '—')}</div>` +
    `<table style="border-collapse:collapse;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#59636e;vertical-align:top">${k}</td><td style="padding:2px 0">${v}</td></tr>`).join('')}</table>` +
    (f.description ? `<p style="white-space:pre-wrap;margin:12px 0 0">${esc(f.description)}</p>` : '') +
    `</div>`
  );
}

/** Absender (Konto + Identität) für Einladungen und Antworten auflösen */
export async function resolveSender(ctx: AppContext, userId: string, accountId: string, identityId?: string, preferAddress?: string | null): Promise<AddressDTO> {
  const account = await ctx.accounts.getRecord(userId, accountId, 'full');
  if (identityId) {
    const id = await ctx.accounts.getIdentity(userId, identityId, 'full');
    if (id.accountId !== account.id) throw badRequest('Identität gehört nicht zu diesem Postfach');
    return { name: id.name || undefined, address: id.email };
  }
  if (preferAddress) {
    const dto = (await ctx.accounts.list(userId)).find((a) => a.id === account.id);
    const match = dto?.identities.find((i) => i.email.toLowerCase() === preferAddress.toLowerCase());
    if (match) return { name: match.name || undefined, address: match.email };
  }
  const def = await ctx.accounts.defaultIdentity(account.id);
  return def ? { name: def.name || undefined, address: def.email } : { address: account.email };
}

/** Alle eigenen Adressen (Konten und Identitäten) */
/** Postfach mit Schreibrecht, zu dem diese Adresse gehört (Hauptadresse oder Identität) */
export async function accountForAddress(ctx: AppContext, userId: string, address: string): Promise<string | null> {
  const needle = address.toLowerCase();
  const hit = (await ctx.accounts.list(userId)).find(
    (a) => a.access !== 'read' && (a.email.toLowerCase() === needle || a.identities.some((i) => i.email.toLowerCase() === needle)),
  );
  return hit?.id ?? null;
}

export async function myAddresses(ctx: AppContext, userId: string, accountId?: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const a of await ctx.accounts.list(userId)) {
    if (accountId && a.id !== accountId) continue;
    out.add(a.email.toLowerCase());
    for (const i of a.identities) out.add(i.email.toLowerCase());
  }
  return out;
}

export class InvitationService {
  constructor(
    private ctx: AppContext,
    private pim: PimSources,
    private calendar: CalendarService,
  ) {}

  private async lang(userId: string): Promise<Lang> {
    return (await this.ctx.users.getPrefs(userId)).language === 'en' ? 'en' : 'de';
  }

  private async send(userId: string, accountId: string, from: AddressDTO, to: AddressDTO[], subject: string, html: string, method: 'REQUEST' | 'REPLY' | 'CANCEL', ics: string) {
    if (!to.length) return;
    const provider = await this.ctx.manager.get(userId, accountId, 'full');
    await provider.send({ from, to, cc: [], bcc: [], subject, html: wrapHtml(html), attachments: [], icalEvent: { method, content: ics } });
  }

  /* ------------------------- als Organisator senden ------------------------- */

  /** Einladung bzw. Aktualisierung an alle Teilnehmer, Absage an entfernte */
  async sendInvites(
    userId: string,
    invite: { accountId: string; from: AddressDTO },
    cal: ParsedCalendar['cal'],
    opts: { isUpdate: boolean; removed: AttendeeDTO[] },
  ) {
    const lang = await this.lang(userId);
    const t = TEXT[lang];
    const p = parseCalendar(cal.toString());
    const ev = p.master ?? p.overrides[0];
    if (!ev) return;
    const title = String(ev.getFirstPropertyValue('summary') ?? '');
    const me = invite.from.address.toLowerCase();
    const to = attendeesOf(ev)
      .filter((a) => a.address.toLowerCase() !== me)
      .map((a) => ({ name: a.name, address: a.address }));
    const subject = `${opts.isUpdate ? t.updated : t.invite}: ${title}`;
    const intro = opts.isUpdate ? t.updateIntro(who(invite.from)) : t.inviteIntro(who(invite.from));
    await this.send(userId, invite.accountId, invite.from, to, subject, summaryHtml(p, intro, lang), 'REQUEST', buildItip(cal, 'REQUEST'));
    if (opts.removed.length) await this.sendCancel(userId, invite, cal, opts.removed);
  }

  async sendCancel(userId: string, invite: { accountId: string; from: AddressDTO }, cal: ParsedCalendar['cal'], only?: AttendeeDTO[]) {
    const lang = await this.lang(userId);
    const t = TEXT[lang];
    const p = parseCalendar(cal.toString());
    const ev = p.master ?? p.overrides[0];
    if (!ev) return;
    const me = invite.from.address.toLowerCase();
    const to = (only ?? attendeesOf(ev)).filter((a) => a.address.toLowerCase() !== me).map((a) => ({ name: a.name, address: a.address }));
    const ics = buildItip(cal, 'CANCEL', only);
    const cancelled = parseCalendar(ics);
    for (const v of cancelled.cal.getAllSubcomponents('vevent')) v.updatePropertyWithValue('sequence', sequenceOf(p) + 1);
    const title = String(ev.getFirstPropertyValue('summary') ?? '');
    await this.send(userId, invite.accountId, invite.from, to, `${t.cancelled}: ${title}`, summaryHtml(p, t.cancelIntro(who(invite.from)), lang), 'CANCEL', cancelled.cal.toString());
  }

  /* -------------------------- eingehende Einladungen -------------------------- */

  private async loadInvite(userId: string, accountId: string, messageId: string) {
    const provider = await this.ctx.manager.get(userId, accountId, 'read');
    const { parsed: msg } = await provider.getMessage(messageId);
    const part = findCalendarPart(msg.attachments);
    if (!part) throw new HttpError(404, 'Die Nachricht enthält keine Einladung', 'not_found');
    const parsed = parseCalendar(part.content.toString('utf8'));
    const ev = parsed.master ?? parsed.overrides[0];
    if (!ev) throw badRequest('Die Einladung enthält keinen Termin');
    const method = String(parsed.cal.getFirstPropertyValue('method') ?? 'PUBLISH').toUpperCase();
    return { parsed, ev, method };
  }

  async get(userId: string, accountId: string, messageId: string): Promise<InvitationDTO> {
    const { parsed, ev, method } = await this.loadInvite(userId, accountId, messageId);
    const f = fieldsOf(ev);
    const mine = await myAddresses(this.ctx, userId, accountId);
    const attendees = attendeesOf(ev);
    const me = attendees.find((a) => mine.has(a.address.toLowerCase())) ?? null;
    const connected = (await this.pim.status(userId)).calendars;
    const dto: InvitationDTO = {
      method,
      uid: f.uid,
      title: f.title,
      start: f.start,
      end: f.end,
      allDay: f.allDay,
      location: f.location,
      description: f.description,
      recurring: !!parsed.master?.hasProperty('rrule'),
      organizer: organizerOf(ev),
      attendees,
      myAddress: me?.address ?? null,
      myPartstat: me?.partstat ?? null,
      replyFrom: method === 'REPLY' ? (attendees[0] ?? null) : null,
      existing: null,
      outdated: false,
      conflicts: [],
      connected,
    };
    if (!connected || !f.uid) return dto;
    try {
      const all = await myAddresses(this.ctx, userId);
      const found = await this.calendar.findByUid(userId, f.uid);
      if (found) {
        const stored = found.parsed.master ?? found.parsed.overrides[0];
        dto.existing = { calendarId: found.cal.dto.id, eventId: encodeId(found.href), myPartstat: stored ? partstatFor(stored, all) : null };
        dto.outdated = sequenceOf(parsed) < sequenceOf(found.parsed);
      }
      if (method === 'REQUEST' && f.start) {
        const from = Date.parse(f.allDay ? `${f.start}T00:00:00Z` : f.start);
        const to = Date.parse(f.allDay ? `${f.end}T00:00:00Z` : f.end);
        if (to > from) {
          dto.conflicts = (await this.calendar.events(userId, from, to, all))
            .filter((e) => e.uid !== f.uid && !e.allDay && e.myPartstat !== 'DECLINED')
            .slice(0, 5);
        }
      }
    } catch (err) {
      this.ctx.log.warn({ err }, 'Einladung: Kalenderabgleich fehlgeschlagen');
    }
    return dto;
  }

  /** Einladung annehmen/vorläufig/ablehnen: Termin speichern und Antwort an den Organisator senden */
  async respond(userId: string, accountId: string, messageId: string, partstat: PartStat, calendarId?: string, comment?: string) {
    const { parsed, ev, method } = await this.loadInvite(userId, accountId, messageId);
    if (method !== 'REQUEST') throw badRequest('Auf diese Nachricht kann nicht geantwortet werden');
    const mine = await myAddresses(this.ctx, userId, accountId);
    const me = attendeesOf(ev).find((a) => mine.has(a.address.toLowerCase()));
    if (!me) throw badRequest('Du stehst nicht auf der Teilnehmerliste dieser Einladung');
    const organizer = organizerOf(ev);
    const uid = String(ev.getFirstPropertyValue('uid') ?? '');
    const rid = ev.getFirstPropertyValue('recurrence-id');
    const ridStr = rid && !parsed.master ? recurrenceIdString(rid as Parameters<typeof recurrenceIdString>[0]) : null;

    let eventId: string | null = null;
    const found = uid ? await this.calendar.findByUid(userId, uid) : null;
    if (found && sequenceOf(parsed) <= sequenceOf(found.parsed)) {
      // vorhandenen Termin behalten, nur den eigenen Status setzen
      setPartstat(found.parsed, mine, partstat, ridStr);
      eventId = await this.calendar.putObject(userId, found.cal.dto.id, found.href, found.parsed.cal.toString(), uid, found.etag || '*');
    } else if (found) {
      // neuere Einladung ersetzt den gespeicherten Termin
      const fresh = calendarFromInvite(parsed);
      if (ridStr && found.parsed.master) {
        // Einladung zu einem Einzeltermin: in die bestehende Serie übernehmen
        for (const o of found.parsed.overrides) {
          const r = o.getFirstPropertyValue('recurrence-id');
          if (r && recurrenceIdString(r as Parameters<typeof recurrenceIdString>[0]) === ridStr) found.parsed.cal.removeSubcomponent(o);
        }
        for (const o of fresh.cal.getAllSubcomponents('vevent')) found.parsed.cal.addSubcomponent(o);
        setPartstat(found.parsed, mine, partstat, ridStr);
        eventId = await this.calendar.putObject(userId, found.cal.dto.id, found.href, found.parsed.cal.toString(), uid, found.etag || '*');
      } else {
        setPartstat(fresh, mine, partstat);
        eventId = await this.calendar.putObject(userId, found.cal.dto.id, found.href, fresh.cal.toString(), uid, found.etag || '*');
      }
    } else if (partstat !== 'DECLINED') {
      const fresh = calendarFromInvite(parsed);
      setPartstat(fresh, mine, partstat);
      const cal = calendarId ?? (await this.calendar.defaultCalendarId(userId));
      eventId = await this.calendar.putObject(userId, cal, null, fresh.cal.toString(), uid, null);
    }

    if (organizer && !mine.has(organizer.address.toLowerCase())) {
      const lang = await this.lang(userId);
      const t = TEXT[lang];
      const from = await resolveSender(this.ctx, userId, accountId, undefined, me.address);
      const label = partstat === 'ACCEPTED' ? t.accepted : partstat === 'TENTATIVE' ? t.tentative : t.declined;
      const reply = buildReply(parsed, { name: from.name ?? me.name, address: me.address }, partstat, comment);
      const intro = t.replyIntro(who(from), t.replyVerb[partstat] ?? partstat.toLowerCase());
      const html = summaryHtml(parsed, intro, lang) + (comment ? `<p style="white-space:pre-wrap">${esc(comment)}</p>` : '');
      await this.send(userId, accountId, from, [organizer], `${label}: ${String(ev.getFirstPropertyValue('summary') ?? '')}`, html, 'REPLY', reply);
    }
    return { ok: true, eventId };
  }

  /** Absage übernehmen (Termin entfernen) bzw. Antwort eines Teilnehmers eintragen */
  async apply(userId: string, accountId: string, messageId: string): Promise<{ ok: true; changed: boolean }> {
    const { parsed, ev, method } = await this.loadInvite(userId, accountId, messageId);
    const uid = String(ev.getFirstPropertyValue('uid') ?? '');
    const found = uid ? await this.calendar.findByUid(userId, uid) : null;
    if (!found) return { ok: true, changed: false };
    if (method === 'CANCEL') {
      const rid = ev.getFirstPropertyValue('recurrence-id');
      if (rid && found.parsed.master?.hasProperty('rrule')) {
        const ics = deleteOccurrence(found.parsed, recurrenceIdString(rid as Parameters<typeof recurrenceIdString>[0]));
        await this.calendar.putObject(userId, found.cal.dto.id, found.href, ics, uid, found.etag || '*');
      } else {
        await this.calendar.deleteObject(userId, found.cal.dto.id, found.href, found.etag || null);
      }
      return { ok: true, changed: true };
    }
    if (method === 'REPLY') {
      const changed = applyReply(found.parsed, parsed);
      if (changed) await this.calendar.putObject(userId, found.cal.dto.id, found.href, found.parsed.cal.toString(), uid, found.etag || '*');
      return { ok: true, changed: !!changed };
    }
    throw badRequest('Für diese Nachricht gibt es nichts zu übernehmen');
  }
}

/** text/calendar-Teil einer Nachricht (oder .ics-Anhang) */
export function findCalendarPart<T extends { id: string; filename: string; contentType: string }>(attachments: T[]): T | undefined {
  return (
    attachments.find((a) => a.contentType.toLowerCase().startsWith('text/calendar')) ??
    attachments.find((a) => /\.ics$/i.test(a.filename) || a.contentType.toLowerCase() === 'application/ics')
  );
}
