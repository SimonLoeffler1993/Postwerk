import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eventInputSchema, type EventInput } from '@postwerk/shared';
import { MockNextcloud } from './nextcloud-mock.js';
import { MockEasServer } from './eas-mock.js';
import {
  buildItip,
  buildReply,
  createEvent,
  deleteOccurrence,
  expand,
  parseCalendar,
  recurrenceOf,
  timeString,
  updateEvent,
} from '../src/services/nextcloud/ical.js';
import { applyContact, contactFields, parseVcard } from '../src/services/nextcloud/vcard.js';
import { buildRaw, parseRaw } from '../src/mail/mime.js';
import { findCalendarPart } from '../src/services/nextcloud/invitations.js';
import { parseMultistatus, text } from '../src/services/nextcloud/dav.js';

const ev = (e: Partial<EventInput> & Pick<EventInput, 'start' | 'end'>): EventInput =>
  eventInputSchema.parse({ allDay: false, timezone: 'Europe/Berlin', title: 'Termin', ...e });

const SERIES = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//DE',
  'BEGIN:VTIMEZONE',
  'TZID:Europe/Berlin',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:serie-1',
  'DTSTAMP:20260101T000000Z',
  'DTSTART;TZID=Europe/Berlin:20260320T090000',
  'DTEND;TZID=Europe/Berlin:20260320T100000',
  'RRULE:FREQ=WEEKLY;COUNT=5',
  'EXDATE;TZID=Europe/Berlin:20260403T090000',
  'SUMMARY:Jour fixe',
  'X-UNBEKANNT:bleibt',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:serie-1',
  'DTSTAMP:20260101T000000Z',
  'RECURRENCE-ID;TZID=Europe/Berlin:20260410T090000',
  'DTSTART;TZID=Europe/Berlin:20260410T140000',
  'DTEND;TZID=Europe/Berlin:20260410T150000',
  'SUMMARY:Jour fixe (verschoben)',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

const range = (a: string, b: string) => [Date.parse(a), Date.parse(b)] as const;

describe('iCalendar', () => {
  it('expandiert Serien mit Sommerzeit, EXDATE und verschobenem Einzeltermin', () => {
    const inst = expand(parseCalendar(SERIES), ...range('2026-03-01T00:00:00Z', '2026-05-01T00:00:00Z'));
    expect(inst.map((i) => [timeString(i.start), i.recurrenceId])).toEqual([
      ['2026-03-20T08:00:00.000Z', '2026-03-20T09:00:00'],
      ['2026-03-27T08:00:00.000Z', '2026-03-27T09:00:00'],
      // 3.4. per EXDATE entfernt, ab 29.3. Sommerzeit
      ['2026-04-10T12:00:00.000Z', '2026-04-10T09:00:00'],
      ['2026-04-17T07:00:00.000Z', '2026-04-17T09:00:00'],
    ]);
    expect(inst[2].vevent.getFirstPropertyValue('summary')).toBe('Jour fixe (verschoben)');
    // Zeitraum begrenzt die Ausgabe
    expect(expand(parseCalendar(SERIES), ...range('2026-04-01T00:00:00Z', '2026-04-11T00:00:00Z'))).toHaveLength(1);
  });

  it('ganztägige Termine: Datum und exklusives Ende', () => {
    const r = createEvent(ev({ allDay: true, start: '2026-05-01', end: '2026-05-03' }), null);
    const [i] = expand(parseCalendar(r.ics), ...range('2026-04-30T00:00:00Z', '2026-05-10T00:00:00Z'));
    expect([timeString(i.start), timeString(i.end)]).toEqual(['2026-05-01', '2026-05-03']);
    expect(r.ics).toContain('DTSTART;VALUE=DATE:20260501');
  });

  it('neuer Termin: Zeitzone eingebettet, Wiederholung und Erinnerung', () => {
    const r = createEvent(
      ev({ start: '2026-06-01T10:00', end: '2026-06-01T11:30', recurrence: { freq: 'WEEKLY', interval: 2, byDay: ['MO', 'WE'], until: '2026-07-31' }, reminderMinutes: 15 }),
      null,
    );
    expect(r.ics).toContain('DTSTART;TZID=Europe/Berlin:20260601T100000');
    expect(r.ics).toContain('BEGIN:VTIMEZONE');
    expect(r.ics).toMatch(/RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20260731T215959Z/);
    expect(r.ics).toContain('TRIGGER:-PT15M');
    const p = parseCalendar(r.ics);
    expect(recurrenceOf(p.master!).recurrence).toEqual({ freq: 'WEEKLY', interval: 2, byDay: ['MO', 'WE'], until: '2026-07-31', count: null });
    expect(recurrenceOf(parseCalendar(SERIES.replace('RRULE:FREQ=WEEKLY;COUNT=5', 'RRULE:FREQ=MONTHLY;BYDAY=2MO')).master!).custom).toBe('FREQ=MONTHLY;BYDAY=2MO');
  });

  it('Ändern behält unbekannte Eigenschaften; scope "this" legt einen Einzeltermin an', () => {
    const all = updateEvent(parseCalendar(SERIES), ev({ title: 'Jour fixe neu', start: '2026-03-20T09:00', end: '2026-03-20T10:00' }), { scope: 'all', organizer: null });
    expect(all.ics).toContain('X-UNBEKANNT:bleibt');
    expect(all.ics).toContain('SUMMARY:Jour fixe neu');
    // Zeit unverändert → keine neue Sequenz
    expect(all.ics).not.toContain('SEQUENCE:1');

    const one = updateEvent(parseCalendar(SERIES), ev({ title: 'Einmal später', start: '2026-03-27T11:00', end: '2026-03-27T12:00' }), {
      scope: 'this',
      recurrenceId: '2026-03-27T09:00:00',
      organizer: null,
    });
    const p = parseCalendar(one.ics);
    expect(p.overrides).toHaveLength(2);
    const inst = expand(p, ...range('2026-03-26T00:00:00Z', '2026-03-28T00:00:00Z'));
    expect(inst.map((i) => [timeString(i.start), i.vevent.getFirstPropertyValue('summary')])).toEqual([['2026-03-27T10:00:00.000Z', 'Einmal später']]);
    expect(p.master!.getFirstPropertyValue('summary')).toBe('Jour fixe');

    const del = deleteOccurrence(parseCalendar(SERIES), '2026-04-10T09:00:00');
    const after = expand(parseCalendar(del), ...range('2026-04-09T00:00:00Z', '2026-04-12T00:00:00Z'));
    expect(after).toHaveLength(0);
  });

  it('Teilnehmer: SCHEDULE-AGENT=CLIENT im Kalender, iTIP ohne interne Parameter', () => {
    const r = createEvent(ev({ start: '2026-06-01T10:00', end: '2026-06-01T11:00', attendees: [{ address: 'bernd@example.org', name: 'Bernd' }], reminderMinutes: 10 }), {
      address: 'anna@example.org',
      name: 'Anna',
    });
    const unfolded = r.ics.replace(/\r\n /g, '');
    expect(unfolded).toMatch(/ATTENDEE;[^\r\n]*SCHEDULE-AGENT=CLIENT[^\r\n]*:mailto:bernd@example.org/);
    expect(unfolded).toMatch(/ORGANIZER;CN=Anna;SCHEDULE-AGENT=CLIENT:mailto:anna@example.org/);
    expect(() => createEvent(ev({ start: '2026-06-01T10:00', end: '2026-06-01T11:00', attendees: [{ address: 'b@x.de' }] }), null)).toThrow(/Organisator/);

    const itip = buildItip(r.cal, 'REQUEST').replace(/\r\n /g, '');
    expect(itip).toContain('METHOD:REQUEST');
    expect(itip).not.toContain('SCHEDULE-AGENT');
    expect(itip).not.toContain('VALARM');

    const reply = buildReply(parseCalendar(itip), { address: 'bernd@example.org', name: 'Bernd' }, 'ACCEPTED', 'Bis dann').replace(/\r\n /g, '');
    expect(reply).toContain('METHOD:REPLY');
    expect(reply).toMatch(/ATTENDEE;CN=Bernd;PARTSTAT=ACCEPTED:mailto:bernd@example.org/);
    expect(reply).toContain('COMMENT:Bis dann');
    expect(reply).toContain('ORGANIZER');
  });

  it('Mail mit Einladung: text/calendar mit method, wird beim Empfang erkannt', async () => {
    const r = createEvent(ev({ start: '2026-06-01T10:00', end: '2026-06-01T11:00', attendees: [{ address: 'bernd@example.org' }] }), { address: 'anna@example.org' });
    const raw = await buildRaw({
      from: { address: 'anna@example.org' },
      to: [{ address: 'bernd@example.org' }],
      cc: [],
      bcc: [],
      subject: 'Einladung',
      html: '<p>Hallo</p>',
      attachments: [],
      icalEvent: { method: 'REQUEST', content: buildItip(r.cal, 'REQUEST') },
    });
    expect(raw.toString()).toMatch(/Content-Type: text\/calendar; charset=utf-8; method=REQUEST/);
    const parsed = await parseRaw(raw);
    const part = findCalendarPart(parsed.attachments);
    expect(part).toBeTruthy();
    expect(part!.content.toString()).toContain('METHOD:REQUEST');
  });
});

describe('vCard', () => {
  it('liest Felder und behält beim Ändern unbekannte Eigenschaften', () => {
    const raw = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:k1\r\nFN:Max Mustermann\r\nN:Mustermann;Max;;Dr.;\r\nEMAIL;TYPE=INTERNET,WORK:max@example.org\r\nTEL;TYPE=CELL:+49 170 1\r\nADR;TYPE=HOME:;;Hauptstr. 1;Berlin;;10115;DE\r\nBDAY;X-APPLE-OMIT-YEAR=1604:1604-05-03\r\nX-SOCIAL:@max\r\nEND:VCARD\r\n';
    const f = contactFields(parseVcard(raw));
    expect(f).toMatchObject({
      fn: 'Max Mustermann',
      name: { family: 'Mustermann', given: 'Max', prefix: 'Dr.' },
      emails: [{ type: 'work', value: 'max@example.org' }],
      phones: [{ type: 'cell', value: '+49 170 1' }],
      addresses: [{ type: 'home', street: 'Hauptstr. 1', city: 'Berlin', postcode: '10115', country: 'DE' }],
      birthday: '--05-03',
    });
    const { vcard } = applyContact(parseVcard(raw), { ...f, title: 'Chef', emails: [...f.emails, { type: 'home', value: 'max@privat.de' }] });
    expect(vcard).toContain('X-SOCIAL:@max');
    expect(vcard).toContain('ADR;TYPE=HOME:;;Hauptstr. 1;Berlin;;10115;DE');
    expect(vcard).toContain('EMAIL;TYPE=INTERNET,HOME:max@privat.de');
    expect(contactFields(parseVcard(vcard)).birthday).toBe('--05-03');
  });

  it('liest address-data mit numerischen Entities wie von Nextcloud (&#13;)', () => {
    const xml =
      '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/remote.php/dav/addressbooks/users/admin/testbuch/k.vcf</d:href>' +
      '<d:propstat><d:prop><d:getetag>&quot;e1&quot;</d:getetag><card:address-data>BEGIN:VCARD&#13;\nVERSION:3.0&#13;\nUID:k&#13;\nFN:K&#xE4;tze &amp; Co&#13;\nEMAIL;TYPE=HOME:test@mail.de&#13;\nEND:VCARD&#13;\n</card:address-data></d:prop>' +
      '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>';
    const [r] = parseMultistatus(xml);
    expect(text(r.props.getetag)).toBe('"e1"');
    const f = contactFields(parseVcard(text(r.props['address-data'])));
    expect(f.fn).toBe('Kätze & Co');
    expect(f.emails).toEqual([{ type: 'home', value: 'test@mail.de' }]);
  });
});

describe('Kalender & Kontakte über die HTTP-API', () => {
  let nc: MockNextcloud;
  let eas: MockEasServer;
  let app: FastifyInstance;
  let cookie = '';
  let csrf = '';
  let accountId = '';
  let personal = '';
  let shared = '';

  const req = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as never, headers: { cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}) } });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };
  const ics = (name: string) => nc.calendars.get('personal')!.objects.get(name)?.data ?? '';

  beforeAll(async () => {
    nc = await new MockNextcloud().start();
    eas = await new MockEasServer().start();
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    app = (await buildApp(openDb(':memory:'), { logger: false })).app;
    const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'anna', password: 'geheim123' } });
    cookie = String(setup.headers['set-cookie']).split(';')[0];
    csrf = JSON.parse(setup.body).csrfToken;
    const acc = await req('POST', '/api/accounts', {
      protocol: 'eas',
      name: 'Exchange',
      email: 'anna@example.org',
      config: { serverUrl: eas.url, username: 'anna', authType: 'basic' },
      password: 'geheim',
    });
    accountId = acc.body.id;
  });

  afterAll(async () => {
    await app.close();
    await nc.stop();
    await eas.stop();
  });

  it('ohne Nextcloud: 400 bzw. keine Vorschläge', async () => {
    expect((await req('GET', '/api/calendars')).status).toBe(400);
    expect((await req('GET', '/api/contacts')).status).toBe(400);
    expect((await req('GET', '/api/contacts/search?q=max')).body).toEqual([]);
  });

  it('listet Kalender (ohne reine Aufgabenlisten) mit Farbe und Schreibrecht', async () => {
    const start = await req('POST', '/api/nextcloud/login', { serverUrl: nc.url });
    nc.loginCompleted = true;
    expect((await req('POST', `/api/nextcloud/login/${start.body.flowId}/poll`)).body).toEqual({ done: true });
    const cals = await req('GET', '/api/calendars');
    expect(cals.body.map((c: { name: string; color: string; readOnly: boolean }) => [c.name, c.color, c.readOnly])).toEqual([
      ['Persönlich', '#795AAB', false],
      ['Team (Bob)', '#E9322D', true],
    ]);
    personal = cals.body[0].id;
    shared = cals.body[1].id;
  });

  it('Termine anlegen, als Serie abrufen, einzeln ändern und löschen', async () => {
    const created = await req('POST', `/api/calendars/${personal}/events`, {
      event: { title: 'Sprint', allDay: false, start: '2026-06-01T10:00', end: '2026-06-01T11:00', timezone: 'Europe/Berlin', recurrence: { freq: 'DAILY', interval: 1, count: 3 } },
    });
    expect(created.status).toBe(200);
    const id = created.body.event.id;
    expect(created.body.event).toMatchObject({ title: 'Sprint', start: '2026-06-01T08:00:00.000Z', timezone: 'Europe/Berlin', recurrence: { freq: 'DAILY', count: 3 } });

    const list = await req('GET', '/api/calendars/events?from=2026-06-01T00:00:00Z&to=2026-06-08T00:00:00Z');
    expect(list.body.map((e: { start: string; recurrenceId: string }) => e.recurrenceId)).toEqual(['2026-06-01T10:00:00', '2026-06-02T10:00:00', '2026-06-03T10:00:00']);
    expect(list.body[0]).toMatchObject({ color: '#795AAB', recurring: true, readOnly: false });

    const occ = await req('GET', `/api/calendars/${personal}/events/${id}?recurrenceId=2026-06-02T10:00:00`);
    expect(occ.body).toMatchObject({ start: '2026-06-02T08:00:00.000Z', recurrenceId: '2026-06-02T10:00:00' });

    const moved = await req('PUT', `/api/calendars/${personal}/events/${id}`, {
      event: { title: 'Sprint (später)', allDay: false, start: '2026-06-02T15:00', end: '2026-06-02T16:00', timezone: 'Europe/Berlin' },
      scope: 'this',
      recurrenceId: '2026-06-02T10:00:00',
    });
    expect(moved.status).toBe(200);
    const after = await req('GET', '/api/calendars/events?from=2026-06-01T00:00:00Z&to=2026-06-08T00:00:00Z');
    expect(after.body.map((e: { title: string; start: string }) => [e.title, e.start])).toEqual([
      ['Sprint', '2026-06-01T08:00:00.000Z'],
      ['Sprint (später)', '2026-06-02T13:00:00.000Z'],
      ['Sprint', '2026-06-03T08:00:00.000Z'],
    ]);

    expect((await req('DELETE', `/api/calendars/${personal}/events/${id}?scope=this&recurrenceId=2026-06-03T10:00:00`)).status).toBe(200);
    const fewer = await req('GET', '/api/calendars/events?from=2026-06-01T00:00:00Z&to=2026-06-08T00:00:00Z');
    expect(fewer.body).toHaveLength(2);

    // veraltetes ETag → Konflikt
    const stale = await req('PUT', `/api/calendars/${personal}/events/${id}`, {
      event: { title: 'X', allDay: false, start: '2026-06-01T10:00', end: '2026-06-01T11:00', timezone: 'Europe/Berlin' },
      etag: created.body.event.etag,
    });
    expect(stale.status).toBe(409);

    expect((await req('DELETE', `/api/calendars/${personal}/events/${id}`)).status).toBe(200);
    expect((await req('GET', '/api/calendars/events?from=2026-06-01T00:00:00Z&to=2026-06-08T00:00:00Z')).body).toHaveLength(0);
  });

  it('Ziehen im Kalender: nur die Zeit ändern, alles andere bleibt', async () => {
    const range = '?from=2026-08-01T00:00:00Z&to=2026-08-31T00:00:00Z';
    const sentBefore = eas.sent.length;
    const created = await req('POST', `/api/calendars/${personal}/events`, {
      event: {
        title: 'Workshop',
        allDay: false,
        start: '2026-08-03T10:00',
        end: '2026-08-03T11:00',
        timezone: 'Europe/Berlin',
        location: 'Raum 1',
        description: 'Agenda folgt',
        reminderMinutes: 30,
        attendees: [{ address: 'bernd@example.org', name: 'Bernd' }],
      },
      invite: { accountId },
    });
    const id = created.body.event.id;
    expect(eas.sent.length).toBe(sentBefore + 1);

    // verschieben ohne Benachrichtigung
    const moved = await req('PATCH', `/api/calendars/${personal}/events/${id}/time`, {
      allDay: false,
      start: '2026-08-04T14:15',
      end: '2026-08-04T16:00',
      timezone: 'Europe/Berlin',
    });
    expect(moved.status).toBe(200);
    expect(moved.body.event).toMatchObject({
      start: '2026-08-04T12:15:00.000Z',
      end: '2026-08-04T14:00:00.000Z',
      title: 'Workshop',
      location: 'Raum 1',
      description: 'Agenda folgt',
      reminderMinutes: 30,
      attendees: [{ address: 'bernd@example.org', name: 'Bernd' }],
    });
    expect(eas.sent.length).toBe(sentBefore + 1);
    // mit Benachrichtigung: Update an die Teilnehmer über das Postfach des Organisators
    const again = await req('PATCH', `/api/calendars/${personal}/events/${id}/time`, {
      allDay: false,
      start: '2026-08-05T09:00',
      end: '2026-08-05T10:00',
      timezone: 'Europe/Berlin',
      notify: true,
    });
    expect(again.body.inviteError).toBeUndefined();
    expect(eas.sent.length).toBe(sentBefore + 2);
    expect(eas.sent.at(-1)!.mime).toMatch(/method=REQUEST/);
    expect((await req('PATCH', `/api/calendars/${personal}/events/${id}/time`, { allDay: false, start: '2026-08-05T11:00', end: '2026-08-05T10:00' })).status).toBe(400);
    await req('DELETE', `/api/calendars/${personal}/events/${id}`);

    // Serie: nur dieser Termin bzw. alle (Serienbeginn um dieselbe Differenz verschoben)
    const series = await req('POST', `/api/calendars/${personal}/events`, {
      event: { title: 'Daily', allDay: false, start: '2026-08-10T09:00', end: '2026-08-10T09:15', timezone: 'Europe/Berlin', recurrence: { freq: 'DAILY', interval: 1, count: 3 } },
    });
    const sid = series.body.event.id;
    const one = await req('PATCH', `/api/calendars/${personal}/events/${sid}/time`, {
      allDay: false,
      start: '2026-08-11T13:00',
      end: '2026-08-11T13:30',
      timezone: 'Europe/Berlin',
      scope: 'this',
      recurrenceId: '2026-08-11T09:00:00',
    });
    expect(one.status).toBe(200);
    const starts = async () => (await req('GET', `/api/calendars/events${range}`)).body.map((e: { start: string; end: string }) => [e.start, e.end]);
    expect(await starts()).toEqual([
      ['2026-08-10T07:00:00.000Z', '2026-08-10T07:15:00.000Z'],
      ['2026-08-11T11:00:00.000Z', '2026-08-11T11:30:00.000Z'],
      ['2026-08-12T07:00:00.000Z', '2026-08-12T07:15:00.000Z'],
    ]);
    const all = await req('PATCH', `/api/calendars/${personal}/events/${sid}/time`, {
      allDay: false,
      start: '2026-08-13T10:00',
      end: '2026-08-13T10:30',
      timezone: 'Europe/Berlin',
      scope: 'all',
      recurrenceId: '2026-08-12T09:00:00',
    });
    expect(all.status).toBe(200);
    // dritter Termin 12.8. 09:00 → 13.8. 10:00: +1 Tag +1 h, Dauer 30 min
    expect(all.body.event).toMatchObject({ start: '2026-08-11T08:00:00.000Z', end: '2026-08-11T08:30:00.000Z', title: 'Daily', recurrence: { freq: 'DAILY', count: 3 } });
    await req('DELETE', `/api/calendars/${personal}/events/${sid}`);

    // ganztägig auf einen anderen Tag
    const day = await req('POST', `/api/calendars/${personal}/events`, { event: { title: 'Urlaub', allDay: true, start: '2026-08-20', end: '2026-08-22' } });
    const dmoved = await req('PATCH', `/api/calendars/${personal}/events/${day.body.event.id}/time`, { allDay: true, start: '2026-08-24', end: '2026-08-26' });
    expect(dmoved.body.event).toMatchObject({ allDay: true, start: '2026-08-24', end: '2026-08-26', title: 'Urlaub' });
    await req('DELETE', `/api/calendars/${personal}/events/${day.body.event.id}`);
  });

  it('unveränderte Kalender werden nicht erneut abgefragt (ctag)', async () => {
    const before = nc.reports;
    await req('GET', '/api/calendars/events?from=2026-07-01T00:00:00Z&to=2026-07-08T00:00:00Z');
    const mid = nc.reports;
    await req('GET', '/api/calendars/events?from=2026-07-01T00:00:00Z&to=2026-07-08T00:00:00Z');
    expect(mid).toBeGreaterThan(before);
    expect(nc.reports).toBe(mid);
  });

  it('schreibgeschützte Kalender und ungültige IDs', async () => {
    const r = await req('POST', `/api/calendars/${shared}/events`, { event: { title: 'X', allDay: true, start: '2026-06-01', end: '2026-06-02' } });
    expect(r.status).toBe(403);
    // Termin in Bobs geteiltem Kalender lässt sich nicht verschieben
    nc.calendars.get('shared_by_bob')!.objects.set('bob.ics', {
      etag: '"b1"',
      data: ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:bob', 'DTSTAMP:20260101T000000Z', 'DTSTART;VALUE=DATE:20260601', 'DTEND;VALUE=DATE:20260602', 'SUMMARY:Bob', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'),
    });
    const bobId = Buffer.from(nc.davHref('cal', 'shared_by_bob', 'bob.ics')).toString('base64url');
    expect((await req('PATCH', `/api/calendars/${shared}/events/${bobId}/time`, { allDay: true, start: '2026-06-03', end: '2026-06-04' })).status).toBe(403);
    nc.calendars.get('shared_by_bob')!.objects.delete('bob.ics');
    const foreign = Buffer.from('/remote.php/dav/calendars/someone-else/personal/').toString('base64url');
    expect((await req('GET', `/api/calendars/${foreign}/events/xyz`)).status).toBe(404);
  });

  it('Einladung an Teilnehmer: Mail mit text/calendar, Nextcloud verschickt nichts selbst', async () => {
    const sentBefore = eas.sent.length;
    const r = await req('POST', `/api/calendars/${personal}/events`, {
      event: { title: 'Planung', allDay: false, start: '2026-06-10T14:00', end: '2026-06-10T15:00', timezone: 'Europe/Berlin', attendees: [{ address: 'bernd@example.org', name: 'Bernd' }] },
      invite: { accountId },
    });
    expect(r.status).toBe(200);
    expect(r.body.inviteError).toBeUndefined();
    const stored = ics(`${r.body.event.uid}.ics`).replace(/\r\n /g, '');
    expect(stored).toMatch(/ATTENDEE;[^\r\n]*SCHEDULE-AGENT=CLIENT/);
    expect(stored).toMatch(/ORGANIZER;[^\r\n]*:mailto:anna@example.org/);
    expect(eas.sent.length).toBe(sentBefore + 1);
    const mime = eas.sent.at(-1)!.mime;
    expect(mime).toMatch(/text\/calendar; charset=utf-8; method=REQUEST/);
    expect(mime).toMatch(/^Subject: Einladung: Planung/m);
    expect(mime).toMatch(/^To: .*bernd@example.org/m);

    // Teilnehmer entfernen → Absage
    const upd = await req('PUT', `/api/calendars/${personal}/events/${r.body.event.id}`, {
      event: { title: 'Planung', allDay: false, start: '2026-06-10T14:00', end: '2026-06-10T15:00', timezone: 'Europe/Berlin', attendees: [] },
      invite: { accountId },
    });
    expect(upd.status).toBe(200);
    expect(eas.sent.at(-1)!.mime).toMatch(/method=CANCEL/);
  });

  it('eingehende Einladung annehmen: Termin im Kalender, Antwort an den Organisator', async () => {
    const invite = createEvent(
      ev({ title: 'Kundentermin', start: '2026-06-12T09:00', end: '2026-06-12T10:00', attendees: [{ address: 'anna@example.org', name: 'Anna' }] }),
      { address: 'carla@example.org', name: 'Carla' },
    );
    const raw = await buildRaw({
      from: { address: 'carla@example.org', name: 'Carla' },
      to: [{ address: 'anna@example.org' }],
      cc: [],
      bcc: [],
      subject: 'Einladung: Kundentermin',
      html: '<p>Kommst du?</p>',
      attachments: [],
      icalEvent: { method: 'REQUEST', content: buildItip(invite.cal, 'REQUEST') },
    });
    const m = eas.deliver('1', { subject: 'Einladung: Kundentermin', from: 'carla@example.org' });
    m.mime = raw.toString('utf8');

    const list = await req('GET', `/api/accounts/${accountId}/messages?mailbox=1&offset=0&limit=50`);
    const msgId = list.body.items.find((i: { subject: string }) => i.subject === 'Einladung: Kundentermin').id;
    const msg = await req('GET', `/api/accounts/${accountId}/messages/${encodeURIComponent(msgId)}`);
    expect(msg.body.calendarPartId).toBeTruthy();

    const inv = await req('GET', `/api/accounts/${accountId}/messages/${encodeURIComponent(msgId)}/invitation`);
    expect(inv.body).toMatchObject({ method: 'REQUEST', title: 'Kundentermin', myAddress: 'anna@example.org', myPartstat: 'NEEDS-ACTION', existing: null, connected: true });
    expect(inv.body.organizer).toEqual({ address: 'carla@example.org', name: 'Carla' });

    const sentBefore = eas.sent.length;
    const res = await req('POST', `/api/accounts/${accountId}/messages/${encodeURIComponent(msgId)}/invitation/respond`, { partstat: 'ACCEPTED', comment: 'Gerne' });
    expect(res.status).toBe(200);
    const stored = ics(`${invite.uid}.ics`).replace(/\r\n /g, '');
    expect(stored).toMatch(/PARTSTAT=ACCEPTED[^\r\n]*:mailto:anna@example.org/);
    expect(stored).not.toContain('METHOD:');
    expect(eas.sent.length).toBe(sentBefore + 1);
    const reply = eas.sent.at(-1)!.mime;
    expect(reply).toMatch(/method=REPLY/);
    expect(reply).toMatch(/^To: .*carla@example.org/m);
    expect(reply).toMatch(/^Subject: Angenommen: Kundentermin/m);

    const again = await req('GET', `/api/accounts/${accountId}/messages/${encodeURIComponent(msgId)}/invitation`);
    expect(again.body.existing).toMatchObject({ calendarId: personal, myPartstat: 'ACCEPTED' });

    // Absage des Organisators entfernt den Termin
    const cancel = await buildRaw({
      from: { address: 'carla@example.org' },
      to: [{ address: 'anna@example.org' }],
      cc: [],
      bcc: [],
      subject: 'Abgesagt: Kundentermin',
      html: '<p>Leider nicht</p>',
      attachments: [],
      icalEvent: { method: 'CANCEL', content: buildItip(invite.cal, 'CANCEL') },
    });
    const c = eas.deliver('1', { subject: 'Abgesagt: Kundentermin', from: 'carla@example.org' });
    c.mime = cancel.toString('utf8');
    const list2 = await req('GET', `/api/accounts/${accountId}/messages?mailbox=1&offset=0&limit=50`);
    const cancelId = list2.body.items.find((i: { subject: string }) => i.subject === 'Abgesagt: Kundentermin').id;
    const applied = await req('POST', `/api/accounts/${accountId}/messages/${encodeURIComponent(cancelId)}/invitation/apply`);
    expect(applied.body).toEqual({ ok: true, changed: true });
    expect(ics(`${invite.uid}.ics`)).toBe('');
  });

  it('Kontakte: anlegen, suchen, ändern, löschen', async () => {
    const books = await req('GET', '/api/addressbooks');
    expect(books.body).toEqual([{ id: expect.any(String), name: 'Kontakte', readOnly: false, source: 'Nextcloud' }]);
    const book = books.body[0].id;

    const created = await req('POST', `/api/addressbooks/${book}/contacts`, {
      name: { given: 'Max', family: 'Mustermann' },
      org: 'Beispiel GmbH',
      emails: [{ type: 'work', value: 'max@example.org' }],
      phones: [{ type: 'cell', value: '+49 170 123' }],
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ fn: 'Max Mustermann', org: 'Beispiel GmbH', readOnly: false });
    const stored = [...nc.addressbooks.get('contacts')!.objects.values()][0].data;
    expect(stored).toContain('EMAIL;TYPE=INTERNET,WORK:max@example.org');

    expect((await req('GET', '/api/contacts/search?q=beisp')).body).toEqual([
      { name: 'Max Mustermann', address: 'max@example.org', contactId: created.body.id, addressbookId: book },
    ]);
    expect((await req('GET', '/api/contacts/by-email?address=MAX@example.org')).body.contact.id).toBe(created.body.id);

    const upd = await req('PUT', `/api/addressbooks/${book}/contacts/${created.body.id}`, { ...created.body, title: 'Einkauf', etag: created.body.etag });
    expect(upd.status).toBe(200);
    expect(upd.body.title).toBe('Einkauf');
    const stale = await req('PUT', `/api/addressbooks/${book}/contacts/${created.body.id}`, { ...created.body, etag: created.body.etag });
    expect(stale.status).toBe(409);

    expect((await req('GET', '/api/contacts')).body).toHaveLength(1);
    expect((await req('DELETE', `/api/addressbooks/${book}/contacts/${created.body.id}`)).status).toBe(200);
    expect((await req('GET', '/api/contacts')).body).toHaveLength(0);
  });

  it('Kalender-Einstellungen teilweise speichern', async () => {
    const r = await req('PUT', '/api/pim/settings', { hiddenCalendars: [shared], defaultCalendar: personal });
    expect(r.body).toMatchObject({ hiddenCalendars: [shared], defaultCalendar: personal, defaultReminder: 15 });
    const st = await req('GET', '/api/pim');
    expect(st.body).toMatchObject({ available: true, calendars: true, contacts: true, nextcloud: true, accounts: [] });
    expect(st.body.settings.hiddenCalendars).toEqual([shared]);
    // frühere Adresse funktioniert weiter
    await req('PUT', '/api/nextcloud/pim', { defaultReminder: 30 });
    expect((await req('GET', '/api/pim')).body.settings).toMatchObject({ defaultCalendar: personal, defaultReminder: 30 });
    // Speichern der Nextcloud-Einstellungen lässt die Kalender-Einstellungen unberührt
    const { pim: _p, ...rest } = (await req('GET', '/api/nextcloud')).body.settings;
    await req('PUT', '/api/nextcloud/settings', rest);
    expect((await req('GET', '/api/pim')).body.settings.defaultCalendar).toBe(personal);
  });
});
