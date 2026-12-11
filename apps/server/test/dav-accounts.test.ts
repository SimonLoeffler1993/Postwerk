import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MockNextcloud } from './nextcloud-mock.js';
import { decodeSourceId, encodeSourceId, NC_SOURCE } from '../src/services/nextcloud/dav.js';

describe('Quellen-IDs', () => {
  it('Nextcloud-IDs bleiben ohne Präfix, DAV-Konten bekommen eines', () => {
    const href = '/remote.php/dav/calendars/anna/personal/';
    const nc = encodeSourceId(NC_SOURCE, href);
    expect(nc).toBe(Buffer.from(href).toString('base64url'));
    expect(decodeSourceId(nc)).toEqual({ source: NC_SOURCE, href });
    const dav = encodeSourceId('abc_-9', href);
    expect(dav.startsWith('d.abc_-9.')).toBe(true);
    expect(decodeSourceId(dav)).toEqual({ source: 'abc_-9', href });
    expect(() => decodeSourceId(encodeSourceId('x', '/a/../b/'))).toThrow();
  });
});

describe('Fremde CalDAV-/CardDAV-Konten über die HTTP-API', () => {
  let nc: MockNextcloud;
  let ext: MockNextcloud;
  let app: FastifyInstance;
  let cookie = '';
  let csrf = '';
  let accountId = '';

  const req = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as never, headers: { cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}) } });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };
  const account = (extra: Record<string, unknown> = {}) => ({ name: 'Radicale', serverUrl: ext.url, username: ext.loginName, password: ext.appPassword, ...extra });
  const range = '?from=2026-06-01T00:00:00Z&to=2026-07-01T00:00:00Z';
  const event = { allDay: false, timezone: 'Europe/Berlin', title: 'Extern', start: '2026-06-10T10:00', end: '2026-06-10T11:00' };

  beforeAll(async () => {
    nc = await new MockNextcloud().start();
    ext = await new MockNextcloud().start();
    ext.calendars.delete('shared_by_bob');
    ext.calendars.get('personal')!.displayname = 'Privat (extern)';
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    app = (await buildApp(openDb(':memory:'), { logger: false })).app;
    const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'anna', password: 'geheim123' } });
    cookie = String(setup.headers['set-cookie']).split(';')[0];
    csrf = JSON.parse(setup.body).csrfToken;
  });

  afterAll(async () => {
    await app.close();
    await nc.stop();
    await ext.stop();
  });

  it('ohne Quellen: nicht verfügbar', async () => {
    expect((await req('GET', '/api/pim')).body).toMatchObject({ available: false, calendars: false, contacts: false, nextcloud: false, accounts: [] });
  });

  it('falsches Passwort bzw. Adresse ohne DAV werden abgelehnt', async () => {
    const bad = await req('POST', '/api/dav-accounts', account({ password: 'falsch' }));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Anmeldung fehlgeschlagen/);
    expect((await req('GET', '/api/dav-accounts')).body).toEqual([]);
  });

  it('legt ein Konto per Discovery an – ganz ohne Nextcloud', async () => {
    const r = await req('POST', '/api/dav-accounts', account());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: 'Radicale', hasCalendars: true, hasContacts: true });
    expect(r.body).not.toHaveProperty('password');
    expect(ext.discoveryRequests).toBeGreaterThan(0);
    accountId = r.body.id;
    expect((await req('GET', '/api/pim')).body).toMatchObject({ available: true, calendars: true, contacts: true, nextcloud: false });

    const cals = await req('GET', '/api/calendars');
    expect(cals.body.map((c: { name: string; source: string }) => [c.name, c.source])).toEqual([['Privat (extern)', 'Radicale']]);
    expect(cals.body[0].id.startsWith(`d.${accountId}.`)).toBe(true);
  });

  it('Termine im fremden Kalender anlegen, ändern, löschen', async () => {
    const cal = (await req('GET', '/api/calendars')).body[0].id;
    const created = await req('POST', `/api/calendars/${cal}/events`, { event });
    expect(created.status).toBe(200);
    expect([...ext.calendars.get('personal')!.objects.keys()]).toHaveLength(1);
    const list = await req('GET', `/api/calendars/events${range}`);
    expect(list.body.map((e: { title: string }) => e.title)).toEqual(['Extern']);

    const id = created.body.event.id;
    const upd = await req('PUT', `/api/calendars/${cal}/events/${id}`, { event: { ...event, title: 'Geändert' }, scope: 'all' });
    expect(upd.body.event.title).toBe('Geändert');
    expect((await req('DELETE', `/api/calendars/${cal}/events/${id}`)).status).toBe(200);
    expect(ext.calendars.get('personal')!.objects.size).toBe(0);
  });

  it('Nextcloud kommt automatisch als weitere Quelle dazu; Termin zwischen den Servern verschieben', async () => {
    const start = await req('POST', '/api/nextcloud/login', { serverUrl: nc.url });
    nc.loginCompleted = true;
    expect((await req('POST', `/api/nextcloud/login/${start.body.flowId}/poll`)).body).toEqual({ done: true });
    const cals = (await req('GET', '/api/calendars')).body as { id: string; name: string; source: string }[];
    expect(cals.map((c) => `${c.source}: ${c.name}`).sort()).toEqual(['Nextcloud: Persönlich', 'Nextcloud: Team (Bob)', 'Radicale: Privat (extern)']);

    const extCal = cals.find((c) => c.source === 'Radicale')!.id;
    const ncCal = cals.find((c) => c.name === 'Persönlich')!.id;
    const created = await req('POST', `/api/calendars/${extCal}/events`, { event });
    const moved = await req('PUT', `/api/calendars/${extCal}/events/${created.body.event.id}`, { event, scope: 'all', calendarId: ncCal });
    expect(moved.status).toBe(200);
    expect(moved.body.event.calendarId).toBe(ncCal);
    expect(ext.calendars.get('personal')!.objects.size).toBe(0);
    expect(nc.calendars.get('personal')!.objects.size).toBe(1);
    expect((await req('GET', `/api/calendars/${ncCal}/events/${moved.body.event.id}`)).body.title).toBe('Extern');
  });

  it('Kontakte des fremden Adressbuchs: Liste, Suche, by-email', async () => {
    const books = (await req('GET', '/api/addressbooks')).body as { id: string; source: string }[];
    expect(books.map((b) => b.source).sort()).toEqual(['Nextcloud', 'Radicale']);
    const book = books.find((b) => b.source === 'Radicale')!.id;
    const c = await req('POST', `/api/addressbooks/${book}/contacts`, { fn: 'Erika Extern', emails: [{ type: 'work', value: 'erika@extern.example' }] });
    expect(c.status).toBe(200);
    expect(ext.addressbooks.get('contacts')!.objects.size).toBe(1);
    expect((await req('GET', '/api/contacts/search?q=erika')).body).toMatchObject([{ address: 'erika@extern.example', addressbookId: book }]);
    expect((await req('GET', '/api/contacts/by-email?address=ERIKA@extern.example')).body.contact.fn).toBe('Erika Extern');
  });

  it('eine nicht erreichbare Quelle blockiert die anderen nicht', async () => {
    const pw = ext.appPassword;
    ext.appPassword = 'geändert';
    const cals = await req('GET', '/api/calendars');
    expect(cals.status).toBe(200);
    expect(cals.body.every((c: { source: string }) => c.source === 'Nextcloud')).toBe(true);
    expect((await req('GET', `/api/calendars/events${range}`)).status).toBe(200);
    ext.appPassword = pw;
  });

  it('Konto ändern (Passwort bleibt), neu suchen und entfernen', async () => {
    const upd = await req('PUT', `/api/dav-accounts/${accountId}`, { ...account({ name: 'Mein Radicale' }), password: '' });
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe('Mein Radicale');
    expect((await req('GET', '/api/calendars')).body.some((c: { source: string }) => c.source === 'Mein Radicale')).toBe(true);
    expect((await req('POST', `/api/dav-accounts/${accountId}/rediscover`)).status).toBe(200);

    expect((await req('DELETE', `/api/dav-accounts/${accountId}`)).status).toBe(200);
    expect((await req('GET', '/api/calendars')).body.every((c: { source: string }) => c.source === 'Nextcloud')).toBe(true);
    expect((await req('GET', '/api/pim')).body).toMatchObject({ available: true, nextcloud: true, accounts: [] });
  });

  it('direkte Kalender-URL statt Server-Adresse', async () => {
    const url = `${ext.url}${ext.davHref('cal', 'personal')}`;
    const r = await req('POST', '/api/dav-accounts', account({ name: 'Nur Kalender', serverUrl: url }));
    expect(r.status).toBe(200);
    expect(r.body.hasCalendars).toBe(true);
    await req('DELETE', `/api/dav-accounts/${r.body.id}`);
  });
});
