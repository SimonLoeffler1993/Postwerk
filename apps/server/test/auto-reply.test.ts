import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AccountDTO, AutoReplyDTO } from '@postwerk/shared';
import type { AppContext } from '../src/context.js';
import type { Db } from '../src/db/index.js';
import { buildRaw, parseRaw } from '../src/mail/mime.js';
import { autoReplyTarget } from '../src/services/auto-reply.js';
import { MockEasServer } from './eas-mock.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 10_000) {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error('Zeitüberschreitung');
    await sleep(30);
  }
}

describe('Abwesenheitsnotiz: wer bekommt eine Antwort?', () => {
  const own = new Set(['anna@example.org', 'info@example.org']);
  const from = new Date('2026-12-10T12:00:00Z');
  const target = async (headers: Record<string, string | null> = {}) => {
    const all: Record<string, string | null> = {
      Received: 'from mx by mail.example.org; Thu, 10 Dec 2026 13:00:00 +0000',
      From: 'Bernd <bernd@example.com>',
      To: 'anna@example.org',
      Subject: 'Hallo',
      Date: 'Thu, 10 Dec 2026 13:00:00 +0000',
      ...headers,
    };
    const head = Object.entries(all).flatMap(([k, v]) => (v === null ? [] : [`${k}: ${v}`]));
    return autoReplyTarget(await parseRaw(Buffer.from(`${head.join('\r\n')}\r\n\r\nText`)), own, from);
  };

  it('normale Mail: Absender, bevorzugt Reply-To', async () => {
    expect(await target()).toEqual({ name: 'Bernd', address: 'bernd@example.com' });
    expect((await target({ 'Reply-To': 'buero@example.com' }))?.address).toBe('buero@example.com');
    expect(await target({ To: 'x@example.com', Cc: 'Info <INFO@example.org>' })).not.toBeNull();
    expect(await target({ 'Auto-Submitted': 'no', 'X-Auto-Response-Suppress': 'None' })).not.toBeNull();
  });

  it.each<[string, Record<string, string | null>]>([
    ['automatische Antwort', { 'Auto-Submitted': 'auto-replied' }],
    ['Exchange-Unterdrückung', { 'X-Auto-Response-Suppress': 'All' }],
    ['Precedence bulk', { Precedence: 'bulk' }],
    ['Verteiler', { 'List-Id': '<liste.example.com>' }],
    ['Newsletter', { 'List-Unsubscribe': '<mailto:ab@example.com>' }],
    ['Unzustellbarkeit', { 'Return-Path': '<>' }],
    ['noreply', { From: 'no-reply@example.com' }],
    ['noreply mit Präfix', { From: 'shop.noreply@example.com' }],
    ['mailer-daemon', { From: 'MAILER-DAEMON@example.com' }],
    ['bounce', { From: 'bounce+123@example.com' }],
    ['noreply im Reply-To', { 'Reply-To': 'donotreply@example.com' }],
    ['eigene Adresse', { From: 'info@example.org' }],
    ['eigene Adresse im Reply-To', { 'Reply-To': 'Anna@example.org' }],
    ['Spam', { 'X-Spam-Flag': 'YES' }],
    ['DMARC-Fehler', { 'Authentication-Results': 'mail.example.org; dmarc=fail header.from=example.com' }],
    ['nicht direkt adressiert', { To: 'alle@example.org' }],
    ['ohne Absender', { From: null }],
    ['vor der Aktivierung eingegangen, Datum gefälscht', { Received: 'from mx by mail.example.org; Thu, 10 Dec 2026 11:00:00 +0000' }],
    ['vor der Aktivierung, ohne Received', { Received: null, Date: 'Thu, 10 Dec 2026 11:00:00 +0000' }],
  ])('keine Antwort: %s', async (_name, headers) => {
    expect(await target(headers)).toBeNull();
  });

  it('Datum des Absenders liegt zurück, Eingang nach der Aktivierung → Antwort', async () => {
    expect(await target({ Date: 'Thu, 10 Dec 2026 09:00:00 +0000' })).not.toBeNull();
  });

  it('die eigene Antwort löst keine weitere aus', async () => {
    const raw = await buildRaw({ from: { address: 'bernd@example.com' }, to: [{ address: 'anna@example.org' }], cc: [], bcc: [], subject: 'x', html: 'x', attachments: [], autoReply: true });
    expect(raw.toString()).toMatch(/^Auto-Submitted: auto-replied\r$/m);
    expect(autoReplyTarget(await parseRaw(raw), own, from)).toBeNull();
  });
});

describe('Abwesenheitsassistent', () => {
  type Session = { cookie: string; csrf: string; id: string };
  let mock: MockEasServer;
  let db: Db;
  let app: FastifyInstance;
  let ctx: AppContext;
  let anna: Session;
  let bernd: Session;
  let carla: Session;

  const req = async (s: Session, method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) => {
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
  const boot = async () => {
    const { buildApp } = await import('../src/app.js');
    ({ app, ctx } = await buildApp(db, { logger: false }));
    ctx.autoReply.timing = { debounce: 20, scanRetry: 100, messageRetry: [50, 50] };
  };

  const url = '/api/accounts/a1/auto-reply';
  const note = { enabled: true, html: '<p>Bin im Urlaub</p>' };
  const put = (body: unknown, s = anna) => req(s, 'PUT', url, body);
  const status = async (): Promise<AutoReplyDTO> => (await req(anna, 'GET', url)).body;
  const watching = () => !!ctx.manager.watcherStatus('a1');
  const recipients = () => mock.sent.map((s) => /^To: (.*)$/m.exec(s.mime)![1].trim());
  /** Versand im Mock ersetzen (Fehler, Verzögerung) */
  const compose = (fn: (next: () => unknown) => unknown) => {
    const m = mock as unknown as { compose: (...a: unknown[]) => unknown };
    const orig = m.compose.bind(mock);
    m.compose = (...a) => fn(() => orig(...a));
  };

  beforeEach(async () => {
    mock = await new MockEasServer({ pingWaitMs: 200 }).start();
    const { openDb } = await import('../src/db/index.js');
    db = openDb(':memory:');
    await boot();
    anna = await login('/api/setup', 'anna');
    for (const username of ['bernd', 'carla']) await req(anna, 'POST', '/api/users', { username, password: 'geheim123' });
    bernd = await login('/api/auth/login', 'bernd');
    carla = await login('/api/auth/login', 'carla');
    await db.account.create({
      data: {
        id: 'a1',
        userId: anna.id,
        name: 'Anna',
        email: 'anna@example.org',
        protocol: 'eas',
        config: JSON.stringify({ serverUrl: mock.url, username: 'anna', authType: 'basic', deviceId: 'PWABWESEND' }),
        secret: ctx.box.encryptJson({ password: 'geheim' }),
        identities: { create: { id: 'i1', name: 'Anna A.', email: 'anna@example.org', isDefault: true } },
      },
    });
    await db.group.create({
      data: { id: 'g1', name: 'Team', members: { create: { userId: bernd.id } }, shares: { create: { accountId: 'a1', permission: 'full' } } },
    });
  });
  afterEach(async () => {
    await app.close();
    await db.$disconnect();
    await mock.stop();
  });

  it('antwortet ohne angemeldeten Client genau einmal pro Absender', async () => {
    mock.deliver('1', { subject: 'Alt', from: 'alt@example.com', date: new Date(Date.now() - 60_000).toISOString() });
    expect((await put(note)).body).toMatchObject({ enabled: true, active: true, repliedCount: 0 });
    await waitFor(watching);
    const m = mock.deliver('1', { subject: 'Frage' });
    await waitFor(() => mock.sent.length === 1);
    mock.deliver('1', { subject: 'Noch eine', from: 'BERND@example.org' });
    mock.deliver('1', { subject: 'Andere', from: 'carla@example.com' });
    await waitFor(() => mock.sent.length === 2);
    await sleep(300);

    expect(recipients()).toEqual(['Bernd Beispiel <bernd@example.org>', 'carla@example.com']);
    const reply = await parseRaw(Buffer.from(mock.sent[0].mime));
    expect(reply.subject).toBe('Automatische Antwort: Frage');
    expect(reply.from).toEqual([{ name: 'Anna A.', address: 'anna@example.org' }]);
    expect(reply.html).toContain('Bin im Urlaub');
    expect(reply.inReplyTo).toBe((await parseRaw(Buffer.from(m.mime))).messageId);
    expect(m.read).toBe(false);
    expect(mock.inFolder('4')).toHaveLength(0); // keine Kopie in „Gesendet“
    expect((await status()).repliedCount).toBe(2);
  });

  it('beantwortet auch viele Mails auf einmal', async () => {
    await put({ ...note, subject: 'Abwesend' });
    await waitFor(watching);
    for (let i = 0; i < 130; i++) mock.deliver('1', { subject: `Mail ${i}`, from: `p${i}@example.com` });
    await waitFor(() => mock.sent.length >= 130, 25_000);
    expect(new Set(recipients()).size).toBe(130);
    expect(mock.sent[0].mime).toMatch(/^Subject: Abwesend\r$/m);
  }, 30_000);

  it('holt nach einem Neustart nach und antwortet nicht doppelt', async () => {
    await put(note);
    await waitFor(watching);
    mock.deliver('1', { subject: 'Vorher' });
    await waitFor(() => mock.sent.length === 1);
    await app.close();
    mock.deliver('1', { subject: 'Während des Neustarts', from: 'carla@example.com' });
    await boot();
    await ctx.autoReply.start();
    await waitFor(() => mock.sent.length === 2);
    await sleep(300);
    expect(recipients()).toEqual(['Bernd Beispiel <bernd@example.org>', 'carla@example.com']);
  });

  it('wiederholt den Versand nach einem Fehler, aber höchstens dreimal', async () => {
    let calls = 0;
    compose((next) => {
      if (++calls === 1) throw new Error('kaputt');
      return next();
    });
    await put(note);
    await waitFor(watching);
    mock.deliver('1', { subject: 'Frage' });
    await waitFor(() => mock.sent.length === 1);
    expect(calls).toBe(2);

    calls = 0;
    compose(() => {
      calls++;
      throw new Error('kaputt');
    });
    mock.deliver('1', { subject: 'Andere', from: 'carla@example.com' });
    await waitFor(() => calls === 3);
    await sleep(400);
    expect(calls).toBe(3);
    expect((await status()).repliedCount).toBe(1);
  });

  it('Ausschalten beendet die Überwachung, Wiedereinschalten zählt neu', async () => {
    await put(note);
    await waitFor(watching);
    mock.deliver('1', { subject: 'Eins' });
    await waitFor(() => mock.sent.length === 1);
    // Textänderung: dieselbe Abwesenheit
    expect((await put({ ...note, html: '<p>Neu</p>' })).body.repliedCount).toBe(1);

    expect((await put({ ...note, enabled: false })).body).toMatchObject({ active: false, repliedCount: 1 });
    expect(watching()).toBe(false);
    mock.deliver('1', { subject: 'Dazwischen', from: 'carla@example.com', date: new Date(Date.now() - 5_000).toISOString() });
    expect((await put(note)).body.repliedCount).toBe(0);
    await waitFor(watching);
    await sleep(1_100); // Date-Header hat nur Sekundengenauigkeit
    mock.deliver('1', { subject: 'Zwei' });
    await waitFor(() => mock.sent.length === 2);
    await sleep(200);
    expect(recipients()[1]).toContain('bernd@');
  });

  it('Zeitraum: Überwachung nur zwischen Beginn und Ende', async () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const account = async (): Promise<AccountDTO> => (await req(anna, 'GET', '/api/accounts')).body[0];
    expect((await put({ ...note, startsAt: at(400), endsAt: at(60_000) })).body.active).toBe(false);
    expect(watching()).toBe(false);
    await sleep(450);
    await ctx.autoReply.refresh();
    await waitFor(watching);
    expect((await account()).autoReplyActive).toBe(true);
    await db.autoReply.update({ where: { accountId: 'a1' }, data: { endsAt: new Date() } });
    await ctx.autoReply.refresh();
    expect(watching()).toBe(false);
    expect((await account()).autoReplyActive).toBe(false);
  });

  it('Überwachung übersteht Abmelden und geänderte Postfach-Einstellungen, endet mit dem Postfach', async () => {
    await put(note);
    await waitFor(watching);
    await ctx.manager.ensureWatchers(anna.id);
    await ctx.manager.stopWatchers(anna.id);
    expect(watching()).toBe(true);
    await ctx.manager.invalidate('a1');
    await waitFor(watching);
    expect((await req(anna, 'DELETE', '/api/accounts/a1')).status).toBe(200);
    expect(watching()).toBe(false);
    expect(await db.autoReply.count()).toBe(0);
  });

  it('Rechte und Eingabeprüfung', async () => {
    expect((await put(note, bernd)).status).toBe(403);
    expect((await req(bernd, 'GET', url)).status).toBe(403);
    expect((await put(note, carla)).status).toBe(404);
    expect((await put({ enabled: true, html: '<p></p>' })).status).toBe(400);
    expect((await put({ enabled: false, html: '' })).status).toBe(200);
    expect((await put({ ...note, startsAt: '2027-01-02T00:00:00Z', endsAt: '2027-01-01T00:00:00Z' })).status).toBe(400);
    expect((await put({ ...note, startsAt: 'morgen' })).status).toBe(400);
  });
});
