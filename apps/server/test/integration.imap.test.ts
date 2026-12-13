/**
 * Integrationstests gegen einen echten IMAP/SMTP-Server (GreenMail).
 * Start:  docker compose -f docker-compose.dev.yml up -d greenmail
 * Lauf:   IT_IMAP=1 npm test --workspace=@postwerk/server
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { decodeMsgId, ImapSmtpProvider } from '../src/mail/imap.js';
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
    await p.setFlags([id], { seen: false });
    const unreadAgain = await p.listMessages('INBOX', { offset: 0, limit: 10, unreadOnly: true });
    expect(unreadAgain.items.find((i) => i.id === id)).toMatchObject({ seen: false });
    await p.setFlags([id], { seen: true });
    const found = await p.listMessages('INBOX', { offset: 0, limit: 10, search: 'Integration' });
    expect(found.items.length).toBeGreaterThanOrEqual(1);

    // mehrere Wörter in beliebiger Reihenfolge, Anhang-Filter, Suche über alle Ordner
    const hits = async (search: string) => (await p.listMessages('INBOX', { offset: 0, limit: 10, search })).items.map((i) => i.id);
    expect(await hits('umlauten integration')).toContain(id);
    expect(await hits('umlauten gibtesnicht')).toEqual([]);
    expect(await hits('integration hat:anhang')).toContain(id);

    await p.createMailbox('Projekte');
    const boxes = await p.listMailboxes();
    const target = boxes.find((m) => m.name === 'Projekte')!;
    expect(target).toBeTruthy();
    await p.move([id], target.id);
    const moved = await p.listMessages(target.id, { offset: 0, limit: 10 });
    expect(moved.total).toBe(1);
    const everywhere = await p.searchMessages({ offset: 0, limit: 10, search: 'integration umlauten' });
    expect(everywhere.items.map((i) => i.mailboxId)).toContain(target.id);
    await p.delete([moved.items[0].id]);
    expect((await p.listMessages(target.id, { offset: 0, limit: 10 })).total).toBe(0);
    await p.deleteMailbox(target.id);
  });

  it('sortiert nach Betreff und Größe (SORT und eigene Sortierung)', async () => {
    for (const [subject, body] of [['Sort-Zitrone', 'x'], ['Sort-apfel', 'x'.repeat(5000)], ['Sort-Birne', 'xx']]) {
      await p.send({ from: { address: user }, to: [{ address: user }], cc: [], bcc: [], subject, html: `<p>${body}</p>`, attachments: [] });
    }
    await waitFor(async () => (await p.listMessages('INBOX', { offset: 0, limit: 50, search: 'Sort-' })).total === 3);
    const subjects = async (opts: Partial<Parameters<typeof p.listMessages>[1]>) =>
      (await p.listMessages('INBOX', { offset: 0, limit: 50, ...opts })).items.map((i) => i.subject).filter((s) => s.startsWith('Sort-'));

    const expected = ['Sort-apfel', 'Sort-Birne', 'Sort-Zitrone'];
    // ohne Suche: UID SORT des Servers; mit Suche: eigene Sortierung
    expect(await subjects({ sort: { field: 'subject', dir: 'asc' } })).toEqual(expected);
    expect(await subjects({ search: 'Sort-', sort: { field: 'subject', dir: 'asc' } })).toEqual(expected);
    expect(await subjects({ search: 'Sort-', sort: { field: 'subject', dir: 'desc' } })).toEqual([...expected].reverse());
    expect((await subjects({ search: 'Sort-', sort: { field: 'size', dir: 'desc' } }))[0]).toBe('Sort-apfel');
    expect((await subjects({ sort: { field: 'size', dir: 'desc' } }))[0]).toBe('Sort-apfel');

    // Paging setzt die Reihenfolge fort
    const page = await p.listMessages('INBOX', { offset: 1, limit: 1, search: 'Sort-', sort: { field: 'subject', dir: 'asc' } });
    expect(page.items.map((i) => i.subject)).toEqual(['Sort-Birne']);
    expect(page).toMatchObject({ total: 3, hasMore: true });

    // Datum aufsteigend = älteste zuerst
    expect(await subjects({ search: 'Sort-', sort: { field: 'date', dir: 'asc' } })).toEqual(['Sort-Zitrone', 'Sort-apfel', 'Sort-Birne']);
  });

  it('speichert Entwürfe', async () => {
    await p.createMailbox('Drafts').catch(() => undefined);
    // GreenMail kennt kein SPECIAL-USE → Rolle per Name nicht gesetzt; daher nur Fehlerfall prüfen
    const boxes = await p.listMailboxes();
    if (!boxes.some((b) => b.role === 'drafts')) {
      await expect(
        p.saveDraft({ from: { address: user }, to: [], cc: [], bcc: [], subject: 'x', html: '', attachments: [] }),
      ).rejects.toThrow(/Entwurfsordner/);
      return;
    }
    const drafts = boxes.find((b) => b.role === 'drafts')!.id;
    const base = { from: { address: user }, to: [], cc: [], bcc: [], subject: 'Entwurf-IT', attachments: [] };
    const id1 = await p.saveDraft({ ...base, html: '<p>v1</p>' });
    expect(id1).toBeTruthy();
    const id2 = await p.saveDraft({ ...base, html: '<p>v2</p>' }, id1);
    expect(id2).toBeTruthy();
    const list = await p.listMessages(drafts, { offset: 0, limit: 50, search: 'Entwurf-IT' });
    expect(list.items.map((i) => i.id)).toEqual([id2]);
    // UID auch ohne APPENDUID über die Message-ID auffindbar
    const { parsed } = await p.getMessage(id2!);
    expect(await p.findByMessageId(drafts, parsed.messageId!)).toBe(decodeMsgId(id2!).uid);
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

  it('Lese- und Empfangsbestätigung anfordern und beantworten', async () => {
    const send = await req('POST', `/api/accounts/${accountId}/send`, {
      to: [{ address: email }],
      subject: 'Bitte bestätigen',
      html: '<p>x</p>',
      requestReadReceipt: true,
      requestDeliveryReceipt: true,
    });
    expect(send.status).toBe(200);
    const msg = await waitFor(async () => {
      const r = await req('GET', `/api/accounts/${accountId}/messages?mailbox=INBOX`);
      return r.body.items?.find((m: { subject: string }) => m.subject === 'Bitte bestätigen');
    });
    const full = await req('GET', `/api/accounts/${accountId}/messages/${msg.id}`);
    expect(full.body.mdnRequestedBy).toMatchObject({ address: email });
    expect(full.body.mdnSent).toBe(false);

    expect((await req('POST', `/api/accounts/${accountId}/messages/${msg.id}/mdn`, { action: 'send' })).status).toBe(200);
    expect((await req('GET', `/api/accounts/${accountId}/messages/${msg.id}`)).body.mdnSent).toBe(true);
    const receipt = await waitFor(async () => {
      const r = await req('GET', `/api/accounts/${accountId}/messages?mailbox=INBOX`);
      return r.body.items?.find((m: { subject: string }) => m.subject === 'Lesebestätigung: Bitte bestätigen');
    });
    expect(receipt).toBeDefined();
    for (const m of [msg, receipt]) await req('POST', `/api/accounts/${accountId}/messages/delete`, { ids: [m.id], permanent: true });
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

describe.skipIf(!enabled)('Team-Postfächer Ende-zu-Ende (GreenMail)', () => {
  let app: FastifyInstance;
  const email = `team${Date.now()}@example.org`;
  type Session = { cookie: string; csrf: string; id: string };
  let admin: Session, bernd: Session;
  let accountId = '';
  let groupId = '';

  const call = async (s: Session, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      payload: payload as never,
      headers: { cookie: s.cookie, ...(method !== 'GET' ? { 'x-csrf-token': s.csrf } : {}) },
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };
  const login = async (url: string, payload: unknown): Promise<Session> => {
    const res = await app.inject({ method: 'POST', url, payload: payload as never });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return { cookie: String(res.headers['set-cookie']).split(';')[0], csrf: body.csrfToken, id: body.user.id };
  };

  beforeAll(async () => {
    app = (await buildApp(openDb(':memory:'), { logger: false })).app;
    admin = await login('/api/setup', { username: 'admin', password: 'geheim123' });
    expect((await call(admin, 'POST', '/api/users', { username: 'bernd', password: 'geheim123' })).status).toBe(200);
    bernd = await login('/api/auth/login', { username: 'bernd', password: 'geheim123' });
    const acc = await call(admin, 'POST', '/api/accounts', {
      protocol: 'imap',
      name: 'Info',
      email,
      config: { ...config, username: email },
      password: 'secret',
    });
    expect(acc.status).toBe(200);
    accountId = acc.body.id;
    // eine Mail zum Lesen
    await call(admin, 'POST', `/api/accounts/${accountId}/send`, { to: [{ address: email }], subject: 'Für das Team', html: '<p>Hallo Team</p>' });
  });
  afterAll(async () => {
    await app?.close();
  });

  it('ohne Freigabe kein Zugriff', async () => {
    expect((await call(bernd, 'GET', '/api/accounts')).body).toEqual([]);
    expect((await call(bernd, 'GET', `/api/accounts/${accountId}/mailboxes`)).status).toBe(404);
  });

  it('nur Admins verwalten Gruppen', async () => {
    expect((await call(bernd, 'POST', '/api/admin/groups', { name: 'X' })).status).toBe(403);
    const g = await call(admin, 'POST', '/api/admin/groups', { name: 'Support', memberIds: [bernd.id] });
    expect(g.status).toBe(200);
    groupId = g.body.id;
    expect((await call(bernd, 'GET', '/api/groups')).body).toEqual([{ id: groupId, name: 'Support', memberCount: 1 }]);
  });

  it('Lesezugriff: lesen und Gelesen-Status ja, löschen/senden/kennzeichnen nein', async () => {
    // Bernd ist online → bekommt Echtzeit-Events
    const ws = await app.injectWS('/api/ws', { headers: { cookie: bernd.cookie } });
    const events: { type: string }[] = [];
    ws.on('message', (raw: Buffer) => events.push(JSON.parse(raw.toString())));

    const share = await call(admin, 'PUT', `/api/accounts/${accountId}/shares`, { shares: [{ groupId, permission: 'read' }] });
    expect(share.body).toEqual([{ groupId, groupName: 'Support', permission: 'read' }]);
    await waitFor(async () => events.some((e) => e.type === 'accounts.changed'));

    const list = (await call(bernd, 'GET', '/api/accounts')).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: accountId, access: 'read', owner: { id: admin.id } });
    expect(list[0].shares).toBeUndefined();
    expect(JSON.stringify(list)).not.toContain('secret');

    const msgs = await waitFor(async () => {
      const r = await call(bernd, 'GET', `/api/accounts/${accountId}/messages?mailbox=INBOX`);
      return r.body.items?.length ? r.body.items : null;
    });
    const id = msgs[0].id;
    expect((await call(bernd, 'GET', `/api/accounts/${accountId}/messages/${id}`)).body.subject).toBe('Für das Team');
    expect((await call(bernd, 'POST', `/api/accounts/${accountId}/messages/flags`, { ids: [id], seen: true })).status).toBe(200);
    expect((await call(bernd, 'POST', `/api/accounts/${accountId}/messages/flags`, { ids: [id], flagged: true })).status).toBe(403);
    expect((await call(bernd, 'POST', `/api/accounts/${accountId}/messages/delete`, { ids: [id] })).status).toBe(403);
    expect((await call(bernd, 'POST', `/api/accounts/${accountId}/send`, { to: [{ address: email }], subject: 'x' })).status).toBe(403);
    expect((await call(bernd, 'POST', `/api/accounts/${accountId}/messages/${id}/mdn`, { action: 'ignore' })).status).toBe(403);
    expect((await call(bernd, 'POST', `/api/accounts/${accountId}/mailboxes`, { name: 'Neu' })).status).toBe(403);
    // verwalten darf nur der Besitzer
    expect((await call(bernd, 'PUT', `/api/accounts/${accountId}/shares`, { shares: [] })).status).toBe(403);
    expect((await call(bernd, 'DELETE', `/api/accounts/${accountId}`)).status).toBe(403);

    // neue Mail im Team-Postfach → Echtzeit-Event auch für Bernd
    events.length = 0;
    await call(admin, 'POST', `/api/accounts/${accountId}/send`, { to: [{ address: email }], subject: 'Live für alle', html: '<p>!</p>' });
    await waitFor(async () => events.some((e) => e.type === 'message.new' || e.type === 'mailbox.changed'), 20_000);
    ws.terminate();
  });

  it('Vollzugriff: senden und löschen erlaubt', async () => {
    await call(admin, 'PUT', `/api/accounts/${accountId}/shares`, { shares: [{ groupId, permission: 'full' }] });
    const send = await call(bernd, 'POST', `/api/accounts/${accountId}/send`, { to: [{ address: email }], subject: 'Von Bernd', html: '<p>Hi</p>' });
    expect(send.status).toBe(200);
    const msg = await waitFor(async () => {
      const r = await call(bernd, 'GET', `/api/accounts/${accountId}/messages?mailbox=INBOX`);
      return r.body.items?.find((m: { subject: string }) => m.subject === 'Von Bernd');
    });
    expect((await call(bernd, 'POST', `/api/accounts/${accountId}/messages/delete`, { ids: [msg.id] })).status).toBe(200);
  });

  it('Mitglied entfernen entzieht den Zugriff sofort', async () => {
    expect((await call(admin, 'PUT', `/api/admin/groups/${groupId}/members`, { memberIds: [] })).status).toBe(200);
    expect((await call(bernd, 'GET', '/api/accounts')).body).toEqual([]);
    expect((await call(bernd, 'GET', `/api/accounts/${accountId}/mailboxes`)).status).toBe(404);
  });
});
