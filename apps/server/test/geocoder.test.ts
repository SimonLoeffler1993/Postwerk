import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { formatPlace, Geocoder } from '../src/services/geocoder.js';
import { MockNextcloud } from './nextcloud-mock.js';

const TOR = { type: 'house', name: 'Brandenburger Tor', street: 'Pariser Platz', housenumber: '1', postcode: '10117', city: 'Berlin', country: 'Deutschland', countrycode: 'DE' };

/** Photon-Server für Tests (nie den echten Dienst abfragen) */
class MockPhoton {
  url = '';
  requests: URLSearchParams[] = [];
  respond: (res: http.ServerResponse) => void = () => undefined;
  private server = http.createServer((req, res) => {
    this.requests.push(new URL(req.url!, 'http://x').searchParams);
    this.respond(res);
  });
  json(features: unknown) {
    this.respond = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ features }));
    };
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop() {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

describe('Adresssuche', () => {
  let photon: MockPhoton;
  beforeEach(async () => {
    photon = await new MockPhoton().start();
    photon.json([{ properties: TOR }, { properties: TOR }]);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await photon.stop();
  });

  it('formatiert Treffer als lesbare Anschrift', () => {
    expect(formatPlace(TOR)).toBe('Brandenburger Tor, Pariser Platz 1, 10117 Berlin');
    expect(formatPlace({ ...TOR, name: undefined })).toBe('Pariser Platz 1, 10117 Berlin');
    expect(formatPlace({ type: 'street', name: 'Pariser Platz', postcode: '10117', city: 'Berlin', countrycode: 'DE' })).toBe('Pariser Platz, 10117 Berlin');
    expect(formatPlace({ type: 'house', housenumber: '7', locality: 'Oberdorf', postcode: '12345', city: 'Musterort', countrycode: 'DE' })).toBe('Oberdorf 7, 12345 Musterort');
    expect(formatPlace({ type: 'city', name: 'Neustadt', state: 'Sachsen', country: 'Deutschland', countrycode: 'DE' })).toBe('Neustadt, Sachsen');
    expect(formatPlace({ type: 'city', name: 'Berlin', state: 'Berlin', countrycode: 'DE' })).toBe('Berlin');
    expect(formatPlace({ type: 'house', street: 'Ring', housenumber: '2', postcode: '1010', city: 'Wien', country: 'Österreich', countrycode: 'AT' })).toBe('Ring 2, 1010 Wien, Österreich');
  });

  it('fragt sparsam: Mindestlänge, Zwischenspeicher, keine Dubletten', async () => {
    const g = new Geocoder(`${photon.url}/`);
    expect(await g.search(' Par ')).toEqual([]);
    expect(photon.requests).toHaveLength(0);
    expect(await g.search('Pariser  Platz', 'en')).toEqual([{ label: 'Brandenburger Tor, Pariser Platz 1, 10117 Berlin' }]);
    await g.search('pariser platz ', 'en');
    expect(photon.requests).toHaveLength(1);
    expect(Object.fromEntries(photon.requests[0])).toEqual({ q: 'Pariser Platz', limit: '5', lang: 'en' });
    // nicht unterstützte Sprache würde Photon mit 400 ablehnen
    await g.search('Pariser Platz', 'es');
    expect(photon.requests[1].get('lang')).toBe('de');
  });

  it.each([
    ['Drosselung', (res: http.ServerResponse) => void res.writeHead(429).end()],
    ['kaputte Antwort', (res: http.ServerResponse) => void res.writeHead(200).end('<html>')],
    ['Zeitüberschreitung', () => undefined],
  ])('%s: keine Vorschläge, eine Minute Pause, danach wieder', async (_name, respond) => {
    photon.respond = respond;
    const g = new Geocoder(photon.url, undefined, 200);
    expect(await g.search('Pariser Platz')).toEqual([]);
    photon.json([{ properties: TOR }]);
    expect(await g.search('Pariser Platz')).toEqual([]);
    expect(photon.requests).toHaveLength(1);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    expect(await g.search('Pariser Platz')).toHaveLength(1);
  });

  it('abgeschaltet: keine Abfrage', async () => {
    expect(await new Geocoder('').search('Pariser Platz')).toEqual([]);
  });
});

describe('Orts-Vorschläge über die HTTP-API', () => {
  let photon: MockPhoton;
  let nc: MockNextcloud;
  let app: FastifyInstance;
  let cookie = '';
  let csrf = '';
  const req = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as never, headers: { cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}) } });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };

  beforeAll(async () => {
    photon = await new MockPhoton().start();
    photon.json([{ properties: TOR }]);
    nc = await new MockNextcloud().start();
    const { config } = await import('../src/config.js');
    expect(config.geocoderUrl).toBe('');
    config.geocoderUrl = photon.url;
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
    await photon.stop();
  });

  it('nur angemeldet', async () => {
    for (const url of ['/api/places?q=Pariser', '/api/contacts/places?q=max']) expect((await app.inject({ url })).statusCode).toBe(401);
    expect(photon.requests).toHaveLength(0);
  });

  it('Kartendienst', async () => {
    expect((await req('GET', '/api/places?q=Pariser&lang=de')).body).toEqual([{ label: 'Brandenburger Tor, Pariser Platz 1, 10117 Berlin' }]);
  });

  it('Anschriften aus Kontakten: über Name, Firma und Straße', async () => {
    expect((await req('GET', '/api/contacts/places?q=max')).body).toEqual([]);
    const flow = await req('POST', '/api/nextcloud/login', { serverUrl: nc.url });
    nc.loginCompleted = true;
    await req('POST', `/api/nextcloud/login/${flow.body.flowId}/poll`, {});
    const book = (await req('GET', '/api/addressbooks')).body[0].id;
    const add = (given: string, org: string, addresses: object[]) => req('POST', `/api/addressbooks/${book}/contacts`, { name: { given, family: 'Muster' }, org, addresses });
    await add('Max', 'Beispiel GmbH', [{ type: 'work', street: 'Musterweg 3', postcode: '12345', city: 'Berlin', country: 'Deutschland' }]);
    await add('Maxi', '', [{ type: 'home', street: 'Ring 2', postcode: '1010', city: 'Wien', country: 'Österreich' }]);
    await add('Maxim', '', []);

    const max = { label: 'Musterweg 3, 12345 Berlin', detail: 'Max Muster' };
    expect((await req('GET', '/api/contacts/places?q=max')).body).toEqual([max, { label: 'Ring 2, 1010 Wien, Österreich', detail: 'Maxi Muster' }]);
    for (const q of ['beispiel', 'musterweg', 'Muster, Berlin']) expect((await req('GET', `/api/contacts/places?q=${encodeURIComponent(q)}`)).body).toEqual([max]);
    expect((await req('GET', '/api/contacts/places?q=gibtsnicht')).body).toEqual([]);
  });
});
