import { describe, expect, it } from 'vitest';
import type { MessageListDTO, MessageSummaryDTO } from '@postwerk/shared';
import { mergeLists } from '../src/mail/unified.js';
import { MockEasServer } from './eas-mock.js';

const msg = (id: string, date: string): MessageSummaryDTO => ({
  id,
  mailboxId: 'INBOX',
  from: [],
  to: [],
  subject: id,
  preview: '',
  date,
  seen: false,
  flagged: false,
  answered: false,
  draft: false,
  hasAttachments: false,
  size: 1,
});
const ok = (items: MessageSummaryDTO[], total = items.length): PromiseSettledResult<MessageListDTO> => ({
  status: 'fulfilled',
  value: { items, total, offset: 0, hasMore: total > items.length },
});

describe('gemeinsame Liste zusammenführen', () => {
  const a = [msg('a1', '2026-12-09T10:00:00Z'), msg('a2', '2026-12-07T10:00:00Z')];
  const b = [msg('b1', '2026-12-08T10:00:00Z'), msg('b2', '2026-12-06T10:00:00Z')];

  it('sortiert über Postfächer nach Datum und setzt accountId', () => {
    const r = mergeLists([{ accountId: 'A', result: ok(a, 5) }, { accountId: 'B', result: ok(b, 3) }], 0, 3);
    expect(r.items.map((m) => [m.accountId, m.id])).toEqual([['A', 'a1'], ['B', 'b1'], ['A', 'a2']]);
    expect(r).toMatchObject({ total: 8, offset: 0, hasMore: true, failed: [] });
  });

  it('blättert mit offset und meldet fehlgeschlagene Postfächer', () => {
    const r = mergeLists(
      [
        { accountId: 'A', result: ok(a) },
        { accountId: 'B', result: ok(b) },
        { accountId: 'C', result: { status: 'rejected', reason: new Error('weg') } },
      ],
      2,
      10,
    );
    expect(r.items.map((m) => m.id)).toEqual(['a2', 'b2']);
    expect(r).toMatchObject({ total: 4, hasMore: false, failed: ['C'] });
  });

  it('sortiert nach Absender, Größe oder Datum aufsteigend', () => {
    const x = [
      { ...msg('x1', '2026-12-09T10:00:00Z'), from: [{ name: 'Zora', address: 'z@example.org' }], size: 50 },
      { ...msg('x2', '2026-12-05T10:00:00Z'), from: [{ address: 'anna@example.org' }], size: 900 },
    ];
    const y = [{ ...msg('y1', '2026-12-07T10:00:00Z'), from: [{ name: 'Ärger, Max', address: 'm@example.org' }], size: 300 }];
    const ids = (sort: Parameters<typeof mergeLists>[3]) =>
      mergeLists([{ accountId: 'X', result: ok(x) }, { accountId: 'Y', result: ok(y) }], 0, 10, sort).items.map((m) => m.id);
    expect(ids({ field: 'from', dir: 'asc' })).toEqual(['x2', 'y1', 'x1']);
    expect(ids({ field: 'size', dir: 'desc' })).toEqual(['x2', 'y1', 'x1']);
    expect(ids({ field: 'date', dir: 'asc' })).toEqual(['x2', 'y1', 'x1']);
    expect(ids({ field: 'subject', dir: 'desc' })).toEqual(['y1', 'x2', 'x1']);
  });
});

describe('„Alle Posteingänge“ über die HTTP-API', () => {
  it('liefert Mails mehrerer Postfächer, fremde Postfächer nur als failed', async () => {
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    const m1 = await new MockEasServer().start();
    const m2 = await new MockEasServer().start();
    const { app } = await buildApp(openDb(':memory:'), { logger: false });
    try {
      m1.deliver('1', { subject: 'Älter', date: '2026-12-01T10:00:00Z' });
      m1.deliver('1', { subject: 'Neuester', date: '2026-12-09T10:00:00Z' });
      m2.deliver('1', { subject: 'Mitte', date: '2026-12-05T10:00:00Z' });

      type Session = { cookie: string; csrf: string };
      const login = async (url: string, payload: unknown): Promise<Session> => {
        const res = await app.inject({ method: 'POST', url, payload: payload as never });
        expect(res.statusCode).toBe(200);
        return { cookie: String(res.headers['set-cookie']).split(';')[0], csrf: JSON.parse(res.body).csrfToken };
      };
      const call = async (s: Session, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
        const res = await app.inject({ method, url, payload: payload as never, headers: { cookie: s.cookie, ...(method !== 'GET' ? { 'x-csrf-token': s.csrf } : {}) } });
        return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
      };
      const account = (url: string, email: string) => ({
        protocol: 'eas',
        name: email,
        email,
        config: { serverUrl: url, username: 'anna', authType: 'basic' },
        password: 'geheim',
      });

      const admin = await login('/api/setup', { username: 'admin', password: 'geheim123' });
      expect((await call(admin, 'POST', '/api/users', { username: 'bernd', password: 'geheim123' })).status).toBe(200);
      const bernd = await login('/api/auth/login', { username: 'bernd', password: 'geheim123' });

      const a1 = (await call(admin, 'POST', '/api/accounts', account(m1.url, 'anna@example.org'))).body.id;
      const a2 = (await call(admin, 'POST', '/api/accounts', account(m2.url, 'info@example.org'))).body.id;
      const src = (ids: string[]) => ids.map((id) => `src=${encodeURIComponent(`${id}:1`)}`).join('&');

      const list = await call(admin, 'GET', `/api/messages/unified?${src([a1, a2])}`);
      expect(list.status).toBe(200);
      expect(list.body.items.map((m: { subject: string; accountId: string }) => [m.subject, m.accountId])).toEqual([
        ['Neuester', a1],
        ['Mitte', a2],
        ['Älter', a1],
      ]);
      expect(list.body).toMatchObject({ total: 3, hasMore: false, failed: [] });

      // Paging
      const page2 = await call(admin, 'GET', `/api/messages/unified?${src([a1, a2])}&offset=1&limit=1`);
      expect(page2.body.items.map((m: { subject: string }) => m.subject)).toEqual(['Mitte']);
      expect(page2.body.hasMore).toBe(true);

      // Sortierung über alle Postfächer
      const bySubject = await call(admin, 'GET', `/api/messages/unified?${src([a1, a2])}&sort=subject&dir=asc`);
      expect(bySubject.body.items.map((m: { subject: string }) => m.subject)).toEqual(['Älter', 'Mitte', 'Neuester']);
      const single = await call(admin, 'GET', `/api/accounts/${a1}/messages?mailbox=1&sort=date&dir=asc`);
      expect(single.body.items.map((m: { subject: string }) => m.subject)).toEqual(['Älter', 'Neuester']);
      expect((await call(admin, 'GET', `/api/accounts/${a1}/messages?mailbox=1&sort=groesse`)).status).toBe(400);
      expect((await call(admin, 'GET', `/api/accounts/${a1}/messages?mailbox=1&dir=hoch`)).status).toBe(400);

      // Reihenfolge der Postfächer: pro Benutzer, fremde/unbekannte IDs werden ignoriert
      const ordered = await call(admin, 'PUT', '/api/accounts/order', { ids: ['unbekannt', a2, a1] });
      expect(ordered.body.map((a: { id: string }) => a.id)).toEqual([a2, a1]);
      expect((await call(admin, 'GET', '/api/accounts')).body.map((a: { id: string }) => a.id)).toEqual([a2, a1]);
      expect((await call(admin, 'GET', '/api/auth/me')).body.prefs.accountOrder).toEqual([a2, a1]);
      expect((await call(bernd, 'PUT', '/api/accounts/order', { ids: [a1] })).body).toEqual([]);

      // Bernd hat keinen Zugriff auf Annas Postfächer
      const foreign = await call(bernd, 'GET', `/api/messages/unified?${src([a1, a2])}`);
      expect(foreign.status).toBe(200);
      expect(foreign.body).toMatchObject({ items: [], total: 0, failed: [a1, a2] });

      expect((await call(admin, 'GET', '/api/messages/unified')).status).toBe(400);
      expect((await call(admin, 'GET', `/api/messages/unified?src=ohne-doppelpunkt`)).status).toBe(400);
      expect((await call(admin, 'GET', `/api/messages/unified?${src([a1])}&offset=990&limit=50`)).status).toBe(400);
    } finally {
      await app.close();
      await m1.stop();
      await m2.stop();
    }
  });
});
