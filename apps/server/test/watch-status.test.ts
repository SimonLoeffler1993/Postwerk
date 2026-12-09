import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { mailServerError } from '../src/lib/errors.js';
import { JmapError } from '../src/mail/jmap/client.js';
import { JmapProvider } from '../src/mail/jmap/provider.js';
import { EasProvider } from '../src/mail/eas/provider.js';
import { memoryStore } from '../src/mail/eas/store.js';
import { statusReporter, type AccountRecord, type ProviderEvent } from '../src/mail/provider.js';
import { MockEasServer } from './eas-mock.js';

const log = { warn() {}, debug() {}, info() {}, error() {}, child: () => log } as unknown as FastifyBaseLogger;

async function waitFor(fn: () => boolean, timeout = 10_000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error('Zeitüberschreitung');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const statuses = (events: ProviderEvent[]) =>
  events.filter((e): e is Extract<ProviderEvent, { type: 'status' }> => e.type === 'status').map((e) => e.status);

describe('Status-Meldungen der Watcher', () => {
  it('statusReporter: Fehler bleibt bis „ok“, keine Wiederholungen', () => {
    const events: ProviderEvent[] = [];
    const report = statusReporter((e) => events.push(e));
    report('connecting');
    report('ok');
    report('ok');
    report('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    report('connecting');
    report('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    expect(report.state).toBe('error');
    report('ok');
    expect(events).toEqual([
      { type: 'status', status: 'connecting' },
      { type: 'status', status: 'ok' },
      { type: 'status', status: 'error', error: 'Verbindung zum Mailserver unterbrochen.' },
      { type: 'status', status: 'ok' },
    ]);
  });

  it('übersetzt Netzwerk- und Anmeldefehler verständlich', () => {
    expect(mailServerError(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })).message).toBe(
      'Verbindung zum Mailserver abgelehnt.',
    );
    expect(mailServerError(new TypeError('terminated')).message).toBe('Verbindung zum Mailserver unterbrochen.');
    expect(mailServerError(new Error('socket hang up')).message).toBe('Verbindung zum Mailserver unterbrochen.');
    expect(mailServerError(new JmapError('Anmeldung am JMAP-Server fehlgeschlagen', 'unauthorized', 401)).code).toBe('mail_auth');
  });
});

describe('JMAP-Watcher', () => {
  const SESSION = {
    apiUrl: '/jmap/api',
    downloadUrl: '/d',
    uploadUrl: '/u',
    eventSourceUrl: '/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}',
    username: 'u',
    state: 's1',
    capabilities: { 'urn:ietf:params:jmap:core': {}, 'urn:ietf:params:jmap:mail': {} },
    primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A1' },
    accounts: { A1: { name: 'u', isPersonal: true, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } } },
  };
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

  /** streams: pro EventSource-Verbindung 'break' (Abbruch nach kurzer Zeit), 'open' (bleibt offen) oder 'refuse' */
  function fetchWith(streams: ('break' | 'open' | 'refuse')[]) {
    let n = 0;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/eventsource')) {
        const mode = streams[Math.min(n++, streams.length - 1)];
        if (mode === 'refuse') throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
        const body = new ReadableStream({
          start(c) {
            if (mode === 'break') setTimeout(() => c.error(new TypeError('terminated')), 30);
            init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.endsWith('/.well-known/jmap')) return new Response(JSON.stringify(SESSION), { status: 200 });
      if (url.endsWith('/jmap/api')) {
        const body = JSON.parse(String(init?.body));
        const responses = body.methodCalls.map(([name, , id]: [string, unknown, string]) => [name, { state: 'e1', list: [] }, id]);
        return new Response(JSON.stringify({ methodResponses: responses, sessionState: 's1' }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
  }

  it('meldet einen abgebrochenen Stream nicht als Fehler, wenn die Neuverbindung klappt', async () => {
    const events: ProviderEvent[] = [];
    const p = new JmapProvider(account, { password: 'p' }, log, fetchWith(['break', 'open']));
    const stop = p.watch((e) => events.push(e));
    try {
      await waitFor(() => statuses(events).filter((s) => s === 'ok').length >= 2);
      expect(statuses(events)).not.toContain('error');
    } finally {
      stop();
    }
  });

  it('meldet einen Fehler, wenn die Neuverbindung scheitert', async () => {
    const events: ProviderEvent[] = [];
    const p = new JmapProvider(account, { password: 'p' }, log, fetchWith(['break', 'refuse']));
    const stop = p.watch((e) => events.push(e));
    try {
      await waitFor(() => statuses(events).includes('error'));
      const err = events.find((e) => e.type === 'status' && e.status === 'error') as Extract<ProviderEvent, { type: 'status' }>;
      expect(err.error).toBe('Verbindung zum Mailserver abgelehnt.');
    } finally {
      stop();
    }
  });
});

describe('ActiveSync-Watcher', () => {
  let mock: MockEasServer;
  beforeAll(async () => {
    mock = await new MockEasServer({ pingWaitMs: 300 }).start();
  });
  afterAll(async () => {
    await mock.stop();
  });

  it('meldet während eines Fehlers kein „ok“ und erholt sich danach', async () => {
    const account: AccountRecord = {
      id: 'eas',
      userId: 'u',
      name: 'EAS',
      email: 'anna@example.org',
      protocol: 'eas',
      config: { serverUrl: mock.url, username: 'anna', authType: 'basic', deviceId: 'PWSTATUSTEST' },
      color: '',
      sortOrder: 0,
    };
    const events: ProviderEvent[] = [];
    const p = new EasProvider(account, { password: 'geheim' }, memoryStore(), log);
    const stop = p.watch((e) => events.push(e));
    const m = mock as unknown as { pass: string };
    try {
      await waitFor(() => statuses(events).includes('ok'));
      m.pass = 'anders'; // Server lehnt ab Jetzt jede Anfrage ab
      await waitFor(() => statuses(events).includes('error'));
      const errAt = events.length;
      await new Promise((r) => setTimeout(r, 6_000)); // mindestens ein erneuter Versuch (Backoff 5 s)
      expect(statuses(events.slice(errAt))).not.toContain('ok');
      const err = events.find((e) => e.type === 'status' && e.status === 'error') as Extract<ProviderEvent, { type: 'status' }>;
      expect(err.error).toMatch(/Anmeldung/);

      m.pass = 'geheim';
      await waitFor(() => statuses(events.slice(errAt)).includes('ok'), 15_000);
    } finally {
      m.pass = 'geheim';
      stop();
    }
  }, 30_000);
});
