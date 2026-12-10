/**
 * Schlanker JMAP-Client (RFC 8620 Core, RFC 8621 Mail) auf Basis von fetch.
 */

export const CAP_CORE = 'urn:ietf:params:jmap:core';
export const CAP_MAIL = 'urn:ietf:params:jmap:mail';
export const CAP_SUBMISSION = 'urn:ietf:params:jmap:submission';

export type JmapAuth = { type: 'basic'; username: string; password: string } | { type: 'bearer'; token: string };

export interface JmapSession {
  apiUrl: string;
  downloadUrl: string;
  uploadUrl: string;
  eventSourceUrl: string;
  username: string;
  state: string;
  capabilities: Record<string, unknown>;
  primaryAccounts: Record<string, string>;
  accounts: Record<string, { name: string; isPersonal: boolean; isReadOnly?: boolean; accountCapabilities: Record<string, unknown> }>;
}

export type Invocation = [name: string, args: Record<string, unknown>, callId: string];

export class JmapError extends Error {
  constructor(
    message: string,
    public type?: string,
    public status?: number,
  ) {
    super(message);
  }

  /** wird von mailServerError() als Anmeldefehler erkannt */
  get authenticationFailed() {
    return this.type === 'unauthorized';
  }
}

type FetchLike = typeof fetch;

export class JmapClient {
  private session: JmapSession | null = null;
  private sessionPromise: Promise<JmapSession> | null = null;

  constructor(
    private sessionUrl: string,
    private auth: JmapAuth,
    private fetchImpl: FetchLike = fetch,
  ) {}

  private authHeader(): string {
    if (this.auth.type === 'bearer') return `Bearer ${this.auth.token}`;
    return `Basic ${Buffer.from(`${this.auth.username}:${this.auth.password}`).toString('base64')}`;
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    const res = await this.fetchImpl(url, {
      ...init,
      redirect: 'follow',
      headers: { Authorization: this.authHeader(), Accept: 'application/json', ...(init.headers ?? {}) },
    });
    if (res.status === 401 || res.status === 403) {
      throw new JmapError('Anmeldung am JMAP-Server fehlgeschlagen', 'unauthorized', res.status);
    }
    return res;
  }

  async getSession(force = false): Promise<JmapSession> {
    if (this.session && !force) return this.session;
    if (this.sessionPromise) return this.sessionPromise;
    this.sessionPromise = (async () => {
      const res = await this.request(this.sessionUrl);
      if (!res.ok) throw new JmapError(`JMAP-Session konnte nicht geladen werden (HTTP ${res.status})`, 'session', res.status);
      const s = (await res.json()) as JmapSession;
      if (!s.apiUrl || !s.primaryAccounts?.[CAP_MAIL]) {
        throw new JmapError('Server unterstützt kein JMAP Mail', 'capability');
      }
      // relative URLs gegen die Session-URL auflösen
      const base = res.url || this.sessionUrl;
      const abs = (u: string) => (u ? new URL(u, base).toString() : u);
      s.apiUrl = abs(s.apiUrl);
      // Templates enthalten {…} – nur absolut machen, wenn relativ
      s.downloadUrl = s.downloadUrl?.startsWith('/') ? new URL(base).origin + s.downloadUrl : s.downloadUrl;
      s.uploadUrl = s.uploadUrl?.startsWith('/') ? new URL(base).origin + s.uploadUrl : s.uploadUrl;
      s.eventSourceUrl = s.eventSourceUrl?.startsWith('/')
        ? new URL(base).origin + s.eventSourceUrl
        : s.eventSourceUrl;
      this.session = s;
      return s;
    })();
    try {
      return await this.sessionPromise;
    } finally {
      this.sessionPromise = null;
    }
  }

  async accountId(): Promise<string> {
    return (await this.getSession()).primaryAccounts[CAP_MAIL];
  }

  /** Alle Konten mit JMAP Mail: das eigene zuerst, danach freigegebene (andere Benutzer, Gruppen) */
  async mailAccounts(): Promise<{ id: string; name: string; primary: boolean; readOnly: boolean }[]> {
    const s = await this.getSession();
    const primary = s.primaryAccounts[CAP_MAIL];
    return Object.entries(s.accounts ?? {})
      .filter(([id, a]) => id === primary || CAP_MAIL in (a.accountCapabilities ?? {}))
      .map(([id, a]) => ({ id, name: a.name || id, primary: id === primary, readOnly: !!a.isReadOnly }))
      .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
  }

  async hasSubmission(): Promise<boolean> {
    return CAP_SUBMISSION in (await this.getSession()).capabilities;
  }

  /** SMTP-Erweiterungen, die der Server bei EmailSubmission unterstützt (RFC 8621, z. B. DSN) */
  async submissionExtensions(accountId: string): Promise<string[]> {
    const s = await this.getSession();
    const cap = s.accounts?.[accountId]?.accountCapabilities?.[CAP_SUBMISSION] as
      | { submissionExtensions?: Record<string, unknown> | string[] }
      | undefined;
    const ext = cap?.submissionExtensions;
    if (!ext) return [];
    return (Array.isArray(ext) ? ext : Object.keys(ext)).map((e) => e.toUpperCase());
  }

  /** Führt mehrere Methodenaufrufe in einem Request aus und liefert die Antworten nach callId. */
  async call(calls: Invocation[], using: string[] = [CAP_CORE, CAP_MAIL]): Promise<Map<string, Record<string, any>>> {
    const s = await this.getSession();
    const res = await this.request(s.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ using, methodCalls: calls }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new JmapError(`JMAP-Anfrage fehlgeschlagen (HTTP ${res.status}) ${text.slice(0, 200)}`, 'http', res.status);
    }
    const body = (await res.json()) as { methodResponses: Invocation[]; sessionState?: string };
    if (body.sessionState && body.sessionState !== s.state) this.session = null;
    const out = new Map<string, Record<string, any>>();
    for (const [name, args, id] of body.methodResponses) {
      if (name === 'error') {
        throw new JmapError(
          `JMAP-Fehler: ${args.type}${args.description ? ` – ${args.description}` : ''}`,
          String(args.type),
        );
      }
      out.set(id, args);
    }
    return out;
  }

  async upload(data: Buffer, type: string, accountId?: string): Promise<{ blobId: string; size: number; type: string }> {
    const s = await this.getSession();
    const url = s.uploadUrl.replace('{accountId}', encodeURIComponent(accountId ?? (await this.accountId())));
    const res = await this.request(url, {
      method: 'POST',
      headers: { 'Content-Type': type },
      body: new Uint8Array(data),
    });
    if (!res.ok) throw new JmapError(`Upload fehlgeschlagen (HTTP ${res.status})`, 'upload', res.status);
    return (await res.json()) as { blobId: string; size: number; type: string };
  }

  async download(blobId: string, name = 'download', type = 'application/octet-stream', accountId?: string): Promise<Buffer> {
    const s = await this.getSession();
    const url = s.downloadUrl
      .replace('{accountId}', encodeURIComponent(accountId ?? (await this.accountId())))
      .replace('{blobId}', encodeURIComponent(blobId))
      .replace('{name}', encodeURIComponent(name))
      .replace('{type}', encodeURIComponent(type));
    const res = await this.request(url, { headers: { Accept: '*/*' } });
    if (!res.ok) throw new JmapError(`Download fehlgeschlagen (HTTP ${res.status})`, 'download', res.status);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * Abonniert JMAP-Push über EventSource (RFC 8620 §7.3).
   * Implementiert als fetch-Stream, damit der Authorization-Header gesetzt werden kann.
   */
  async subscribe(
    types: string[],
    onState: (changed: Record<string, Record<string, string>>) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const s = await this.getSession();
    if (!s.eventSourceUrl) throw new JmapError('Server bietet kein EventSource an', 'capability');
    const url = s.eventSourceUrl
      .replace('{types}', encodeURIComponent(types.join(',')))
      .replace('{closeafter}', 'no')
      .replace('{ping}', '60');
    const res = await this.request(url, { headers: { Accept: 'text/event-stream' }, signal });
    if (!res.ok || !res.body) throw new JmapError(`EventSource fehlgeschlagen (HTTP ${res.status})`, 'push', res.status);

    const decoder = new TextDecoder();
    let buffer = '';
    let event = 'message';
    let data = '';
    const reader = res.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + (buffer[idx] === '\r' ? 2 : 1));
        if (line === '') {
          if (data && (event === 'state' || event === 'message')) {
            try {
              const payload = JSON.parse(data) as { changed?: Record<string, Record<string, string>> };
              if (payload.changed) onState(payload.changed);
            } catch {
              /* ignorieren */
            }
          }
          event = 'message';
          data = '';
        } else if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
      }
    }
  }
}
