import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

describe('Login-Limit hinter einem Reverse Proxy', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    app = (await buildApp(openDb(':memory:'), { logger: false })).app;
  });
  afterAll(async () => {
    await app.close();
  });

  const login = async (forwardedFor: string) =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'niemand', password: 'falsch123' },
        headers: { 'x-forwarded-for': forwardedFor },
      })
    ).statusCode;

  it('zählt nach der vom Proxy angehängten Adresse, nicht nach erfundenen davor', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push(await login(`1.2.3.${i}, 203.0.113.7`));
    expect(codes.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(codes[10]).toBe(429);
    // andere Clients hinter demselben Proxy bleiben unberührt
    expect(await login('203.0.113.8')).toBe(401);
  });
});
