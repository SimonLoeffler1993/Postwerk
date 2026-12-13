import { describe, expect, it } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { JmapClient } from '../src/mail/jmap/client.js';
import { JmapProvider } from '../src/mail/jmap/provider.js';
import type { AccountRecord } from '../src/mail/provider.js';

const SESSION = {
  apiUrl: '/jmap/api',
  downloadUrl: '/jmap/download/{accountId}/{blobId}/{name}?type={type}',
  uploadUrl: '/jmap/upload/{accountId}/',
  eventSourceUrl: '/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}',
  username: 'u@example.org',
  state: 's1',
  capabilities: { 'urn:ietf:params:jmap:core': {}, 'urn:ietf:params:jmap:mail': {}, 'urn:ietf:params:jmap:submission': {} },
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A1' },
  accounts: { A1: { name: 'u', isPersonal: true, accountCapabilities: {} } },
};

type Handler = (method: string, args: Record<string, any>) => Record<string, any>;

function mockFetch(handler: Handler, calls: { url: string; body?: any; auth?: string }[] = [], session: object = SESSION) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, body, auth: headers.Authorization });
    if (url.endsWith('/.well-known/jmap')) {
      return new Response(JSON.stringify(session), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/jmap/api')) {
      const responses = body.methodCalls.map(([name, args, id]: [string, any, string]) => [name, handler(name, args), id]);
      return new Response(JSON.stringify({ methodResponses: responses, sessionState: 's1' }), { status: 200 });
    }
    if (url.includes('/jmap/upload/')) {
      return new Response(JSON.stringify({ blobId: 'b1', type: 'message/rfc822', size: 1 }), { status: 200 });
    }
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
}

const log = { warn() {}, debug() {}, info() {}, error() {} } as unknown as FastifyBaseLogger;
const account: AccountRecord = {
  id: 'acc',
  userId: 'u',
  name: 'Test',
  email: 'u@example.org',
  protocol: 'jmap',
  config: { sessionUrl: 'https://mail.example.org/.well-known/jmap', username: 'u@example.org', authType: 'basic' },
  color: '',
  sortOrder: 0,
};

describe('JmapClient', () => {
  it('löst relative URLs auf und sendet Basic-Auth', async () => {
    const calls: { url: string; auth?: string }[] = [];
    const c = new JmapClient(
      'https://mail.example.org/.well-known/jmap',
      { type: 'basic', username: 'u', password: 'p' },
      mockFetch(() => ({}), calls),
    );
    const s = await c.getSession();
    expect(s.apiUrl).toBe('https://mail.example.org/jmap/api');
    expect(s.uploadUrl).toBe('https://mail.example.org/jmap/upload/{accountId}/');
    expect(calls[0].auth).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
    expect(await c.accountId()).toBe('A1');
  });

  it('wirft bei Methodenfehlern', async () => {
    const c = new JmapClient(
      'https://x/.well-known/jmap',
      { type: 'bearer', token: 't' },
      (async (input: RequestInfo | URL) => {
        if (String(input).endsWith('well-known/jmap')) return new Response(JSON.stringify(SESSION));
        return new Response(JSON.stringify({ methodResponses: [['error', { type: 'invalidArguments' }, 'a']] }));
      }) as typeof fetch,
    );
    await expect(c.call([['Mailbox/get', {}, 'a']])).rejects.toThrow(/invalidArguments/);
  });
});

describe('JmapProvider', () => {
  it('listet Ordner mit Rollen und sortiert den Posteingang zuerst', async () => {
    const p = new JmapProvider(
      account,
      { password: 'p' },
      log,
      mockFetch((name) => {
        expect(name).toBe('Mailbox/get');
        return {
          list: [
            { id: 'm2', name: 'Projekte', parentId: null, role: null, sortOrder: 0, totalEmails: 3, unreadEmails: 1 },
            { id: 'm3', name: 'Sent', parentId: null, role: 'sent', sortOrder: 0, totalEmails: 1, unreadEmails: 0 },
            { id: 'm1', name: 'Inbox', parentId: null, role: 'inbox', sortOrder: 0, totalEmails: 10, unreadEmails: 2 },
          ],
        };
      }),
    );
    const list = await p.listMailboxes();
    expect(list.map((m) => m.id)).toEqual(['m1', 'm3', 'm2']);
    expect(list[0]).toMatchObject({ role: 'inbox', unread: 2, total: 10 });
  });

  it('fragt Nachrichten mit Filter und Rückverweis ab', async () => {
    const calls: { url: string; body?: any }[] = [];
    const p = new JmapProvider(
      account,
      { password: 'p' },
      log,
      mockFetch((name, args) => {
        if (name === 'Email/query') {
          expect(args.filter).toEqual({
            operator: 'AND',
            conditions: [{ inMailbox: 'm1' }, { text: 'rechnung' }, { notKeyword: '$seen' }],
          });
          return { ids: ['e2', 'e1'], total: 2, position: 0 };
        }
        if (name === 'Email/get') {
          expect(args['#ids']).toEqual({ resultOf: 'q', name: 'Email/query', path: '/ids' });
          return {
            list: [
              { id: 'e1', blobId: 'b1', mailboxIds: { m1: true }, keywords: { $seen: true }, subject: 'Eins', receivedAt: '2026-01-01T10:00:00Z', from: [{ name: 'A', email: 'a@x.de' }] },
              { id: 'e2', blobId: 'b2', mailboxIds: { m1: true }, keywords: { $flagged: true }, subject: 'Zwei', receivedAt: '2026-01-02T10:00:00Z', hasAttachment: true },
            ],
          };
        }
        throw new Error(name);
      }, calls),
    );
    const res = await p.listMessages('m1', { offset: 0, limit: 50, search: 'rechnung', unreadOnly: true });
    expect(res.total).toBe(2);
    expect(res.items.map((i) => i.id)).toEqual(['e2', 'e1']);
    expect(res.items[0]).toMatchObject({ flagged: true, seen: false, hasAttachments: true, subject: 'Zwei' });
    expect(res.items[1].from[0]).toEqual({ name: 'A', address: 'a@x.de' });
  });

  it('sucht im ganzen Konto ohne Papierkorb und Spam', async () => {
    const filters: unknown[] = [];
    const p = new JmapProvider(
      account,
      { password: 'p' },
      log,
      mockFetch((name, args) => {
        if (name === 'Mailbox/get') return { list: [{ id: 'I', name: 'Inbox', role: 'inbox' }, { id: 'T', name: 'Trash', role: 'trash' }, { id: 'J', name: 'Junk', role: 'junk' }] };
        if (name === 'Email/query') {
          filters.push(args.filter);
          return { ids: ['e1'], total: 1, position: 0 };
        }
        return { list: [{ id: 'e1', blobId: 'b1', mailboxIds: { T: true, I: true }, keywords: {}, subject: 'Eins', receivedAt: '2026-01-01T10:00:00Z' }] };
      }),
    );
    const r = await p.searchMessages({ offset: 0, limit: 10, search: 'a b' });
    expect(r).toMatchObject({ total: 1, hasMore: false });
    expect(r.items[0]).toMatchObject({ id: 'e1', mailboxId: 'I' });
    await p.searchMessages({ offset: 0, limit: 10, search: 'a', includeTrash: true });
    expect(filters).toEqual([{ operator: 'AND', conditions: [{ inMailboxOtherThan: ['J', 'T'] }, { text: 'a' }, { text: 'b' }] }, { text: 'a' }]);
  });

  it('setzt Schlüsselwörter per Patch', async () => {
    let update: any;
    const p = new JmapProvider(
      account,
      { password: 'p' },
      log,
      mockFetch((name, args) => {
        update = args.update;
        return { updated: { e1: null } };
      }),
    );
    await p.setFlags(['e1'], { seen: true, flagged: false });
    expect(update).toEqual({ e1: { 'keywords/$seen': true, 'keywords/$flagged': null } });
    await p.setFlags(['e1'], { seen: false });
    expect(update).toEqual({ e1: { 'keywords/$seen': null } });
  });

  /** Mock für den Versand: Ordner, Import, Identität und Submission */
  const sendHandler = (seen: { submission?: any; update?: any }): Handler => (name, args) => {
    if (name === 'Mailbox/get') return { list: [{ id: 'D', name: 'Entwürfe', role: 'drafts' }, { id: 'S', name: 'Gesendet', role: 'sent' }] };
    if (name === 'Email/import') return { created: { e: { id: 'm1' } } };
    if (name === 'Identity/get') return { list: [{ id: 'i1', email: 'u@example.org' }] };
    if (name === 'EmailSubmission/set') {
      seen.submission = args;
      return { created: { s: { id: 'sub1' } } };
    }
    if (name === 'Email/set') {
      seen.update = args.update;
      return { updated: {} };
    }
    return {};
  };
  const msg = {
    from: { address: 'u@example.org' },
    to: [{ address: 'b@example.org' }],
    cc: [],
    bcc: [],
    subject: 's',
    html: '<p>x</p>',
    attachments: [],
    dsn: true,
  };

  it('fordert eine Empfangsbestätigung nur mit DSN-Unterstützung an', async () => {
    const dsnSession = {
      ...SESSION,
      accounts: { A1: { ...SESSION.accounts.A1, accountCapabilities: { 'urn:ietf:params:jmap:submission': { submissionExtensions: { DSN: [] } } } } },
    };
    const withDsn: { submission?: any } = {};
    await new JmapProvider(account, { password: 'p' }, log, mockFetch(sendHandler(withDsn), [], dsnSession)).send(msg);
    const env = withDsn.submission.create.s.envelope;
    expect(env.mailFrom).toEqual({ email: 'u@example.org', parameters: { RET: 'HDRS' } });
    expect(env.rcptTo).toEqual([{ email: 'b@example.org', parameters: { NOTIFY: 'SUCCESS,FAILURE,DELAY' } }]);

    const without: { submission?: any } = {};
    await new JmapProvider(account, { password: 'p' }, log, mockFetch(sendHandler(without))).send(msg);
    expect(without.submission.create.s.envelope.rcptTo).toEqual([{ email: 'b@example.org' }]);
  });

  it('verschickt eine Lesebestätigung ohne Ablage und markiert $mdnsent', async () => {
    const seen: { submission?: any; update?: any } = {};
    const p = new JmapProvider(account, { password: 'p' }, log, mockFetch(sendHandler(seen)));
    await p.sendRaw(Buffer.from('raw'), 'u@example.org', 'a@example.org');
    expect(seen.submission.onSuccessDestroyEmail).toEqual(['#s']);
    expect(seen.submission.create.s.envelope.rcptTo).toEqual([{ email: 'a@example.org' }]);
    await p.markMdnSent('e1');
    expect(seen.update).toEqual({ e1: { 'keywords/$mdnsent': true } });
  });
});
