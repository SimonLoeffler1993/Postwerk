import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
// interner Compiler von imapflow: prüft, dass unsere Anfragen wirklich gültiges SEARCH ergeben
import { searchCompiler } from '../../../node_modules/imapflow/dist/esm/search-compiler.js';
import { formatSearch, isEmptySearch, parseSearch, type MailboxDTO, type UnifiedMessageListDTO } from '@postwerk/shared';
import { imapSearchQuery, ImapSmtpProvider, encodeMsgId } from '../src/mail/imap.js';
import { jmapFilter } from '../src/mail/jmap/provider.js';
import { EasProvider } from '../src/mail/eas/provider.js';
import { memoryStore } from '../src/mail/eas/store.js';
import { searchableMailboxes, type AccountRecord } from '../src/mail/provider.js';
import { MockEasServer } from './eas-mock.js';

const log = { warn() {}, debug() {}, info() {}, error() {}, child() { return log; } } as unknown as FastifyBaseLogger;
const none = { words: [], from: [], to: [], subject: [] };

describe('Sucheingabe', () => {
  it('trennt Wörter, Wortfolgen und Operatoren (deutsch und englisch)', () => {
    expect(parseSearch('müller "offene rechnung" von:anna an:"Bernd B" betreff:Angebot hat:anhang seit:1.2.2026 bis:2026-03-31')).toEqual({
      words: ['müller', 'offene rechnung'],
      from: ['anna'],
      to: ['Bernd B'],
      subject: ['Angebot'],
      attachment: true,
      since: '2026-02-01',
      until: '2026-03-31',
    });
    expect(parseSearch('From:a to:b subject:c has:attachment since:2026-01-01')).toMatchObject({ from: ['a'], to: ['b'], subject: ['c'], attachment: true, since: '2026-01-01' });
  });

  it('lässt Unbekanntes und Ungültiges als Suchwort stehen', () => {
    for (const w of ['re:angebot', 'https://example.org/a?b=c', 'seit:gestern', 'bis:2026-02-31', 'hat:hunger', '12:30']) {
      expect(parseSearch(w)).toEqual({ ...none, words: [w] });
    }
    expect(parseSearch('"von:anna"').words).toEqual(['von:anna']);
    expect(parseSearch('"noch offen').words).toEqual(['noch', 'offen']);
  });

  it('ein noch leerer Operator sucht nichts', () => {
    for (const q of ['', '  ', 'von:', 'von:""', '""']) expect(isEmptySearch(parseSearch(q))).toBe(true);
  });

  it('formatSearch ist das Gegenstück zu parseSearch', () => {
    const q = { words: ['a', 'zwei wörter', 'von:x'], from: ['Max Muster'], to: ['b@c.de'], subject: ['re:'], attachment: true, since: '2026-01-01', until: '2026-01-31' };
    expect(parseSearch(formatSearch(q, 'de'))).toEqual(q);
    expect(parseSearch(formatSearch(q, 'en'))).toEqual(q);
    expect(formatSearch({ ...none, from: ['Max Muster'], words: ['x'] })).toBe('von:"Max Muster" x');
  });
});

describe('Anfragen an den Mailserver', () => {
  type Attr = { value: unknown } | Attr[];
  const str = (a: Attr[]): string => a.map((x) => (Array.isArray(x) ? `(${str(x)})` : String((x as { value: unknown }).value))).join(' ');
  const imap = (search: string, opts = {}) =>
    str((searchCompiler as unknown as (c: unknown, q: unknown) => Attr[])({ capabilities: new Map([['WITHIN', true]]), enabled: new Set() }, imapSearchQuery({ search, ...opts })));

  it('IMAP: ein Wort in Betreff, Absender, An, Cc und Text', () => {
    expect(imap('a')).toBe('OR OR OR SUBJECT a FROM a OR TO a CC a BODY a');
  });

  it('IMAP: mehrere Bedingungen mit UND, Zeitraum einschließlich', () => {
    expect(imap('von:a betreff:b')).toBe('NOT OR NOT FROM a NOT SUBJECT b');
    expect(imap('von:a seit:2026-01-31 bis:2026-02-28', { unreadOnly: true })).toBe('UNSEEN SENTSINCE 31-Jan-2026 SENTBEFORE 01-Mar-2026 FROM a');
    expect(imapSearchQuery({ search: 'hat:anhang' })).toEqual({ all: true });
  });

  it('JMAP: Filter je Bedingung, ein Wort bleibt einfach', () => {
    expect(jmapFilter(null, { search: 'rechnung' })).toEqual({ text: 'rechnung' });
    expect(jmapFilter({ inMailbox: 'm' }, { search: 'a "b c" an:d hat:anhang' })).toEqual({
      operator: 'AND',
      conditions: [{ inMailbox: 'm' }, { text: 'a' }, { text: '"b c"' }, { operator: 'OR', conditions: [{ to: 'd' }, { cc: 'd' }] }, { hasAttachment: true }],
    });
    const dates = jmapFilter(null, { search: 'seit:2026-01-01 bis:2026-01-01' }).conditions as { after?: string; before?: string }[];
    expect(Date.parse(dates[1].before!) - Date.parse(dates[0].after!)).toBe(86_400_000);
  });

  it('lässt Papierkorb und Spam samt Unterordnern weg', () => {
    const box = (id: string, parentId: string | null = null, extra: Partial<MailboxDTO> = {}): MailboxDTO => ({ id, name: id, parentId, role: null, unread: 0, total: 0, sortOrder: 0, ...extra });
    const list = [box('in', null, { role: 'inbox' }), box('trash', null, { role: 'trash' }), box('alt', 'trash'), box('spam', null, { role: 'junk' }), box('gruppe', null, { noSelect: true }), box('kind', 'gruppe')];
    expect(searchableMailboxes(list).map((m) => m.id)).toEqual(['in', 'kind']);
    expect(searchableMailboxes(list, true).map((m) => m.id)).toEqual(['in', 'trash', 'alt', 'spam', 'kind']);
  });
});

describe('IMAP: Suche über alle Ordner', () => {
  type Msg = { uid: number; subject: string; date: string; messageId: string; attachment?: boolean };
  /** ImapFlow-Attrappe: jede Suche trifft alle Nachrichten des Ordners */
  const setup = (folders: Record<string, { specialUse?: string; msgs: Msg[]; broken?: boolean; refuse?: boolean }>) => {
    const searched: string[] = [];
    const client = {
      usable: true,
      capabilities: new Map(),
      namespaces: {},
      mailbox: null as null | { path: string; exists: number; uidNext: number },
      list: async () => Object.entries(folders).map(([path, f]) => ({ path, name: path, flags: new Set(), specialUse: f.specialUse, delimiter: '/', status: { messages: f.msgs.length } })),
      getMailboxLock: async (path: string) => {
        if (folders[path].broken) throw new Error('NO SELECT');
        client.mailbox = { path, exists: folders[path].msgs.length, uidNext: 99 };
        return { release() {} };
      },
      search: async () => {
        const { path } = client.mailbox!;
        searched.push(path);
        return folders[path].refuse ? false : folders[path].msgs.map((m) => m.uid);
      },
      async *fetch(range: string) {
        for (const uid of range.split(',').map(Number)) {
          const m = folders[client.mailbox!.path].msgs.find((x) => x.uid === uid);
          if (!m) continue;
          yield {
            uid,
            flags: new Set(),
            size: 1,
            envelope: { subject: m.subject, date: new Date(m.date), messageId: m.messageId, from: [], to: [] },
            bodyStructure: m.attachment ? { type: 'multipart/mixed', childNodes: [{ type: 'application/pdf', disposition: 'attachment' }] } : { type: 'application/x-leer', id: 'x' },
          };
        }
      },
    };
    const p = new ImapSmtpProvider({ id: 'a', config: {} } as unknown as AccountRecord, { password: '' }, log);
    (p as unknown as { client: unknown }).client = client;
    return { p, searched };
  };
  const m = (uid: number, subject: string, day: number, extra: Partial<Msg> = {}): Msg => ({ uid, subject, date: `2026-01-${String(day).padStart(2, '0')}T10:00:00Z`, messageId: `<${subject}>`, ...extra });

  it('sortiert über Ordner, blättert ohne neue Suche und überspringt Papierkorb und Gmail-Dubletten', async () => {
    const { p, searched } = setup({
      INBOX: { msgs: [m(1, 'a', 1), m(2, 'c', 3)] },
      Alle: { specialUse: '\\All', msgs: [m(7, 'a', 1), m(8, 'nur-archiviert', 4)] },
      Projekte: { msgs: [m(1, 'b', 2)] },
      Leer: { msgs: [] },
      Papierkorb: { specialUse: '\\Trash', msgs: [m(1, 'weg', 9)] },
    });
    const page1 = await p.searchMessages({ search: 'x', offset: 0, limit: 2 });
    expect(page1.items.map((i) => [i.subject, i.mailboxId])).toEqual([['nur-archiviert', 'Alle'], ['c', 'INBOX']]);
    expect(page1).toMatchObject({ total: 4, hasMore: true });
    expect(page1.incomplete).toBeUndefined();
    const page2 = await p.searchMessages({ search: 'x', offset: 2, limit: 2 });
    expect(page2.items.map((i) => i.id)).toEqual([encodeMsgId('Projekte', 1), encodeMsgId('INBOX', 1)]);
    expect(page2.hasMore).toBe(false);
    expect(searched).toEqual(['INBOX', 'Projekte', 'Alle']);
    const trash = await p.searchMessages({ search: 'x', offset: 0, limit: 1, includeTrash: true });
    expect(trash.items[0].subject).toBe('weg');
  });

  it('meldet nicht lesbare Ordner und wirft, wenn gar nichts geht', async () => {
    const { p } = setup({ INBOX: { msgs: [m(1, 'a', 1)] }, Kaputt: { msgs: [], broken: true } });
    expect(await p.searchMessages({ search: 'x', offset: 0, limit: 5 })).toMatchObject({ total: 1, incomplete: true });
    const bad = setup({ INBOX: { msgs: [m(1, 'a', 1)], refuse: true } });
    await expect(bad.p.searchMessages({ search: 'x', offset: 0, limit: 5 })).rejects.toThrow(/abgelehnt/);
    await expect(bad.p.listMessages('INBOX', { search: 'x', offset: 0, limit: 5 })).rejects.toThrow(/abgelehnt/);
  });

  it('hat:anhang filtert über die Struktur, ein Abbruch beendet die Suche', async () => {
    const { p, searched } = setup({ INBOX: { msgs: [m(1, 'ohne', 1), m(2, 'mit', 2, { attachment: true })] } });
    expect((await p.searchMessages({ search: 'hat:anhang', offset: 0, limit: 5 })).items.map((i) => i.subject)).toEqual(['mit']);
    expect(await p.listMessages('INBOX', { search: 'hat:anhang', offset: 0, limit: 5 })).toMatchObject({ total: 1 });
    const before = searched.length;
    await expect(p.searchMessages({ search: 'y', offset: 0, limit: 5, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(searched).toHaveLength(before);
  });
});

describe('IMAP: Markieren und Verbindung', () => {
  const create = (logger = log) => new ImapSmtpProvider({ id: 'a', config: {} } as unknown as AccountRecord, { password: '' }, logger);

  it('markiert als ungelesen und meldet eine Ablehnung des Servers', async () => {
    const calls: unknown[][] = [];
    let accepted = true;
    const p = create();
    (p as unknown as { client: unknown }).client = {
      usable: true,
      getMailboxLock: async () => ({ release() {} }),
      messageFlagsAdd: async (...args: unknown[]) => (calls.push(['add', ...args]), accepted),
      messageFlagsRemove: async (...args: unknown[]) => (calls.push(['remove', ...args]), accepted),
    };
    const ids = [encodeMsgId('INBOX', 3), encodeMsgId('INBOX', 4)];
    await p.setFlags(ids, { seen: false });
    expect(calls).toEqual([['remove', '3,4', ['\\Seen'], { uid: true }]]);
    accepted = false;
    await expect(p.setFlags(ids, { seen: false })).rejects.toThrow(/abgelehnt/);
    await expect(p.setFlags(ids, { flagged: true })).rejects.toThrow(/abgelehnt/);
  });

  it('warnt nicht, wenn eine ungenutzte Verbindung ohne Ordner ausläuft, und verbindet neu', async () => {
    const warnings: unknown[] = [];
    const p = create({ ...log, warn: (o: { err: unknown }) => warnings.push(o.err) } as unknown as FastifyBaseLogger);
    const clients: (EventEmitter & { mailbox: unknown; usable: boolean })[] = [];
    const inner = p as unknown as { newClient: () => unknown; imap: () => Promise<unknown> };
    inner.newClient = () => {
      const c = Object.assign(new EventEmitter(), { usable: true, mailbox: false as unknown, connect: async () => undefined });
      clients.push(c);
      return c;
    };
    const timeout = Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' });

    await inner.imap();
    clients[0].emit('error', timeout);
    expect(warnings).toEqual([]);
    clients[0].usable = false;
    clients[0].emit('close');
    expect(await inner.imap()).toBe(clients[1]);

    // Server antwortet trotz geöffnetem Ordner nicht bzw. anderer Fehler: weiterhin eine Warnung
    const reset = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    clients[1].emit('error', reset);
    clients[1].mailbox = { path: 'INBOX' };
    clients[1].emit('error', timeout);
    expect(warnings).toEqual([reset, timeout]);
  });
});

describe('ActiveSync: Volltextsuche', () => {
  let mock: MockEasServer;
  let p: EasProvider;
  beforeAll(async () => {
    mock = await new MockEasServer().start();
    const filler = 'x '.repeat(300);
    mock.deliver('1', { subject: 'Lange Mail', body: `${filler} Geheimwort am Ende`, date: '2026-01-05T10:00:00.000Z' });
    mock.deliver('1', { subject: 'ÜBERSICHT Budget', from: '"Änne Öztürk" <aenne@example.org>', date: '2026-01-04T10:00:00.000Z' });
    mock.deliver('7', { subject: 'Projektplan', body: `${filler} Geheimwort`, cc: 'chef@example.org', date: '2026-01-06T10:00:00.000Z' });
    mock.deliver('3', { subject: 'Gelöscht', body: 'Geheimwort', date: '2026-01-07T10:00:00.000Z' });
    p = new EasProvider(
      { id: 'eas-suche', userId: 'u', name: '', email: 'anna@example.org', protocol: 'eas', config: { serverUrl: mock.url, username: 'anna', authType: 'basic', deviceId: 'PW1' }, color: '', sortOrder: 0 } as AccountRecord,
      { password: 'geheim' },
      memoryStore('eas-suche'),
      log,
    );
  });
  afterAll(() => mock.stop());
  const subjects = async (search: string, extra = {}) => (await p.searchMessages({ search, offset: 0, limit: 50, ...extra })).items.map((i) => i.subject);

  it('findet Text hinter der Vorschau, im Ordner und in noch nie geöffneten Ordnern', async () => {
    expect((await p.listMessages('1', { search: 'geheimwort', offset: 0, limit: 10 })).items.map((i) => i.subject)).toEqual(['Lange Mail']);
    expect(await subjects('geheimwort')).toEqual(['Projektplan', 'Lange Mail']);
    expect(await subjects('geheimwort', { includeTrash: true })).toEqual(['Gelöscht', 'Projektplan', 'Lange Mail']);
  });

  it('verknüpft Wörter und Felder mit UND', async () => {
    expect(await subjects('budget übersicht')).toEqual(['ÜBERSICHT Budget']);
    expect(await subjects('budget geheimwort')).toEqual([]);
    expect(await subjects('von:öztürk')).toEqual(['ÜBERSICHT Budget']);
    expect(await subjects('an:chef@example.org')).toEqual(['Projektplan']);
    expect(await subjects('geheimwort bis:2026-01-05')).toEqual(['Lange Mail']);
    // das Wort steht nur im Text, nicht im Betreff
    expect(await subjects('betreff:geheimwort')).toEqual([]);
  });

  it('Treffer sind normale Nachrichten und lassen sich verschieben', async () => {
    const hit = (await p.searchMessages({ search: 'projektplan', offset: 0, limit: 5 })).items[0];
    expect(hit.mailboxId).toBe('7');
    await p.move([hit.id], '1');
    expect((await p.searchMessages({ search: 'projektplan', offset: 0, limit: 5 })).items[0].mailboxId).toBe('1');
  });

  it('Treffer weit hinten im Ordner: lesbar, Änderungen mit klarer Meldung abgelehnt', async () => {
    mock.deliver('6', { subject: 'nie', body: 'x' });
    const f = { id: '50', parent: '0', name: 'Riesig', type: 12 };
    mock.folders.set(f.id, f);
    mock.deliver('50', { subject: 'Uralt', body: 'Nadel im Heuhaufen', date: '2001-01-01T10:00:00.000Z' });
    for (let i = 0; i < 600; i++) mock.deliver('50', { subject: `Neu ${i}`, date: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() });
    const fresh = new EasProvider({ ...(p as unknown as { account: AccountRecord }).account, id: 'eas-2' }, { password: 'geheim' }, memoryStore('eas-2'), log);
    const r = await fresh.searchMessages({ search: 'nadel', offset: 0, limit: 5 });
    expect(r).toMatchObject({ total: 1 });
    expect(r.items[0]).toMatchObject({ subject: 'Uralt', mailboxId: '50' });
    expect((await fresh.getMessage(r.items[0].id)).parsed.text).toContain('Nadel im Heuhaufen');
    await expect(fresh.move([r.items[0].id], '1')).rejects.toMatchObject({ code: 'eas_not_synced' });
  });

  it('Server ohne Suche: nur Cache, als unvollständig gekennzeichnet', async () => {
    mock.searchSupported = false;
    const r = await p.searchMessages({ search: 'übersicht', offset: 0, limit: 5 });
    expect(r.items.map((i) => i.subject)).toEqual(['ÜBERSICHT Budget']);
    expect(r.incomplete).toBe(true);
    mock.searchSupported = true;
  });
});

describe('Suche über die HTTP-API', () => {
  let app: FastifyInstance;
  const mocks: MockEasServer[] = [];
  afterAll(async () => {
    await app.close();
    for (const m of mocks) await m.stop();
  });

  it('durchsucht ein oder alle Postfächer, ohne Papierkorb und fremde Postfächer', async () => {
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    const m1 = await new MockEasServer().start();
    const m2 = await new MockEasServer().start();
    mocks.push(m1, m2);
    m1.deliver('1', { subject: 'Rechnung ÄRGER eins', date: '2026-12-01T10:00:00.000Z' });
    m1.deliver('7', { subject: 'Rechnung zwei', date: '2026-12-03T10:00:00.000Z' });
    m1.deliver('3', { subject: 'Rechnung gelöscht', date: '2026-12-04T10:00:00.000Z' });
    m2.deliver('7', { subject: 'Rechnung drei', date: '2026-12-02T10:00:00.000Z' });
    ({ app } = await buildApp(openDb(':memory:'), { logger: false }));

    type Session = { cookie: string; csrf: string };
    const login = async (url: string, payload: object): Promise<Session> => {
      const res = await app.inject({ method: 'POST', url, payload });
      return { cookie: String(res.headers['set-cookie']).split(';')[0], csrf: JSON.parse(res.body).csrfToken };
    };
    const call = async (s: Session, method: 'GET' | 'POST', url: string, payload?: object) => {
      const res = await app.inject({ method, url, payload, headers: { cookie: s.cookie, 'x-csrf-token': s.csrf } });
      return { status: res.statusCode, body: JSON.parse(res.body) };
    };
    const admin = await login('/api/setup', { username: 'admin', password: 'geheim123' });
    await call(admin, 'POST', '/api/users', { username: 'bernd', password: 'geheim123' });
    const bernd = await login('/api/auth/login', { username: 'bernd', password: 'geheim123' });
    const add = async (url: string, email: string) =>
      (await call(admin, 'POST', '/api/accounts', { protocol: 'eas', name: email, email, config: { serverUrl: url, username: 'anna', authType: 'basic' }, password: 'geheim' })).body.id as string;
    const a1 = await add(m1.url, 'anna@example.org');
    const a2 = await add(m2.url, 'info@example.org');
    const search = async (params: string, s = admin) => (await call(s, 'GET', `/api/messages/search?${params}`)) as { status: number; body: UnifiedMessageListDTO };
    const brief = (r: { body: UnifiedMessageListDTO }) => r.body.items.map((i) => [i.subject, i.accountId]);

    expect(brief(await search('q=rechnung'))).toEqual([['Rechnung zwei', a1], ['Rechnung drei', a2], ['Rechnung ÄRGER eins', a1]]);
    expect(brief(await search(`q=rechnung&account=${a1}`))).toEqual([['Rechnung zwei', a1], ['Rechnung ÄRGER eins', a1]]);
    expect(brief(await search(`q=rechnung&account=${a1}&trash=1&limit=1`))).toEqual([['Rechnung gelöscht', a1]]);
    // Datenbank-Cache: Umlaute unabhängig von Groß-/Kleinschreibung, auch ohne Serversuche
    m1.searchSupported = false;
    const cacheOnly = await search(`q=${encodeURIComponent('eins ärger')}&account=${a1}`);
    expect(brief(cacheOnly)).toEqual([['Rechnung ÄRGER eins', a1]]);
    expect(cacheOnly.body.incompleteAccounts).toEqual([a1]);

    const page = await search('q=rechnung&offset=1&limit=1');
    expect(brief(page)).toEqual([['Rechnung drei', a2]]);
    expect(page.body).toMatchObject({ total: 3, hasMore: true });

    expect((await search('q=rechnung', bernd)).body.items).toEqual([]);
    expect((await search(`q=rechnung&account=${a1}`, bernd)).status).toBe(404);
    expect((await search(`q=rechnung&account=${a1}&account=${a2}`, bernd)).body).toMatchObject({ items: [], failed: [a1, a2] });
    expect((await search('q=von:')).body).toMatchObject({ items: [], total: 0 });
    expect((await search('q=')).status).toBe(400);
    expect((await search('q=a&offset=990&limit=50')).status).toBe(400);
  });
});
