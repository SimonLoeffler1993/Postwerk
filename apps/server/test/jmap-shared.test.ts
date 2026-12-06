import { describe, expect, it } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { JmapProvider, groupIds, joinId, splitId } from '../src/mail/jmap/provider.js';
import type { AccountRecord } from '../src/mail/provider.js';

/** Session mit eigenem Konto A1 und einem freigegebenen Konto S2 (z.B. Team-Ordner) */
const SESSION = {
  apiUrl: '/jmap/api',
  downloadUrl: '/jmap/download/{accountId}/{blobId}/{name}?type={type}',
  uploadUrl: '/jmap/upload/{accountId}/',
  eventSourceUrl: '/jmap/eventsource',
  username: 'u@example.org',
  state: 's1',
  capabilities: { 'urn:ietf:params:jmap:core': {}, 'urn:ietf:params:jmap:mail': {} },
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A1' },
  accounts: {
    A1: { name: 'u@example.org', isPersonal: true, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
    S2: { name: 'Vertrieb', isPersonal: false, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
    C3: { name: 'Nur Kalender', isPersonal: false, accountCapabilities: { 'urn:ietf:params:jmap:calendars': {} } },
  },
};

type Call = [string, Record<string, any>];

function setup() {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/.well-known/jmap')) return new Response(JSON.stringify(SESSION), { status: 200 });
    if (url.includes('/jmap/download/')) return new Response(`Subject: Hallo\r\nFrom: a@b.de\r\n\r\nText ${url}`, { status: 200 });
    const body = JSON.parse(String(init?.body));
    const responses = body.methodCalls.map(([name, args, id]: [string, Record<string, any>, string]) => {
      calls.push([name, args]);
      return [name, answer(name, args), id];
    });
    return new Response(JSON.stringify({ methodResponses: responses, sessionState: 's1' }), { status: 200 });
  }) as typeof fetch;

  const answer = (name: string, args: Record<string, any>): Record<string, any> => {
    if (name === 'Mailbox/get') {
      if (args.accountId === 'A1') {
        return {
          state: 'm',
          list: [
            { id: 'in1', name: 'Inbox', parentId: null, role: 'inbox', sortOrder: 0, totalEmails: 3, unreadEmails: 1 },
            { id: 'tr1', name: 'Trash', parentId: null, role: 'trash', sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
          ],
        };
      }
      return {
        state: 'm',
        list: [
          { id: 'in2', name: 'Inbox', parentId: null, role: 'inbox', sortOrder: 0, totalEmails: 5, unreadEmails: 2, myRights: { mayAddItems: true, mayRemoveItems: true } },
          { id: 'ro2', name: 'Archiv', parentId: 'in2', role: null, sortOrder: 0, totalEmails: 1, unreadEmails: 0, myRights: { mayAddItems: false, mayRemoveItems: false } },
          { id: 'tr2', name: 'Trash', parentId: null, role: 'trash', sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
        ],
      };
    }
    if (name === 'Email/query') return { ids: ['e1'], total: 1, position: 0 };
    if (name === 'Email/get') {
      return {
        state: 'e',
        list: (args.ids ?? ['e1']).map((id: string) => ({
          id,
          blobId: `b-${id}`,
          mailboxIds: { [args.accountId === 'A1' ? 'in1' : 'in2']: true },
          keywords: {},
          from: [{ name: 'A', email: 'a@b.de' }],
          subject: 'Hallo',
          receivedAt: '2026-01-01T00:00:00Z',
        })),
      };
    }
    if (name === 'Email/copy') return { created: { c0: { id: 'new' } } };
    return { updated: {}, destroyed: [] };
  };

  const log = { warn() {}, debug() {}, info() {}, error() {} } as unknown as FastifyBaseLogger;
  const account: AccountRecord = {
    id: 'acc',
    userId: 'u',
    name: 'Test',
    email: 'u@example.org',
    protocol: 'jmap',
    config: { sessionUrl: 'https://mail.example.org/.well-known/jmap', username: 'u', authType: 'basic' },
    color: '',
    sortOrder: 0,
  };
  return { p: new JmapProvider(account, { password: 'x' }, log, fetchImpl), calls };
}

describe('JMAP: ID-Kodierung freigegebener Konten', () => {
  it('eigene IDs bleiben, fremde werden präfixiert', () => {
    expect(joinId('A1', 'A1', 'x')).toBe('x');
    expect(joinId('A1', 'S2', 'x')).toBe('~S2~x');
    expect(splitId('A1', '~S2~x')).toEqual({ accountId: 'S2', id: 'x' });
    expect(splitId('A1', 'x')).toEqual({ accountId: 'A1', id: 'x' });
    expect(splitId('A1', '~S2~')).toEqual({ accountId: 'S2', id: '' });
    expect([...groupIds('A1', ['a', '~S2~b', '~S2~c'])]).toEqual([
      ['A1', ['a']],
      ['S2', ['b', 'c']],
    ]);
  });
});

describe('JMAP-Provider mit freigegebenem Konto', () => {
  it('listet Ordner beider Konten, freigegebene unter eigener Wurzel', async () => {
    const { p } = setup();
    const boxes = await p.listMailboxes();
    const byId = new Map(boxes.map((b) => [b.id, b]));
    expect(byId.get('in1')).toMatchObject({ role: 'inbox' });
    expect(byId.get('in1')?.shared).toBeUndefined();
    expect(byId.get('~S2~')).toMatchObject({ name: 'Vertrieb', parentId: null, noSelect: true, shared: { kind: 'account' } });
    // freigegebener Posteingang ist kein Spezialordner
    expect(byId.get('~S2~in2')).toMatchObject({ role: null, parentId: '~S2~', unread: 2 });
    expect(byId.get('~S2~ro2')).toMatchObject({ parentId: '~S2~in2', readOnly: true });
    // Konto ohne Mail-Fähigkeit wird ignoriert
    expect(boxes.some((b) => b.id.includes('C3'))).toBe(false);
    expect(boxes.filter((b) => b.role === 'inbox')).toHaveLength(1);
  });

  it('liest Nachrichten im freigegebenen Konto mit präfixierten IDs', async () => {
    const { p, calls } = setup();
    const list = await p.listMessages('~S2~in2', { offset: 0, limit: 10 });
    expect(list.items[0].id).toBe('~S2~e1');
    const q = calls.find(([n]) => n === 'Email/query')!;
    expect(q[1]).toMatchObject({ accountId: 'S2', filter: { inMailbox: 'in2' } });

    const msg = await p.getMessage('~S2~e1');
    expect(msg.summary.id).toBe('~S2~e1');
    expect(msg.parsed.text).toContain('/jmap/download/S2/b-e1/');
  });

  it('setzt Flags je Konto und verschiebt kontoübergreifend per Email/copy', async () => {
    const { p, calls } = setup();
    await p.setFlags(['e9', '~S2~e1'], { seen: true });
    const sets = calls.filter(([n]) => n === 'Email/set');
    expect(sets.map(([, a]) => a.accountId)).toEqual(['A1', 'S2']);
    expect(sets[1][1].update).toEqual({ e1: { 'keywords/$seen': true } });

    calls.length = 0;
    await p.move(['~S2~e1'], 'in1');
    const copy = calls.find(([n]) => n === 'Email/copy')!;
    expect(copy[1]).toMatchObject({ fromAccountId: 'S2', accountId: 'A1', onSuccessDestroyOriginal: true });
    expect(copy[1].create.c0).toEqual({ id: 'e1', mailboxIds: { in1: true } });

    calls.length = 0;
    await p.move(['~S2~e1'], '~S2~ro2');
    expect(calls.find(([n]) => n === 'Email/set')![1]).toMatchObject({ accountId: 'S2', update: { e1: { mailboxIds: { ro2: true } } } });
  });

  it('löscht in den Papierkorb des jeweiligen Kontos', async () => {
    const { p, calls } = setup();
    await p.listMailboxes();
    calls.length = 0;
    await p.delete(['~S2~e1']);
    const set = calls.find(([n]) => n === 'Email/set')!;
    expect(set[1]).toMatchObject({ accountId: 'S2', update: { e1: { mailboxIds: { tr2: true } } } });
  });
});
