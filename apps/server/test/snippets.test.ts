import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

describe('Textbausteine über die HTTP-API', () => {
  let app: FastifyInstance;
  type Session = { cookie: string; csrf: string };
  let anna: Session;
  let bernd: Session;

  const req = async (
    s: Session,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: unknown,
  ) => {
    const res = await app.inject({
      method,
      url,
      payload: payload as never,
      headers: { cookie: s.cookie, ...(method !== 'GET' ? { 'x-csrf-token': s.csrf } : {}) },
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };
  const session = (res: { headers: Record<string, unknown>; body: string }): Session => ({
    cookie: String(res.headers['set-cookie']).split(';')[0],
    csrf: JSON.parse(res.body).csrfToken,
  });

  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    app = (await buildApp(openDb(':memory:'), { logger: false })).app;
    anna = session(
      await app.inject({
        method: 'POST',
        url: '/api/setup',
        payload: { username: 'anna', password: 'geheim123' },
      }),
    );
    expect((await req(anna, 'POST', '/api/users', { username: 'bernd', password: 'geheim123' })).status).toBe(
      200,
    );
    bernd = session(
      await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'bernd', password: 'geheim123' },
      }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  let id = '';

  it('anlegen und nach Name sortiert auflisten', async () => {
    const a = await req(anna, 'POST', '/api/snippets', { name: 'Zusage', html: '<p>Gerne, bis dann.</p>' });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ name: 'Zusage', html: '<p>Gerne, bis dann.</p>' });
    id = a.body.id;
    await req(anna, 'POST', '/api/snippets', { name: 'adresse', html: '<p>Musterweg 1</p>' });
    const list = await req(anna, 'GET', '/api/snippets');
    expect(list.body.map((s: { name: string }) => s.name)).toEqual(['adresse', 'Zusage']);
  });

  it('ändern', async () => {
    const r = await req(anna, 'PUT', `/api/snippets/${id}`, {
      name: 'Zusage',
      html: '<p><strong>Gerne</strong></p>',
    });
    expect(r.status).toBe(200);
    const list = await req(anna, 'GET', '/api/snippets');
    expect(list.body.find((s: { id: string }) => s.id === id).html).toBe('<p><strong>Gerne</strong></p>');
  });

  it('lehnt leeren Namen ab', async () => {
    expect((await req(anna, 'POST', '/api/snippets', { name: '  ', html: '<p>x</p>' })).status).toBe(400);
  });

  it('fremde Textbausteine sind weder sichtbar noch änderbar', async () => {
    expect((await req(bernd, 'GET', '/api/snippets')).body).toEqual([]);
    expect((await req(bernd, 'PUT', `/api/snippets/${id}`, { name: 'x', html: '' })).status).toBe(404);
    expect((await req(bernd, 'DELETE', `/api/snippets/${id}`)).status).toBe(404);
  });

  it('zählt Verwendungen und behält sie beim Ändern', async () => {
    const before = (await req(anna, 'GET', '/api/snippets')).body.find((s: { id: string }) => s.id === id);
    expect(before).toMatchObject({ useCount: 0, lastUsedAt: null });
    expect((await req(anna, 'POST', `/api/snippets/${id}/use`)).status).toBe(200);
    expect((await req(anna, 'POST', `/api/snippets/${id}/use`)).status).toBe(200);
    const after = (await req(anna, 'GET', '/api/snippets')).body.find((s: { id: string }) => s.id === id);
    expect(after.useCount).toBe(2);
    expect(Date.parse(after.lastUsedAt)).toBeGreaterThan(0);
    const put = await req(anna, 'PUT', `/api/snippets/${id}`, { name: 'Zusage', html: '<p>Gerne</p>' });
    expect(put.body).toMatchObject({ useCount: 2, html: '<p>Gerne</p>' });
    expect((await req(bernd, 'POST', `/api/snippets/${id}/use`)).status).toBe(404);
  });

  it('löschen', async () => {
    expect((await req(anna, 'DELETE', `/api/snippets/${id}`)).status).toBe(200);
    expect((await req(anna, 'DELETE', `/api/snippets/${id}`)).status).toBe(404);
    expect((await req(anna, 'GET', '/api/snippets')).body).toHaveLength(1);
  });
});
