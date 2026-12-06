/**
 * Integrationstests gegen einen echten IMAP/SMTP-Server (GreenMail).
 * Start:  docker compose -f docker-compose.dev.yml up -d greenmail
 * Lauf:   IT_IMAP=1 npm test --workspace=@postwerk/server
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { ImapSmtpProvider } from '../src/mail/imap.js';
import type { AccountRecord, ProviderEvent } from '../src/mail/provider.js';
import { openDb } from '../src/db/index.js';
import { buildApp } from '../src/app.js';

const enabled = process.env.IT_IMAP === '1';
const HOST = process.env.IT_IMAP_HOST ?? '127.0.0.1';
const IMAP_PORT = Number(process.env.IT_IMAP_PORT ?? 3143);
const SMTP_PORT = Number(process.env.IT_SMTP_PORT ?? 3025);

const log = { warn() {}, debug() {}, info() {}, error() {}, child: () => log } as unknown as FastifyBaseLogger;
const user = `it${Date.now()}@example.org`;

const config = {
  imapHost: HOST,
  imapPort: IMAP_PORT,
  imapSecurity: 'none' as const,
  smtpHost: HOST,
  smtpPort: SMTP_PORT,
  smtpSecurity: 'none' as const,
  username: user,
};

const account: AccountRecord = {
  id: 'it',
  userId: 'u',
  name: 'IT',
  email: user,
  protocol: 'imap',
  config,
  color: '',
  sortOrder: 0,
};

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeout = 15_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Zeitüberschreitung');
}

describe.skipIf(!enabled)('IMAP/SMTP-Provider (GreenMail)', () => {
  const p = new ImapSmtpProvider(account, { password: 'secret' }, log);
  const events: ProviderEvent[] = [];
  let stopWatch: (() => void) | null = null;

  afterAll(async () => {
    stopWatch?.();
    await p.close();
  });

  it('verbindet und listet den Posteingang', async () => {
    await p.verify();
    const list = await p.listMailboxes();
    expect(list.find((m) => m.role === 'inbox')).toBeTruthy();
  });

  it('meldet neue Mails per IDLE und liefert Inhalt + Anhang', async () => {
    stopWatch = p.watch((e) => events.push(e));
    await waitFor(async () => events.some((e) => e.type === 'status' && e.status === 'ok'));

    await p.send({
      from: { name: 'Integration', address: user },
      to: [{ address: user }],
      cc: [],
      bcc: [],
      subject: 'Hallo Integration ✓',
      html: '<p>Dies ist ein <b>Test</b> mit Umlauten: äöü</p>',
      attachments: [{ filename: 'notiz.txt', contentType: 'text/plain', content: Buffer.from('Anhang!') }],
    });

    const ev = await waitFor(async () => events.find((e) => e.type === 'new'));
    expect(ev.type === 'new' && ev.summary?.subject).toBe('Hallo Integration ✓');

    const list = await p.listMessages('INBOX', { offset: 0, limit: 10 });
    expect(list.total).toBeGreaterThanOrEqual(1);
    const item = list.items.find((i) => i.subject === 'Hallo Integration ✓')!;
    expect(item).toBeTruthy();
    expect(item.seen).toBe(false);
    expect(item.hasAttachments).toBe(true);
    expect(item.preview).toContain('Test');

    const { parsed, summary } = await p.getMessage(item.id);
    expect(summary.id).toBe(item.id);
    expect(parsed.html).toContain('<b>Test</b>');
    expect(parsed.attachments[0].filename).toBe('notiz.txt');
    const att = await p.getAttachment(item.id, parsed.attachments[0].id);
    expect(att.content.toString()).toBe('Anhang!');
  });

  it('setzt Flags, sucht, verschiebt und löscht', async () => {
    const list = await p.listMessages('INBOX', { offset: 0, limit: 10 });
    const id = list.items[0].id;
    await p.setFlags([id], { seen: true, flagged: true });
    const again = await p.listMessages('INBOX', { offset: 0, limit: 10 });
    expect(again.items.find((i) => i.id === id)).toMatchObject({ seen: true, flagged: true });

    const unread = await p.listMessages('INBOX', { offset: 0, limit: 10, unreadOnly: true });
    expect(unread.items.find((i) => i.id === id)).toBeUndefined();
    const found = await p.listMessages('INBOX', { offset: 0, limit: 10, search: 'Integration' });
    expect(found.items.length).toBeGreaterThanOrEqual(1);

    await p.createMailbox('Projekte');
    const boxes = await p.listMailboxes();
    const target = boxes.find((m) => m.name === 'Projekte')!;
    expect(target).toBeTruthy();
    await p.move([id], target.id);
    const moved = await p.listMessages(target.id, { offset: 0, limit: 10 });
    expect(moved.total).toBe(1);
    await p.delete([moved.items[0].id]);
    expect((await p.listMessages(target.id, { offset: 0, limit: 10 })).total).toBe(0);
    await p.deleteMailbox(target.id);
  });

  it('speichert Entwürfe', async () => {
    await p.createMailbox('Drafts').catch(() => undefined);
    // GreenMail kennt kein SPECIAL-USE → Rolle per Name nicht gesetzt; daher nur Fehlerfall prüfen
    const boxes = await p.listMailboxes();
    if (!boxes.some((b) => b.role === 'drafts')) {
      await expect(
        p.saveDraft({ from: { address: user }, to: [], cc: [], bcc: [], subject: 'x', html: '', attachments: [] }),
      ).rejects.toThrow(/Entwurfsordner/);
    }
  });
});

describe.skipIf(!enabled)('HTTP-API Ende-zu-Ende (GreenMail)', () => {
  let app: FastifyInstance;
  let cookie = '';
  let csrf = '';
  let accountId = '';
  const email = `api${Date.now()}@example.org`;

  const req = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      payload: payload as never,
      headers: { cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}) },
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, headers: res.headers };
  };

  beforeAll(async () => {
    const built = await buildApp(openDb(':memory:'), { logger: false });
    app = built.app;
  });
  afterAll(async () => {
    await app?.close();
  });

  it('Einrichtung und Anmeldung', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'admin', password: 'geheim123' } });
    expect(res.statusCode).toBe(200);
    cookie = String(res.headers['set-cookie']).split(';')[0];
    csrf = JSON.parse(res.body).csrfToken;
    const me = await req('GET', '/api/auth/me');
    expect(me.body.user.isAdmin).toBe(true);
    // zweite Einrichtung verboten
    const again = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'x', password: 'geheim123' } });
    expect(again.statusCode).toBe(403);
  });

  it('Postfach anlegen (mit Verbindungstest)', async () => {
    const bad = await req('POST', '/api/accounts', {
      protocol: 'imap',
      name: 'Kaputt',
      email,
      config: { ...config, imapPort: 1, username: email },
      password: 'x',
    });
    expect(bad.status).toBeGreaterThanOrEqual(500);

    const res = await req('POST', '/api/accounts', {
      protocol: 'imap',
      name: 'Testpostfach',
      email,
      config: { ...config, username: email },
      password: 'secret',
    });
    expect(res.status).toBe(200);
    accountId = res.body.id;
    expect(res.body.identities).toHaveLength(1);
    // Passwort darf nie ausgeliefert werden
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('senden, auflisten, lesen, markieren, löschen', async () => {
    const send = await req('POST', `/api/accounts/${accountId}/send`, {
      to: [{ address: email }],
      subject: 'API-Test',
      html: '<p>Hallo <img src="https://tracker.example/x.gif"> <script>alert(1)</script></p>',
    });
    expect(send.status).toBe(200);

    const list = await waitFor(async () => {
      const r = await req('GET', `/api/accounts/${accountId}/messages?mailbox=INBOX`);
      return r.body.items?.length ? r.body : null;
    });
    const msg = list.items[0];
    expect(msg.subject).toBe('API-Test');

    const full = await req('GET', `/api/accounts/${accountId}/messages/${msg.id}`);
    expect(full.status).toBe(200);
    expect(full.body.html).not.toContain('<script');
    expect(full.body.html).not.toMatch(/\ssrc="https:\/\/tracker/);
    expect(full.body.hasRemoteContent).toBe(true);

    const remote = await req('GET', `/api/accounts/${accountId}/messages/${msg.id}?remote=1`);
    expect(remote.body.html).toContain('/api/proxy/image?url=');

    expect((await req('POST', `/api/accounts/${accountId}/messages/flags`, { ids: [msg.id], seen: true })).status).toBe(200);
    const boxes = await req('GET', `/api/accounts/${accountId}/mailboxes`);
    expect(boxes.body.find((b: { role: string }) => b.role === 'inbox').unread).toBe(0);

    expect((await req('POST', `/api/accounts/${accountId}/messages/delete`, { ids: [msg.id] })).status).toBe(200);
    const after = await req('GET', `/api/accounts/${accountId}/messages?mailbox=INBOX`);
    expect(after.body.items.find((m: { id: string }) => m.id === msg.id)).toBeUndefined();
  });

  it('verweigert Zugriff ohne CSRF-Token und ohne Sitzung', async () => {
    const noCsrf = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/messages/flags`, headers: { cookie }, payload: { ids: ['x'], seen: true } });
    expect(noCsrf.statusCode).toBe(403);
    const anon = await app.inject({ method: 'GET', url: '/api/accounts' });
    expect(anon.statusCode).toBe(401);
  });
});
