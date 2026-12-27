import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { EasConfig } from '@postwerk/shared';
import { child, decode, el, encode, text } from '../src/mail/eas/wbxml.js';
import { EasProvider, decodeItemId, encodeItemId, parseAddresses } from '../src/mail/eas/provider.js';
import { endpointUrl } from '../src/mail/eas/client.js';
import { memoryStore, type EasStore } from '../src/mail/eas/store.js';
import type { AccountRecord, OutgoingMessage, ProviderEvent } from '../src/mail/provider.js';
import { mailServerError } from '../src/lib/errors.js';
import { MockEasServer } from './eas-mock.js';
import { parseAutodiscoverXml } from '../src/mail/autoconfig.js';

const log = { warn() {}, debug() {}, info() {}, error() {}, child() { return log; } } as unknown as FastifyBaseLogger;

function account(url: string, extra: Partial<EasConfig> = {}): AccountRecord {
  return {
    id: 'eas1',
    userId: 'u',
    name: 'Exchange',
    email: 'anna@example.org',
    protocol: 'eas',
    config: { serverUrl: url, username: 'anna', authType: 'basic', deviceId: 'PWtest0001', ...extra },
    color: '',
    sortOrder: 0,
  };
}

const outgoing = (o: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
  from: { name: 'Anna', address: 'anna@example.org' },
  to: [{ name: 'Bernd', address: 'bernd@example.org' }],
  cc: [],
  bcc: [{ address: 'geheim@example.org' }],
  subject: 'Test',
  html: '<p>Hallo <b>Welt</b></p>',
  attachments: [],
  ...o,
});

describe('WBXML', () => {
  it('kodiert nach MS-ASWBXML (FolderSync mit SyncKey 0)', () => {
    const bytes = encode(el('FolderHierarchy:FolderSync', el('FolderHierarchy:SyncKey', '0')));
    expect([...bytes]).toEqual([0x03, 0x01, 0x6a, 0x00, 0x00, 0x07, 0x56, 0x52, 0x03, 0x30, 0x00, 0x01, 0x01]);
  });

  it('Hin- und Rückweg mit Seitenwechseln, leeren Elementen und OPAQUE', () => {
    const big = Buffer.alloc(300, 0x41);
    const tree = el(
      'AirSync:Sync',
      el(
        'AirSync:Collections',
        el(
          'AirSync:Collection',
          el('AirSync:SyncKey', 'abc'),
          el('AirSync:MoreAvailable'),
          el('AirSync:Options', el('AirSyncBase:BodyPreference', el('AirSyncBase:Type', 4))),
          el('AirSync:Commands', el('AirSync:Add', el('AirSync:ApplicationData', el('Email:Subject', 'Grüße 👋'), el('ComposeMail:Mime', big)))),
        ),
      ),
    );
    const back = decode(encode(tree));
    const coll = child(back, 'AirSync:Collections', 'AirSync:Collection');
    expect(text(coll, 'AirSync:SyncKey')).toBe('abc');
    expect(child(coll, 'AirSync:MoreAvailable')).toBeDefined();
    expect(text(coll, 'AirSync:Options', 'AirSyncBase:BodyPreference', 'AirSyncBase:Type')).toBe('4');
    const data = child(coll, 'AirSync:Commands', 'AirSync:Add', 'AirSync:ApplicationData');
    expect(text(data, 'Email:Subject')).toBe('Grüße 👋');
    expect(child(data, 'ComposeMail:Mime')?.value?.equals(big)).toBe(true);
  });

  it('lehnt unbekannte Elemente ab und toleriert unbekannte Tokens beim Lesen', () => {
    expect(() => el('AirSync:Gibtsnicht')).toThrow();
    const n = decode(Buffer.from([0x03, 0x01, 0x6a, 0x00, 0x00, 0x0e, 0x7e, 0x01]));
    expect(n.tag).toBe('Provision:0x3e');
  });
});

describe('ActiveSync-Hilfsfunktionen', () => {
  it('Endpunkt-URL und IDs', () => {
    expect(endpointUrl('mail.example.org').toString()).toBe('https://mail.example.org/Microsoft-Server-ActiveSync');
    expect(endpointUrl('https://x.de/Microsoft-Server-ActiveSync?foo').toString()).toBe('https://x.de/Microsoft-Server-ActiveSync');
    expect(decodeItemId(encodeItemId('5', '5:12/3'))).toEqual({ folderId: '5', serverId: '5:12/3' });
    expect(parseAddresses('"Müller, Hans" <h@m.de>, x@y.de')).toEqual([
      { name: 'Müller, Hans', address: 'h@m.de' },
      { name: undefined, address: 'x@y.de' },
    ]);
  });
});

describe('Autodiscover', () => {
  it('liest die MobileSync-URL', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006">
    <Culture>de:de</Culture><User><DisplayName>Anna</DisplayName><EMailAddress>anna@example.org</EMailAddress></User>
    <Action><Settings>
      <Server><Type>CertEnroll</Type><Url>https://ca.example.org/x</Url></Server>
      <Server><Type>MobileSync</Type><Url>https://mail.example.org/Microsoft-Server-ActiveSync</Url><Name>https://mail.example.org/Microsoft-Server-ActiveSync</Name></Server>
    </Settings></Action>
  </Response>
</Autodiscover>`;
    expect(parseAutodiscoverXml(xml)).toBe('https://mail.example.org/Microsoft-Server-ActiveSync');
    expect(parseAutodiscoverXml('<Autodiscover><Response><Error/></Response></Autodiscover>')).toBeNull();
  });
});

describe('ActiveSync-Provider gegen Mock-Server', () => {
  let mock: MockEasServer;
  let store: EasStore;
  let p: EasProvider;

  beforeAll(async () => {
    mock = await new MockEasServer().start();
    // Postfach mit Anhang-Mail und 150 älteren Nachrichten (mehr als ein Sync-Fenster)
    for (let i = 0; i < 150; i++) {
      mock.deliver('1', { subject: `Alt ${i}`, date: new Date(Date.UTC(2025, 0, 1, 0, i)).toISOString(), read: i % 3 !== 0 });
    }
    mock.deliver('1', { subject: 'Mit Anhang', date: '2026-02-01T10:00:00.000Z', body: 'Siehe Anlage', attachment: { name: 'notiz.txt', content: 'Inhalt der Notiz' } });
    store = memoryStore('eas1');
    p = new EasProvider(account(mock.url), { password: 'geheim' }, store, log);
  });
  afterAll(async () => {
    await mock.stop();
  });

  it('meldet falsches Passwort verständlich', async () => {
    const bad = new EasProvider(account(mock.url), { password: 'falsch' }, memoryStore(), log);
    const err = await bad.verify().catch((e) => e);
    expect(mailServerError(err).code).toBe('mail_auth');
  });

  it('handelt Version aus und provisioniert nach HTTP 449', async () => {
    await p.verify();
    expect(await store.state()).toMatchObject({ protocolVersion: '16.1', policyKey: mock.policyKey });
    expect(mock.provisionCount).toBe(2);
  });

  it('listet nur Mail-Ordner mit Rollen und Hierarchie', async () => {
    const boxes = await p.listMailboxes();
    const by = new Map(boxes.map((b) => [b.name, b]));
    expect(by.get('Posteingang')?.role).toBe('inbox');
    expect(by.get('Entwürfe')?.role).toBe('drafts');
    expect(by.get('Gesendete Elemente')?.role).toBe('sent');
    expect(by.get('Gelöschte Elemente')?.role).toBe('trash');
    expect(by.get('Junk-E-Mail')?.role).toBe('junk');
    expect(by.get('Projekte')?.parentId).toBe('1');
    expect(by.has('Kalender')).toBe(false);
    expect(boxes[0].role).toBe('inbox');
  });

  it('synchronisiert in Fenstern und blättert aus dem Cache', async () => {
    const page1 = await p.listMessages('1', { offset: 0, limit: 50 });
    expect(page1.total).toBe(151);
    expect(page1.items[0]).toMatchObject({ subject: 'Mit Anhang', hasAttachments: true, seen: false });
    expect(page1.items[0].from[0]).toEqual({ name: 'Bernd Beispiel', address: 'bernd@example.org' });
    expect(page1.items[0].preview).toContain('Siehe Anlage');
    expect(page1.items[1].subject).toBe('Alt 149');
    expect(page1.hasMore).toBe(true);

    const last = await p.listMessages('1', { offset: 150, limit: 50 });
    expect(last.items.map((i) => i.subject)).toEqual(['Alt 0']);
    expect(last.hasMore).toBe(false);

    const unread = await p.listMessages('1', { offset: 0, limit: 500, unreadOnly: true });
    expect(unread.total).toBe(51);
    const found = await p.listMessages('1', { offset: 0, limit: 10, search: 'anhang' });
    expect(found.items.map((i) => i.subject)).toEqual(['Mit Anhang']);

    const counts = (await p.listMailboxes()).find((b) => b.id === '1');
    expect(counts).toMatchObject({ total: 151, unread: 51 });
  });

  it('liest MIME und Anhänge per ItemOperations', async () => {
    const id = (await p.listMessages('1', { offset: 0, limit: 1 })).items[0].id;
    const { summary, parsed } = await p.getMessage(id);
    expect(summary.subject).toBe('Mit Anhang');
    expect(parsed.text).toContain('Siehe Anlage');
    expect(parsed.attachments).toHaveLength(1);
    const att = await p.getAttachment(id, parsed.attachments[0].id);
    expect(att.filename).toBe('notiz.txt');
    expect(att.content.toString()).toBe('Inhalt der Notiz');
  });

  it('markiert Nachrichten ohne Echo vom Server', async () => {
    const [m] = (await p.listMessages('1', { offset: 0, limit: 1 })).items;
    await p.setFlags([m.id], { seen: true, flagged: true });
    const serverMsg = mock.messages.get(decodeItemId(m.id).serverId)!;
    expect(serverMsg).toMatchObject({ read: true, flagged: true });
    const again = (await p.listMessages('1', { offset: 0, limit: 1 })).items[0];
    expect(again).toMatchObject({ seen: true, flagged: true });

    await p.setFlags([m.id], { flagged: false });
    expect(serverMsg.flagged).toBe(false);

    await p.setFlags([m.id], { seen: false });
    expect(serverMsg.read).toBe(false);
    expect((await p.listMessages('1', { offset: 0, limit: 1 })).items[0]).toMatchObject({ id: m.id, seen: false });
    await p.setFlags([m.id], { seen: true });
  });

  it('übernimmt Änderungen, die auf dem Server passieren', async () => {
    const target = [...mock.messages.values()].find((m) => m.subject === 'Alt 0')!;
    target.read = true;
    target.flagged = true;
    mock.messages.delete([...mock.messages.values()].find((m) => m.subject === 'Alt 1')!.id);
    const list = await p.listMessages('1', { offset: 0, limit: 500 });
    expect(list.total).toBe(150);
    expect(list.items.find((i) => i.subject === 'Alt 0')).toMatchObject({ seen: true, flagged: true });
    expect(list.items.some((i) => i.subject === 'Alt 1')).toBe(false);
  });

  it('verschiebt per MoveItems und löscht in den Papierkorb bzw. endgültig', async () => {
    const list = await p.listMessages('1', { offset: 0, limit: 500 });
    const a = list.items.find((i) => i.subject === 'Alt 2')!;
    const b = list.items.find((i) => i.subject === 'Alt 3')!;
    await p.move([a.id], '7');
    expect(mock.inFolder('7').map((m) => m.subject)).toEqual(['Alt 2']);
    const proj = await p.listMessages('7', { offset: 0, limit: 10 });
    expect(proj.items.map((i) => i.subject)).toEqual(['Alt 2']);
    expect((await p.listMessages('1', { offset: 0, limit: 500 })).total).toBe(149);

    await p.delete([b.id]);
    expect(mock.inFolder('3').map((m) => m.subject)).toEqual(['Alt 3']);
    const trash = await p.listMessages('3', { offset: 0, limit: 10 });
    expect(trash.items.map((i) => i.subject)).toEqual(['Alt 3']);
    await p.delete([trash.items[0].id]);
    expect(mock.inFolder('3')).toHaveLength(0);
    expect((await p.listMessages('3', { offset: 0, limit: 10 })).total).toBe(0);
  });

  it('sendet per SendMail (mit Bcc) und antwortet per SmartReply', async () => {
    await p.send(outgoing());
    const sent = mock.sent.at(-1)!;
    expect(sent.cmd).toBe('SendMail');
    expect(sent.mime).toMatch(/^Bcc: geheim@example.org/m);
    expect(sent.mime).toContain('Subject: Test');
    expect(mock.inFolder('4').map((m) => m.subject)).toEqual(['Test']);

    const orig = (await p.listMessages('1', { offset: 0, limit: 1 })).items[0];
    await p.send(outgoing({ subject: 'Re: Mit Anhang', bcc: [] }), { replyToMessageId: orig.id });
    expect(mock.sent.at(-1)).toMatchObject({ cmd: 'SmartReply', source: { folder: '1', item: decodeItemId(orig.id).serverId } });
    expect((await p.listMessages('1', { offset: 0, limit: 1 })).items[0].answered).toBe(true);
  });

  it('verschickt Lesebestätigungen ohne Ablage und merkt sich $MDNSent lokal', async () => {
    const before = mock.inFolder('4').length;
    await p.sendRaw(Buffer.from('From: u@example.org\r\nTo: a@example.org\r\nSubject: Lesebestätigung\r\n\r\nx'), 'u@example.org', 'a@example.org');
    expect(mock.sent.at(-1)).toMatchObject({ cmd: 'SendMail' });
    expect(mock.inFolder('4')).toHaveLength(before);

    const orig = (await p.listMessages('1', { offset: 0, limit: 1 })).items[0];
    expect(orig.mdnSent).toBe(false);
    await p.markMdnSent(orig.id);
    expect((await p.listMessages('1', { offset: 0, limit: 1 })).items[0].mdnSent).toBe(true);
  });

  it('speichert Entwürfe ab EAS 16 und ersetzt sie', async () => {
    const id1 = await p.saveDraft(outgoing({ subject: 'Entwurf 1', attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('AAA') }] }));
    expect(mock.inFolder('2').map((m) => m.subject)).toEqual(['Entwurf 1']);
    expect(mock.inFolder('2')[0]).toMatchObject({ hasAttachment: true, bcc: 'geheim@example.org' });
    const id2 = await p.saveDraft(outgoing({ subject: 'Entwurf 2' }), id1);
    expect(mock.inFolder('2').map((m) => m.subject)).toEqual(['Entwurf 2']);
    const drafts = await p.listMessages('2', { offset: 0, limit: 10 });
    expect(drafts.items).toHaveLength(1);
    expect(drafts.items[0]).toMatchObject({ id: id2, subject: 'Entwurf 2', draft: true });

    await p.send(outgoing({ subject: 'Entwurf 2' }), { draftId: id2 });
    expect(mock.inFolder('2')).toHaveLength(0);
  });

  it('legt Ordner an, benennt um und löscht', async () => {
    await p.createMailbox('Rechnungen', null);
    let boxes = await p.listMailboxes();
    const r = boxes.find((b) => b.name === 'Rechnungen')!;
    expect(r).toBeDefined();
    await p.renameMailbox(r.id, 'Rechnungen 2026');
    expect(mock.folders.get(r.id)?.name).toBe('Rechnungen 2026');
    await expect(p.createMailbox('Rechnungen 2026', null)).rejects.toMatchObject({ statusCode: 409 });
    await p.deleteMailbox(r.id);
    boxes = await p.listMailboxes();
    expect(boxes.some((b) => b.id === r.id)).toBe(false);
    await expect(p.deleteMailbox('1')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('erholt sich von ungültigen SyncKeys', async () => {
    mock.forgetSyncStates();
    mock.deliver('1', { subject: 'Nach Reset', date: '2026-03-01T00:00:00.000Z' });
    const list = await p.listMessages('1', { offset: 0, limit: 5 });
    expect(list.items[0].subject).toBe('Nach Reset');
    expect(list.hasMore).toBe(true);
    // beim Blättern wird der Rest nachgeladen
    const rest = await p.listMessages('1', { offset: 140, limit: 50 });
    expect(rest.total).toBe(149);
    expect(rest.hasMore).toBe(false);
  });

  it('meldet neue Mails per Ping', async () => {
    const events: ProviderEvent[] = [];
    const watcher = new EasProvider(account(mock.url), { password: 'geheim' }, store, log);
    const stop = watcher.watch((e) => events.push(e));
    try {
      await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'ok'));
      await new Promise((r) => setTimeout(r, 200));
      mock.deliver('1', { subject: 'Ganz neu', date: '2026-04-01T00:00:00.000Z' });
      await waitFor(() => events.some((e) => e.type === 'new')).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(events)} ${mock.commands.slice(-8).join(',')}`);
      });
      const ev = events.find((e) => e.type === 'new') as Extract<ProviderEvent, { type: 'new' }>;
      expect(ev.mailboxId).toBe('1');
      expect(ev.summary?.subject).toBe('Ganz neu');

      // Änderung in einem anderen überwachten Ordner → changed
      await p.listMessages('7', { offset: 0, limit: 1 });
      await new Promise((r) => setTimeout(r, 1700)); // nächster Ping-Zyklus enthält Ordner 7
      mock.deliver('7', { subject: 'Projekt-Update' });
      await waitFor(() => events.some((e) => e.type === 'changed' && e.mailboxId === '7'));
    } finally {
      stop();
    }
  }, 15_000);
});

describe.each(['Arbeitsspeicher', 'Datenbank'])('ActiveSync: Server-IDs nur je Ordner eindeutig (%s)', (kind) => {
  let mock: MockEasServer;
  let p: EasProvider;

  beforeAll(async () => {
    mock = await new MockEasServer({ idsPerFolder: true }).start();
    for (let i = 0; i < 250; i++) mock.deliver('1', { subject: `Ein ${i}`, from: `${i % 2 ? 'berta' : 'anton'}@example.org`, date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() });
    for (let i = 0; i < 120; i++) mock.deliver('4', { subject: `Aus ${i}`, date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), read: true });
    let store: EasStore = memoryStore('eas-ids');
    if (kind === 'Datenbank') {
      const { openDb } = await import('../src/db/index.js');
      const { PrismaEasStore } = await import('../src/mail/eas/store.js');
      const db = openDb(':memory:');
      const user = await db.user.create({ data: { id: 'u-ids', username: 'ids', passwordHash: 'x' } });
      const acc = await db.account.create({ data: { id: 'a-ids', userId: user.id, name: 'x', email: 'anna@example.org', protocol: 'eas', config: '{}', secret: 'x' } });
      store = new PrismaEasStore(db, acc.id);
    }
    p = new EasProvider({ ...account(mock.url), id: `eas-ids-${kind}` }, { password: 'geheim' }, store, log);
  });
  afterAll(() => mock.stop());

  const subjects = async (folder: string, extra = {}) => (await p.listMessages(folder, { offset: 0, limit: 500, ...extra })).items.map((i) => i.subject);
  const find = async (folder: string, subject: string) => (await p.listMessages(folder, { offset: 0, limit: 500 })).items.find((i) => i.subject === subject)!;

  it('andere Ordner verdrängen keine Mails aus dem Posteingang', async () => {
    expect(await subjects('1')).toHaveLength(250);
    expect(await subjects('4')).toHaveLength(120);
    const inbox = await subjects('1');
    expect(inbox).toHaveLength(250);
    expect(inbox.at(-1)).toBe('Ein 0');
    // Sortierung nach Absender lädt die Seite über die IDs nach
    expect(await subjects('1', { sort: { field: 'from', dir: 'asc' } })).toHaveLength(250);
  });

  it('Lesen, Markieren, Verschieben und Löschen treffen nur den eigenen Ordner', async () => {
    const [ein, aus] = [await find('1', 'Ein 5'), await find('4', 'Aus 5')];
    expect(decodeItemId(ein.id).serverId).toBe(decodeItemId(aus.id).serverId);
    expect((await p.getMessage(ein.id)).summary.subject).toBe('Ein 5');
    expect((await p.getMessage(aus.id)).summary.subject).toBe('Aus 5');

    await p.setFlags([ein.id], { flagged: true });
    expect(await find('1', 'Ein 5')).toMatchObject({ flagged: true });
    expect(await find('4', 'Aus 5')).toMatchObject({ flagged: false });

    await p.markMdnSent(ein.id);
    expect((await find('1', 'Ein 5')).mdnSent).toBe(true);
    expect((await find('4', 'Aus 5')).mdnSent).toBe(false);

    await p.delete([(await find('4', 'Aus 6')).id], true);
    expect(await subjects('4')).not.toContain('Aus 6');
    expect(await subjects('1')).toContain('Ein 6');

    // gleiche ID aus zwei Ordnern in einem Rutsch
    await p.move([ein.id, aus.id], '7');
    expect((await subjects('7')).sort()).toEqual(['Aus 5', 'Ein 5']);
    expect(await subjects('1')).toHaveLength(249);
    expect(await subjects('4')).toHaveLength(118);
  });

  it('Suchtreffer des Servers werden nicht mit anderen Ordnern verwechselt', async () => {
    mock.deliver('1', { subject: 'Volltext', body: `${'x '.repeat(300)}Nadel` });
    await p.listMessages('1', { offset: 0, limit: 1 });
    const r = await p.searchMessages({ search: 'nadel', offset: 0, limit: 50 });
    expect(r.items.map((i) => i.subject)).toEqual(['Volltext']);
  });
});

describe('ActiveSync: Abgleich bricht mittendrin ab', () => {
  it('liefert den Cache, meldet den Fehler und macht danach weiter', async () => {
    const mock = await new MockEasServer().start();
    try {
      for (let i = 0; i < 400; i++) mock.deliver('1', { subject: `M ${i}`, date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() });
      mock.syncFailsAfter = 200;
      const p = new EasProvider({ ...account(mock.url), id: 'eas-abbruch' }, { password: 'geheim' }, memoryStore(), log);
      expect((await p.listMessages('1', { offset: 0, limit: 50 })).items).toHaveLength(50);

      const cached = await p.listMessages('1', { offset: 150, limit: 50 });
      expect(cached.items.at(-1)?.subject).toBe('M 200');
      expect(cached).toMatchObject({ hasMore: true, syncError: expect.stringContaining('Status 5') });
      await expect(p.listMessages('1', { offset: 200, limit: 50 })).rejects.toThrow(/Status 5/);

      mock.syncFailsAfter = Infinity;
      const rest = await p.listMessages('1', { offset: 200, limit: 200 });
      expect(rest.items.at(-1)?.subject).toBe('M 0');
      expect(rest.hasMore).toBe(false);
      expect(rest.syncError).toBeUndefined();
    } finally {
      await mock.stop();
    }
  });
});

describe('ActiveSync 14.1', () => {
  it('nutzt 14.1 und lehnt Entwürfe ab', async () => {
    const mock = await new MockEasServer({ versions: '12.1,14.0,14.1' }).start();
    try {
      const store = memoryStore();
      const p = new EasProvider(account(mock.url), { password: 'geheim' }, store, log);
      await p.verify();
      expect((await store.state()).protocolVersion).toBe('14.1');
      await expect(p.saveDraft(outgoing())).rejects.toMatchObject({ statusCode: 400 });
      await p.send(outgoing());
      expect(mock.sent).toHaveLength(1);
    } finally {
      await mock.stop();
    }
  });

  it('lehnt zu alte Server ab', async () => {
    const mock = await new MockEasServer({ versions: '2.5,12.0,12.1' }).start();
    try {
      const p = new EasProvider(account(mock.url), { password: 'geheim' }, memoryStore(), log);
      await expect(p.verify()).rejects.toThrow(/14\.0/);
    } finally {
      await mock.stop();
    }
  });
});

async function waitFor(cond: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('Zeitüberschreitung beim Warten');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('ActiveSync mit Postwerk-Datenbank', () => {
  it('speichert Zustand dauerhaft und leitet die Fähigkeiten ab', async () => {
    const { openDb } = await import('../src/db/index.js');
    const { SecretBox } = await import('../src/lib/crypto.js');
    const { AccountService } = await import('../src/services/accounts.js');
    const { UserService } = await import('../src/services/users.js');
    const { createProvider } = await import('../src/mail/manager.js');
    const db = openDb(':memory:');
    const accounts = new AccountService(db, new SecretBox('test-secret-0123456789-abcdefghij'));
    const uid = (await new UserService(db).create({ username: 'anna', password: 'geheim123' })).id;
    const mock = await new MockEasServer().start();
    try {
      mock.deliver('1', { subject: 'Hallo DB' });
      const created = await accounts.create(
        uid,
        { protocol: 'eas', name: 'Exchange', email: 'anna@example.org', config: { serverUrl: mock.url, username: 'anna', authType: 'basic', deviceId: 'PWdb01' }, password: 'geheim' },
        { password: 'geheim' },
      );
      expect((await accounts.list(uid))[0].capabilities).toEqual({ drafts: false, folders: true, dsn: false });

      // Verbindungstest hinterlässt nichts in der Datenbank
      const record = await accounts.getRecord(uid, created.id);
      await createProvider(record, { password: 'geheim' }, log, { ephemeral: true, db }).verify();
      expect(await db.easState.findUnique({ where: { accountId: created.id } })).toBeNull();

      const p = createProvider(record, { password: 'geheim' }, log, { db });
      const list = await p.listMessages('1', { offset: 0, limit: 10 });
      expect(list.items.map((i) => i.subject)).toEqual(['Hallo DB']);
      expect((await accounts.list(uid))[0].capabilities.drafts).toBe(true);
      expect(await db.easItem.count({ where: { accountId: created.id } })).toBe(1);

      // Sortierung im Datenbank-Cache
      mock.deliver('1', { subject: 'apfel', from: '"Zora Zett" <zora@example.org>', date: '2026-12-01T10:00:00Z' });
      mock.deliver('1', { subject: 'Birne', from: 'ärger@example.org', date: '2026-12-02T10:00:00Z' });
      await p.listMessages('1', { offset: 0, limit: 10 });
      const sorted = async (sort: NonNullable<Parameters<typeof p.listMessages>[1]['sort']>, offset = 0, limit = 10) =>
        (await p.listMessages('1', { offset, limit, sort })).items.map((i) => i.subject);
      expect(await sorted({ field: 'subject', dir: 'asc' })).toEqual(['apfel', 'Birne', 'Hallo DB']);
      expect(await sorted({ field: 'subject', dir: 'asc' }, 1, 1)).toEqual(['Birne']);
      expect(await sorted({ field: 'from', dir: 'asc' })).toEqual(['Birne', 'Hallo DB', 'apfel']);
      expect(await sorted({ field: 'date', dir: 'asc' })).toEqual(['apfel', 'Birne', 'Hallo DB']);
      expect((await p.listMessages('1', { offset: 0, limit: 10, sort: { field: 'size', dir: 'desc' } })).total).toBe(3);

      // neue Instanz nutzt den Cache und den PolicyKey weiter
      const before = mock.provisionCount;
      const p2 = createProvider(record, { password: 'geheim' }, log, { db });
      expect((await p2.listMessages('1', { offset: 0, limit: 10 })).total).toBe(3);
      expect(mock.provisionCount).toBe(before);

      // Postfach löschen räumt den Cache mit auf (ON DELETE CASCADE)
      await accounts.delete(uid, created.id);
      expect(await db.easItem.count()).toBe(0);
    } finally {
      await mock.stop();
    }
  });
});

describe('ActiveSync über die HTTP-API', () => {
  it('Postfach anlegen, Ordner, Liste, Lesen, Flags, Senden, Entwurf, Löschen', async () => {
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    const mock = await new MockEasServer().start();
    const { app } = await buildApp(openDb(':memory:'), { logger: false });
    try {
      mock.deliver('1', { subject: 'Willkommen', body: 'Hallo aus Exchange', attachment: { name: 'a.txt', content: 'AAA' } });
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'admin', password: 'geheim123' } });
      const cookie = String(setup.headers['set-cookie']).split(';')[0];
      const csrf = JSON.parse(setup.body).csrfToken;
      const req = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
        const res = await app.inject({ method, url, payload: payload as never, headers: { cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}) } });
        return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
      };
      const input = (password: string) => ({
        protocol: 'eas',
        name: 'Exchange',
        email: 'anna@example.org',
        config: { serverUrl: mock.url, username: 'anna', authType: 'basic' },
        password,
      });

      const bad = await req('POST', '/api/accounts', input('falsch'));
      expect(bad.status).toBe(502);
      const created = await req('POST', '/api/accounts', input('geheim'));
      expect(created.status).toBe(200);
      const id = created.body.id;
      expect(created.body.config.deviceId).toMatch(/^PW[0-9A-F]{20}$/);
      expect(created.body.config.password).toBeUndefined();
      // Farbe wird beim Anlegen automatisch vergeben und lässt sich ohne Verbindungstest ändern
      expect(created.body.color).toMatch(/^#[0-9A-F]{6}$/);
      expect((await req('PATCH', `/api/accounts/${id}/color`, { color: 'red' })).status).toBe(400);
      expect((await req('PATCH', `/api/accounts/${id}/color`, { color: '#ff8800' })).body.color).toBe('#ff8800');
      expect((await req('GET', '/api/accounts')).body[0].color).toBe('#ff8800');

      const boxes = await req('GET', `/api/accounts/${id}/mailboxes`);
      expect(boxes.body.map((b: { role: string | null }) => b.role)).toContain('inbox');
      const list = await req('GET', `/api/accounts/${id}/messages?mailbox=1&offset=0&limit=50`);
      expect(list.body.items[0]).toMatchObject({ subject: 'Willkommen', hasAttachments: true });
      const msgId = list.body.items[0].id;
      // Fähigkeiten nach dem ersten Abgleich: EAS 16.1 → Entwürfe möglich
      const accs = await req('GET', '/api/accounts');
      expect(accs.body[0]).toMatchObject({ protocol: 'eas', capabilities: { drafts: true } });

      const msg = await req('GET', `/api/accounts/${id}/messages/${encodeURIComponent(msgId)}`);
      expect(msg.body.text).toContain('Hallo aus Exchange');
      const att = await app.inject({ method: 'GET', url: `/api/accounts/${id}/messages/${encodeURIComponent(msgId)}/attachments/${msg.body.attachments[0].id}`, headers: { cookie } });
      expect(att.body).toBe('AAA');

      // Header-Ansicht: roher Block + Gruppen + Analyse
      const hdr = await req('GET', `/api/accounts/${id}/messages/${encodeURIComponent(msgId)}/headers`);
      expect(hdr.status).toBe(200);
      expect(hdr.body.raw).toMatch(/^Subject: Willkommen/im);
      expect(hdr.body.raw).not.toContain('Hallo aus Exchange');
      expect(hdr.body.headers.some((h: { name: string }) => h.name === 'Subject')).toBe(true);
      expect(['ok', 'suspicious', 'spam']).toContain(hdr.body.verdict);

      expect((await req('POST', `/api/accounts/${id}/messages/flags`, { ids: [msgId], seen: true })).status).toBe(200);
      expect(mock.inFolder('1')[0].read).toBe(true);

      const send = await req('POST', `/api/accounts/${id}/send`, { to: [{ address: 'bernd@example.org' }], subject: 'Über die API', html: '<p>Hi</p>', replyToMessageId: msgId });
      expect(send.status).toBe(200);
      expect(mock.sent.at(-1)?.cmd).toBe('SmartReply');
      expect(mock.sent.at(-1)?.mime).not.toMatch(/^Reply-To:/im);

      // Antworten an: Vorgabe der Identität, pro Mail überschreibbar oder abschaltbar
      const ident = accs.body[0].identities[0];
      const saved = await req('PUT', `/api/accounts/${id}/identities/${ident.id}`, { name: ident.name, email: ident.email, replyTo: [{ name: 'Team', address: 'team@example.org' }] });
      expect(saved.body.replyTo).toEqual([{ name: 'Team', address: 'team@example.org' }]);
      expect((await req('GET', '/api/accounts')).body[0].identities[0].replyTo).toEqual([{ name: 'Team', address: 'team@example.org' }]);
      const mail = { to: [{ address: 'bernd@example.org' }], subject: 'Reply-To', html: '<p>Hi</p>', identityId: ident.id };
      expect((await req('POST', `/api/accounts/${id}/send`, mail)).status).toBe(200);
      expect(mock.sent.at(-1)?.mime).toMatch(/^Reply-To: Team <team@example\.org>/im);
      expect((await req('POST', `/api/accounts/${id}/send`, { ...mail, replyTo: [{ address: 'anders@example.org' }] })).status).toBe(200);
      expect(mock.sent.at(-1)?.mime).toMatch(/^Reply-To: anders@example\.org/im);
      expect((await req('POST', `/api/accounts/${id}/send`, { ...mail, replyTo: [] })).status).toBe(200);
      expect(mock.sent.at(-1)?.mime).not.toMatch(/^Reply-To:/im);
      await req('PUT', `/api/accounts/${id}/identities/${ident.id}`, { name: ident.name, email: ident.email, isDefault: true });

      const draft = await req('POST', `/api/accounts/${id}/drafts`, { to: [], subject: 'Entwurf', html: '<p>…</p>' });
      expect(draft.status).toBe(200);
      expect(mock.inFolder('2').map((m) => m.subject)).toEqual(['Entwurf']);
      expect(draft.body.warning).toBeUndefined();

      // Bestehenden Entwurf mit Anhang wieder öffnen und mehrfach speichern: Das Original bleibt
      // bis zum Senden liegen, die Anhänge werden jedes Mal aus ihm übernommen
      const withAtt = await req('POST', `/api/accounts/${id}/drafts`, {
        subject: 'Mit Anhang',
        html: '<p>v1</p>',
        forwardAttachments: { messageId: msgId, attachmentIds: [msg.body.attachments[0].id] },
      });
      expect(withAtt.status).toBe(200);
      const original = withAtt.body.id as string;
      const opened = await req('GET', `/api/accounts/${id}/messages/${encodeURIComponent(original)}`);
      expect(opened.body.attachments).toHaveLength(1);
      const reopen = { subject: 'Mit Anhang', forwardAttachments: { messageId: original, attachmentIds: [opened.body.attachments[0].id] } };
      const copy1 = await req('POST', `/api/accounts/${id}/drafts`, { ...reopen, html: '<p>v2</p>' });
      expect(copy1.status).toBe(200);
      const copy2 = await req('POST', `/api/accounts/${id}/drafts`, { ...reopen, html: '<p>v3</p>', draftId: copy1.body.id });
      expect(copy2.status).toBe(200);
      expect(copy2.body.warning).toBeUndefined();
      expect(mock.inFolder('2').filter((m) => m.subject === 'Mit Anhang')).toHaveLength(2); // Original + neueste Kopie
      expect(mock.inFolder('2').every((m) => m.hasAttachment || m.subject !== 'Mit Anhang')).toBe(true);
      const sent = await req('POST', `/api/accounts/${id}/send`, { ...reopen, to: [{ address: 'bernd@example.org' }], html: '<p>v3</p>', draftId: copy2.body.id });
      expect(sent.status).toBe(200);
      expect((await req('POST', `/api/accounts/${id}/messages/delete`, { ids: [original], permanent: true })).status).toBe(200);
      expect(mock.inFolder('2').filter((m) => m.subject === 'Mit Anhang')).toHaveLength(0);

      // Eingebettetes Bild aus einer vorhandenen Nachricht wird als CID-Anhang übernommen,
      // Bilder über den Proxy bekommen wieder ihre Original-Adresse
      const imgUrl = `/api/accounts/${id}/messages/${encodeURIComponent(msgId)}/attachments/${msg.body.attachments[0].id}`;
      const inline = await req('POST', `/api/accounts/${id}/drafts`, {
        subject: 'Mit Bild',
        html: `<p><img src="${imgUrl}"><img src="/api/proxy/image?url=${encodeURIComponent('https://example.org/a.png?x=1&y=2')}"></p>`,
      });
      expect(inline.status).toBe(200);
      const stored = mock.inFolder('2').find((m) => m.subject === 'Mit Bild')!;
      expect(stored.hasAttachment).toBe(true);
      expect(stored.mime).toMatch(/src=3D"cid:img1\.|src="cid:img1\./);
      expect(stored.mime).not.toContain('/api/accounts/');
      expect(stored.mime).toMatch(/https:\/\/example\.org\/a\.png\?x=3D1&(amp;)?y=3D2|https:\/\/example\.org\/a\.png\?x=1&(amp;)?y=2/);
      const badImg = await req('POST', `/api/accounts/${id}/drafts`, { subject: 'Kaputt', html: `<img src="/api/accounts/${id}/messages/${encodeURIComponent(msgId)}/attachments/99">` });
      expect(badImg.status).toBeGreaterThanOrEqual(400);
      expect(badImg.body.error).toMatch(/^Ein eingebettetes Bild konnte nicht übernommen werden: /);

      // Vorversion nicht löschbar → gespeichert, aber mit Warnung
      const warn = await req('POST', `/api/accounts/${id}/drafts`, { subject: 'Warnung', html: '<p>x</p>', draftId: 'kaputt' });
      expect(warn.status).toBe(200);
      expect(warn.body.id).toBeTruthy();
      expect(warn.body.warning).toMatch(/vorherige Version konnte nicht gelöscht werden/);

      // Zu großer Text: verständliche Meldung statt zod-Rohtext
      const huge = await req('POST', `/api/accounts/${id}/drafts`, { subject: 'Groß', html: 'x'.repeat(10_000_001) });
      expect(huge.status).toBe(400);
      expect(huge.body.error).toContain('Der Text ist zu groß');

      expect((await req('POST', `/api/accounts/${id}/messages/delete`, { ids: [msgId] })).status).toBe(200);
      expect(mock.inFolder('3')).toHaveLength(1);

      // Konto löschen räumt den Cache auf
      expect((await req('DELETE', `/api/accounts/${id}`)).status).toBe(200);
    } finally {
      await app.close();
      await mock.stop();
    }
  });
});
