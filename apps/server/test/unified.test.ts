import { describe, expect, it } from 'vitest';
import type { MessageListDTO, MessageSummaryDTO } from '@postwerk/shared';
import { mergeLists, mergePage } from '../src/mail/unified.js';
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

describe('Seite von „Alle Posteingänge“', () => {
  const day = (d: number) => new Date(Date.UTC(2026, 0, 1) + d * 86_400_000).toISOString();
  const down: PromiseSettledResult<MessageListDTO> = { status: 'rejected', reason: new Error('weg') };

  it('blättert ohne Lücken und Doppelte bis zum Ende', () => {
    const a = Array.from({ length: 23 }, (_, i) => msg(`a${i}`, day(100 - i * 2)));
    const b = Array.from({ length: 9 }, (_, i) => msg(`b${i}`, day(99 - i * 5)));
    const seen: string[] = [];
    let pos: number[] | null = [0, 0];
    while (pos) {
      const r = mergePage([a, b].map((l, i) => ({ accountId: 'AB'[i], result: ok(l.slice(pos![i], pos![i] + 5), l.length - pos![i]) })), pos, 5);
      seen.push(...r.items.map((m) => m.id));
      pos = r.next;
    }
    expect(seen).toEqual([...a, ...b].sort((x, y) => y.date.localeCompare(x.date)).map((m) => m.id));
  });

  it('eine alte Mail am Anfang hält die neueren dahinter nicht auf', () => {
    const a = [msg('alt', day(1)), msg('a1', day(50)), msg('a2', day(48))];
    const b = [msg('b1', day(49)), msg('b2', day(47))];
    const r = mergePage([{ accountId: 'A', result: ok(a) }, { accountId: 'B', result: ok(b) }], [0, 0], 3);
    expect(r.items.map((m) => m.id)).toEqual(['alt', 'a1', 'b1']);
    expect(r.next).toEqual([2, 1]);
  });

  it('ausgefallene Postfächer behalten ihre Position', () => {
    const r = mergePage([{ accountId: 'A', result: down }, { accountId: 'B', result: ok([msg('b1', day(1))], 9) }], [50, 3], 1);
    expect(r).toMatchObject({ failed: ['A'], next: [50, 4], hasMore: true });
    expect(mergePage([{ accountId: 'A', result: down }], [50], 1)).toMatchObject({ items: [], failed: ['A'], next: null, hasMore: false });
  });

  it('beachtet hasMore und Abgleichfehler der Quellen', () => {
    const value = { items: [msg('a', day(1))], total: 1, offset: 0, hasMore: true, syncError: 'Status 5' };
    expect(mergePage([{ accountId: 'A', result: { status: 'fulfilled', value } }], [0], 50)).toMatchObject({ next: [1], hasMore: true, failed: ['A'], total: 1 });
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
      const page2 = await call(admin, 'GET', `/api/messages/unified?${src([a1, a2])}&pos=1&pos=0&limit=1`);
      expect(page2.body.items.map((m: { subject: string }) => m.subject)).toEqual(['Mitte']);
      expect(page2.body).toMatchObject({ hasMore: true, next: [1, 1] });

      // Weiter als 1000 Nachrichten zurück, lückenlos bis zur ältesten
      for (let i = 0; i < 700; i++) {
        m1.deliver('1', { subject: `A${i}`, date: new Date(Date.UTC(2025, 0, 1, 0, 2 * i)).toISOString() });
        m2.deliver('1', { subject: `B${i}`, date: new Date(Date.UTC(2025, 0, 1, 0, 2 * i + 1)).toISOString() });
      }
      const all: { id: string; date: string }[] = [];
      for (let next: number[] | null = [0, 0]; next; ) {
        const page = await call(admin, 'GET', `/api/messages/unified?${src([a1, a2])}&${next.map((p) => `pos=${p}`).join('&')}&limit=100`);
        expect(page.status).toBe(200);
        all.push(...page.body.items);
        next = page.body.next;
      }
      expect(all).toHaveLength(1403);
      expect(all.at(-1)).toMatchObject({ subject: 'A0' });
      expect(all.map((m) => m.date)).toEqual(all.map((m) => m.date).sort().reverse());
      m1.messages.forEach((m, id) => m.date < '2026' && m1.messages.delete(id));
      m2.messages.forEach((m, id) => m.date < '2026' && m2.messages.delete(id));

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
      expect((await call(admin, 'GET', `/api/messages/unified?${src([a1])}&offset=50&limit=50`)).status).toBe(400);
      expect((await call(admin, 'GET', `/api/messages/unified?${src([a1, a2])}&pos=1`)).status).toBe(400);
    } finally {
      await app.close();
      await m1.stop();
      await m2.stop();
    }
  });
});
