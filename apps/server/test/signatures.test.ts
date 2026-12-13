import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AccountDTO, SignatureDTO } from '@postwerk/shared';

describe('Signaturen über die HTTP-API', () => {
  let app: FastifyInstance;
  type Session = { cookie: string; csrf: string; id: string };
  let anna: Session;
  let bernd: Session;
  let carla: Session;

  const req = async (s: Session, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      payload: payload as never,
      headers: { cookie: s.cookie, ...(method !== 'GET' ? { 'x-csrf-token': s.csrf } : {}) },
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };
  const login = async (url: string, username: string): Promise<Session> => {
    const res = await app.inject({ method: 'POST', url, payload: { username, password: 'geheim123' } });
    const body = JSON.parse(res.body);
    return { cookie: String(res.headers['set-cookie']).split(';')[0], csrf: body.csrfToken, id: body.user.id };
  };
  const account = async (s: Session, id: string): Promise<AccountDTO> =>
    (await req(s, 'GET', '/api/accounts')).body.find((a: AccountDTO) => a.id === id);

  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    const db = openDb(':memory:');
    app = (await buildApp(db, { logger: false })).app;
    anna = await login('/api/setup', 'anna');
    for (const username of ['bernd', 'carla']) await req(anna, 'POST', '/api/users', { username, password: 'geheim123' });
    bernd = await login('/api/auth/login', 'bernd');
    carla = await login('/api/auth/login', 'carla');

    // Postfächer direkt anlegen (die Route prüft die Verbindung); Bernd hat per Gruppe Vollzugriff
    for (const id of ['a1', 'a2']) {
      await db.account.create({
        data: {
          id,
          userId: anna.id,
          name: id,
          email: `${id}@example.org`,
          protocol: 'imap',
          config: '{}',
          secret: 'x',
          identities: { create: { id: `${id}-i`, email: `${id}@example.org`, isDefault: true } },
        },
      });
    }
    await db.group.create({
      data: { id: 'g1', name: 'Team', members: { create: { userId: bernd.id } }, shares: { create: { accountId: 'a1', permission: 'full' } } },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const url = '/api/accounts/a1/signatures';
  const identity = { name: 'Anna', email: 'a1@example.org' };
  let first: SignatureDTO;
  let second: SignatureDTO;

  it('die erste Signatur wird Standard, weitere nicht', async () => {
    const a = await req(anna, 'POST', url, { name: 'Kurz', html: '<p>Anna</p>' });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ accountId: 'a1', name: 'Kurz', html: '<p>Anna</p>', isDefault: true });
    first = a.body;
    second = (await req(anna, 'POST', url, { name: 'ausführlich', html: '<p>Viele Grüße</p>' })).body;
    expect(second.isDefault).toBe(false);
    expect((await account(anna, 'a1')).signatures.map((s) => s.name)).toEqual(['ausführlich', 'Kurz']);
    expect((await account(anna, 'a2')).signatures).toEqual([]);
  });

  it('Standard wechseln lässt genau einen übrig, Ändern ohne isDefault behält ihn', async () => {
    expect((await req(anna, 'PUT', `${url}/${second.id}`, { name: 'Lang', html: second.html, isDefault: true })).status).toBe(200);
    const r = await req(anna, 'PUT', `${url}/${second.id}`, { name: 'Lang', html: '<p>Neu</p>' });
    expect(r.body).toMatchObject({ name: 'Lang', html: '<p>Neu</p>', isDefault: true });
    expect((await account(anna, 'a1')).signatures.filter((s) => s.isDefault).map((s) => s.id)).toEqual([second.id]);
  });

  it('Identität: Signatur zuordnen; fehlt das Feld, bleibt sie; fremde Signatur → 400', async () => {
    const iurl = '/api/accounts/a1/identities/a1-i';
    expect((await req(anna, 'PUT', iurl, { ...identity, signatureId: first.id })).body.signatureId).toBe(first.id);
    expect((await req(anna, 'PUT', iurl, identity)).body.signatureId).toBe(first.id);
    const other = (await req(anna, 'POST', '/api/accounts/a2/signatures', { name: 'A2', html: '<p>2</p>' })).body;
    expect((await req(anna, 'PUT', iurl, { ...identity, signatureId: other.id })).status).toBe(400);
    expect((await req(anna, 'PUT', `${url}/${other.id}`, { name: 'x', html: '<p>x</p>', isDefault: true })).status).toBe(404);
    // die abgelehnte Änderung hat den Standard nicht zurückgesetzt
    expect((await account(anna, 'a1')).signatures.find((s) => s.isDefault)?.id).toBe(second.id);
  });

  it('Rechte: Vollzugriff liest nur, ohne Zugriff 404', async () => {
    expect((await account(bernd, 'a1')).signatures).toHaveLength(2);
    expect((await req(bernd, 'POST', url, { name: 'x', html: '<p>x</p>' })).status).toBe(403);
    expect((await req(bernd, 'DELETE', `${url}/${first.id}`)).status).toBe(403);
    expect((await req(carla, 'PUT', `${url}/${first.id}`, { name: 'x', html: '<p>x</p>' })).status).toBe(404);
  });

  it('löschen: Identität fällt auf den Standard des Postfachs zurück', async () => {
    expect((await req(anna, 'DELETE', `${url}/${first.id}`)).status).toBe(200);
    expect((await req(anna, 'DELETE', `${url}/${first.id}`)).status).toBe(404);
    const a = await account(anna, 'a1');
    expect(a.signatures.map((s) => s.id)).toEqual([second.id]);
    expect(a.identities[0].signatureId).toBeNull();
  });

  it('ungültige Eingaben werden abgelehnt', async () => {
    expect((await req(anna, 'POST', url, { name: ' ', html: '<p>x</p>' })).status).toBe(400);
    expect((await req(anna, 'POST', url, { name: 'Leer', html: '' })).status).toBe(400);
  });
});
