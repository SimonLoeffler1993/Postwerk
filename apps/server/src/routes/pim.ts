import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  contactInputSchema,
  davAccountInputSchema,
  davAccountUpdateSchema,
  eventSaveSchema,
  eventTimeSchema,
  invitationRespondSchema,
  pimSettingsSchema,
  type AddressDTO,
  type EventDTO,
  type EventInput,
} from '@postwerk/shared';
import { authGuard, requireUser, type AppContext } from '../context.js';
import { parse } from '../lib/validate.js';
import { badRequest, HttpError } from '../lib/errors.js';
import type { PimSources } from '../services/dav/sources.js';
import type { DavAccountService } from '../services/dav/accounts.js';
import type { CalendarService } from '../services/nextcloud/calendar.js';
import type { ContactsService } from '../services/nextcloud/contacts.js';
import type { Geocoder } from '../services/geocoder.js';
import { accountForAddress, myAddresses, resolveSender, type InvitationService } from '../services/nextcloud/invitations.js';
import { shiftSeries } from '../services/nextcloud/shift.js';
import { attendeesOf, organizerOf } from '../services/nextcloud/ical.js';

interface Deps {
  ctx: AppContext;
  pim: PimSources;
  davAccounts: DavAccountService;
  calendar: CalendarService;
  contacts: ContactsService;
  invitations: InvitationService;
  geocoder: Geocoder;
}

type CalParams = { Params: { cal: string } };
type EventParams = { Params: { cal: string; id: string } };
type BookParams = { Params: { book: string } };
type ContactParams = { Params: { book: string; id: string } };
type MsgParams = { Params: { accountId: string; messageId: string } };

const contactUpdateSchema = contactInputSchema.and(z.object({ etag: z.string().optional() }));

/** Kalender, Kontakte und Einladungen über die Nextcloud und fremde CalDAV-/CardDAV-Konten */
export default async function pimRoutes(app: FastifyInstance, { ctx, pim, davAccounts, calendar, contacts, invitations, geocoder }: Deps) {
  app.addHook('preHandler', authGuard);

  /** Fehler beim Versand der Einladungen melden, ohne das Speichern rückgängig zu machen */
  const trySend = async (fn: () => Promise<void>): Promise<string | undefined> => {
    try {
      await fn();
      return undefined;
    } catch (err) {
      ctx.log.warn({ err }, 'Einladung konnte nicht gesendet werden');
      return (err as Error).message || 'Versand fehlgeschlagen';
    }
  };

  /* --------------------------- Quellen & Einstellungen --------------------------- */

  app.get('/api/pim', async (req) => pim.status(requireUser(req).id));

  const saveSettings = async (req: FastifyRequest) => pim.saveSettings(requireUser(req).id, parse(pimSettingsSchema.partial(), req.body));
  app.put('/api/pim/settings', saveSettings);
  // frühere Adresse (die Einstellungen lagen bei der Nextcloud)
  app.put('/api/nextcloud/pim', saveSettings);

  app.get('/api/dav-accounts', async (req) => davAccounts.list(requireUser(req).id));
  app.post('/api/dav-accounts', async (req) => davAccounts.create(requireUser(req).id, parse(davAccountInputSchema, req.body)));
  app.put<{ Params: { id: string } }>('/api/dav-accounts/:id', async (req) =>
    davAccounts.update(requireUser(req).id, req.params.id, parse(davAccountUpdateSchema, req.body)),
  );
  app.post<{ Params: { id: string } }>('/api/dav-accounts/:id/rediscover', async (req) => davAccounts.rediscover(requireUser(req).id, req.params.id));
  app.delete<{ Params: { id: string } }>('/api/dav-accounts/:id', async (req) => {
    await davAccounts.remove(requireUser(req).id, req.params.id);
    return { ok: true };
  });

  /* -------------------------------- Kalender -------------------------------- */

  app.get('/api/calendars', async (req) => calendar.calendars(requireUser(req).id));

  app.get<{ Querystring: { from?: string; to?: string } }>('/api/calendars/events', async (req) => {
    const user = requireUser(req);
    const from = Date.parse(req.query.from ?? '');
    const to = Date.parse(req.query.to ?? '');
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw badRequest('Zeitraum fehlt');
    return calendar.events(user.id, from, to, await myAddresses(ctx, user.id));
  });

  app.get<EventParams & { Querystring: { recurrenceId?: string } }>('/api/calendars/:cal/events/:id', async (req) =>
    calendar.get(requireUser(req).id, req.params.cal, req.params.id, req.query.recurrenceId || null),
  );

  app.post<CalParams>('/api/calendars/:cal/events', async (req) => {
    const user = requireUser(req);
    const body = parse(eventSaveSchema, req.body);
    const sender = body.invite ? await resolveSender(ctx, user.id, body.invite.accountId, body.invite.identityId) : null;
    const { event, result } = await calendar.create(user.id, req.params.cal, body.event, sender);
    let inviteError: string | undefined;
    if (sender && body.invite && result.needsInvite) {
      inviteError = await trySend(() => invitations.sendInvites(user.id, { accountId: body.invite!.accountId, from: sender }, result.cal, { isUpdate: false, removed: [] }));
    }
    return { event, inviteError };
  });

  /** Termin ändern und – als Organisator – Teilnehmer benachrichtigen (PUT und Ziehen im Kalender) */
  const updateWithInvites = async (
    userId: string,
    calId: string,
    id: string,
    body: Omit<z.infer<typeof eventSaveSchema>, 'event'> & { event: EventInput; etag?: string },
    current: EventDTO,
  ) => {
    const mine = await myAddresses(ctx, userId);
    // Termine anderer Organisatoren: Organisator nicht ersetzen, keine Einladungen senden
    const foreign = !!current.organizer && !mine.has(current.organizer.address.toLowerCase());
    const sender = body.invite && !foreign ? await resolveSender(ctx, userId, body.invite.accountId, body.invite.identityId, current.organizer?.address) : null;
    const { event, result } = await calendar.update(userId, calId, id, body.event, {
      scope: body.scope,
      recurrenceId: body.recurrenceId,
      organizer: sender,
      targetCalId: body.calendarId,
      etag: body.etag,
    });
    let inviteError: string | undefined;
    if (sender && body.invite && (result.needsInvite || result.removedAttendees.length)) {
      inviteError = await trySend(() =>
        result.needsInvite
          ? invitations.sendInvites(userId, { accountId: body.invite!.accountId, from: sender }, result.cal, { isUpdate: true, removed: result.removedAttendees })
          : invitations.sendCancel(userId, { accountId: body.invite!.accountId, from: sender }, result.cal, result.removedAttendees),
      );
    }
    return { event, inviteError };
  };

  app.put<EventParams>('/api/calendars/:cal/events/:id', async (req) => {
    const user = requireUser(req);
    const body = parse(eventSaveSchema.and(z.object({ etag: z.string().optional() })), req.body);
    const current = await calendar.get(user.id, req.params.cal, req.params.id);
    return updateWithInvites(user.id, req.params.cal, req.params.id, body, current);
  });

  /** Nur Beginn/Ende ändern (Verschieben bzw. Länge ändern per Ziehen) – alle übrigen Angaben bleiben */
  app.patch<EventParams>('/api/calendars/:cal/events/:id/time', async (req) => {
    const user = requireUser(req);
    const t = parse(eventTimeSchema, req.body);
    const series = await calendar.get(user.id, req.params.cal, req.params.id);
    const isSeries = !!series.recurrence || !!series.recurrenceCustom;
    const occurrenceRid = isSeries ? (t.recurrenceId ?? null) : null;
    const current = occurrenceRid ? await calendar.get(user.id, req.params.cal, req.params.id, occurrenceRid) : series;
    if (current.readOnly) throw new HttpError(403, 'Dieser Kalender ist schreibgeschützt', 'forbidden');

    let time = { allDay: t.allDay, start: t.start, end: t.end, timezone: t.timezone };
    // ganze Serie: Serienbeginn um dieselbe (Wanduhr-)Differenz verschieben wie den gezogenen Einzeltermin
    if (isSeries && t.scope === 'all' && occurrenceRid) time = shiftSeries(series, current, time);

    const scope = isSeries && t.scope === 'this' && occurrenceRid ? 'this' : 'all';
    const event: EventInput = {
      title: current.title,
      location: current.location,
      description: current.description,
      reminderMinutes: current.reminderMinutes,
      attendees: current.attendees.map((a) => ({ address: a.address, name: a.name, role: a.role })),
      ...time,
    };
    // Absender für Benachrichtigungen: Postfach mit der Adresse des Organisators
    const accountId = t.notify && current.organizer && current.attendees.length ? await accountForAddress(ctx, user.id, current.organizer.address) : null;
    return updateWithInvites(
      user.id,
      req.params.cal,
      req.params.id,
      { event, scope, recurrenceId: scope === 'this' ? occurrenceRid : null, etag: t.etag, invite: accountId ? { accountId } : null },
      current,
    );
  });

  app.delete<EventParams & { Querystring: { scope?: string; recurrenceId?: string; notify?: string } }>('/api/calendars/:cal/events/:id', async (req) => {
    const user = requireUser(req);
    const scope = req.query.scope === 'this' ? 'this' : 'all';
    const { before, after } = await calendar.remove(user.id, req.params.cal, req.params.id, scope, req.query.recurrenceId || null);
    let inviteError: string | undefined;
    const ev = before.master ?? before.overrides[0];
    const organizer: AddressDTO | null = ev ? organizerOf(ev) : null;
    const accountId = req.query.notify;
    if (accountId && ev && organizer && attendeesOf(ev).length) {
      const mine = await myAddresses(ctx, user.id);
      if (mine.has(organizer.address.toLowerCase())) {
        const from = await resolveSender(ctx, user.id, accountId, undefined, organizer.address);
        inviteError = await trySend(() =>
          after
            ? invitations.sendInvites(user.id, { accountId, from }, after.cal, { isUpdate: true, removed: [] })
            : invitations.sendCancel(user.id, { accountId, from }, before.cal),
        );
      }
    }
    return { ok: true, inviteError };
  });

  /* -------------------------------- Kontakte -------------------------------- */

  app.get('/api/addressbooks', async (req) => contacts.addressbooks(requireUser(req).id));

  app.get<{ Querystring: { book?: string } }>('/api/contacts', async (req) => contacts.list(requireUser(req).id, req.query.book || undefined));

  app.get<{ Querystring: { q?: string } }>('/api/contacts/search', async (req) => {
    const user = requireUser(req);
    // ohne Adressbücher einfach keine Vorschläge
    if (!(await pim.hasContacts(user.id))) return [];
    return contacts.search(user.id, (req.query.q ?? '').slice(0, 200));
  });

  // Orts-Vorschläge für Termine: Kontakte und Kartendienst getrennt, damit ein langsamer Dienst nicht aufhält
  app.get<{ Querystring: { q?: string } }>('/api/contacts/places', async (req) => {
    const user = requireUser(req);
    if (!(await pim.hasContacts(user.id))) return [];
    return contacts.searchPlaces(user.id, (req.query.q ?? '').slice(0, 200));
  });

  app.get<{ Querystring: { q?: string; lang?: string } }>(
    '/api/places',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (req) => geocoder.search((req.query.q ?? '').slice(0, 200), req.query.lang),
  );

  app.get<{ Querystring: { address?: string } }>('/api/contacts/by-email', async (req) => {
    const user = requireUser(req);
    if (!req.query.address || !(await pim.hasContacts(user.id))) return { contact: null };
    return { contact: await contacts.findByEmail(user.id, req.query.address) };
  });

  app.get<ContactParams>('/api/addressbooks/:book/contacts/:id', async (req) => contacts.get(requireUser(req).id, req.params.book, req.params.id));

  app.post<BookParams>('/api/addressbooks/:book/contacts', async (req) =>
    contacts.create(requireUser(req).id, req.params.book, parse(contactInputSchema, req.body)),
  );

  app.put<ContactParams>('/api/addressbooks/:book/contacts/:id', async (req) => {
    const { etag, ...input } = parse(contactUpdateSchema, req.body);
    return contacts.update(requireUser(req).id, req.params.book, req.params.id, input, etag);
  });

  app.delete<ContactParams>('/api/addressbooks/:book/contacts/:id', async (req) => {
    await contacts.remove(requireUser(req).id, req.params.book, req.params.id);
    return { ok: true };
  });

  /* ------------------------------- Einladungen ------------------------------- */

  app.get<MsgParams>('/api/accounts/:accountId/messages/:messageId/invitation', async (req) =>
    invitations.get(requireUser(req).id, req.params.accountId, req.params.messageId),
  );

  app.post<MsgParams>('/api/accounts/:accountId/messages/:messageId/invitation/respond', async (req) => {
    const { partstat, calendarId, comment } = parse(invitationRespondSchema, req.body);
    return invitations.respond(requireUser(req).id, req.params.accountId, req.params.messageId, partstat, calendarId, comment);
  });

  app.post<MsgParams>('/api/accounts/:accountId/messages/:messageId/invitation/apply', async (req) =>
    invitations.apply(requireUser(req).id, req.params.accountId, req.params.messageId),
  );
}
