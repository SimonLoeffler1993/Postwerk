import http from 'node:http';
import https from 'node:https';
import type { EasConfig } from '@postwerk/shared';
import type { FastifyBaseLogger } from 'fastify';
import { child, decode, el, encode, num, text, type WNode } from './wbxml.js';
import type { EasStore } from './store.js';

/** Unterstützte Protokollversionen, bevorzugte zuerst */
const SUPPORTED = ['16.1', '16.0', '14.1', '14.0'];
const DEVICE_TYPE = 'Postwerk';
const USER_AGENT = 'Postwerk-EAS/1.0';

export class EasError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly httpStatus?: number,
  ) {
    super(message);
  }

  /** wird von mailServerError() als Anmeldefehler erkannt */
  get authenticationFailed() {
    return this.httpStatus === 401;
  }
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** Normalisiert Host/URL zur ActiveSync-Endpunkt-URL */
export function endpointUrl(serverUrl: string): URL {
  let s = serverUrl.trim();
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  if (!/microsoft-server-activesync/i.test(u.pathname)) {
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/Microsoft-Server-ActiveSync`;
  }
  u.search = '';
  return u;
}

function pickVersion(header: string | undefined): string | null {
  const offered = (header ?? '').split(',').map((v) => v.trim());
  return SUPPORTED.find((v) => offered.includes(v)) ?? null;
}

/** Status-Codes, nach denen neu provisioniert werden muss (MS-ASCMD 2.2.2) */
const PROVISION_STATUS = new Set([142, 143, 144]);

export class EasClient {
  private _url: URL | null = null;
  private provisioning: Promise<void> | null = null;
  /** ausgehandelte Protokollversion (aus der Ablage geladen, siehe ensureVersion) */
  private protocolVersion: string | null = null;

  constructor(
    private cfg: EasConfig,
    private secret: string,
    private store: EasStore,
    private log: FastifyBaseLogger,
  ) {
  }

  private get url(): URL {
    try {
      this._url ??= endpointUrl(this.cfg.serverUrl);
    } catch {
      throw new EasError('Ungültige Server-Adresse');
    }
    return this._url;
  }

  private set url(u: URL) {
    this._url = u;
  }

  get version(): string {
    return this.protocolVersion ?? '14.1';
  }

  get versionNumber(): number {
    return parseFloat(this.version);
  }

  private authHeader(): string {
    if (this.cfg.authType === 'bearer') return `Bearer ${this.secret}`;
    return `Basic ${Buffer.from(`${this.cfg.username}:${this.secret}`, 'utf8').toString('base64')}`;
  }

  private raw(
    method: 'OPTIONS' | 'POST',
    url: URL,
    headers: Record<string, string>,
    body: Buffer | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<RawResponse> {
    const mod = url.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        url,
        {
          method,
          headers: {
            Authorization: this.authHeader(),
            'User-Agent': USER_AGENT,
            ...(body ? { 'Content-Length': String(body.length) } : {}),
            ...headers,
          },
          rejectUnauthorized: !this.cfg.allowSelfSigned,
          signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy(new EasError('Zeitüberschreitung bei der Verbindung zum ActiveSync-Server')));
      req.on('error', (e) => reject(e));
      if (body) req.write(body);
      req.end();
    });
  }

  private httpError(res: RawResponse): EasError {
    if (res.status === 401) return new EasError('Anmeldung fehlgeschlagen (Benutzername/Passwort prüfen)', undefined, 401);
    if (res.status === 403) return new EasError('ActiveSync ist für dieses Konto oder Gerät nicht freigegeben', undefined, 403);
    if (res.status === 404) return new EasError('Kein ActiveSync-Endpunkt unter dieser Adresse gefunden', undefined, 404);
    return new EasError(`ActiveSync-Server antwortete mit HTTP ${res.status}`, undefined, res.status);
  }

  /** Protokollversion per OPTIONS aushandeln */
  async negotiate(): Promise<string> {
    const res = await this.raw('OPTIONS', this.url, {}, null, 20_000);
    if (res.status >= 400) throw this.httpError(res);
    const header = res.headers['ms-asprotocolversions'];
    const version = pickVersion(Array.isArray(header) ? header.join(',') : header);
    if (!version) throw new EasError(`Der Server unterstützt keine passende ActiveSync-Version (angeboten: ${header ?? '–'}; benötigt 14.0 oder neuer)`);
    await this.store.setState({ protocolVersion: version });
    this.protocolVersion = version;
    return version;
  }

  /** Protokollversion aus der Ablage laden oder (erstmalig) aushandeln */
  async ensureVersion() {
    if (this.protocolVersion) return;
    this.protocolVersion = (await this.store.state()).protocolVersion;
    if (!this.protocolVersion) await this.negotiate();
  }

  /**
   * Befehl senden. Kümmert sich um Provisioning (HTTP 449, Status 142–144)
   * und Umleitungen (HTTP 451).
   */
  async command(cmd: string, body: WNode | null, opts: { timeoutMs?: number; signal?: AbortSignal; retry?: boolean } = {}): Promise<WNode | null> {
    await this.ensureVersion();
    const params = new URLSearchParams({ Cmd: cmd, User: this.cfg.username, DeviceId: this.cfg.deviceId ?? 'Postwerk', DeviceType: DEVICE_TYPE });
    const url = new URL(`${this.url.toString()}?${params.toString()}`);
    const headers: Record<string, string> = { 'MS-ASProtocolVersion': this.version };
    if (body) headers['Content-Type'] = 'application/vnd.ms-sync.wbxml';
    const pk = (await this.store.state()).policyKey;
    if (pk && cmd !== 'Provision') headers['X-MS-PolicyKey'] = pk;

    const res = await this.raw('POST', url, headers, body ? encode(body) : null, opts.timeoutMs ?? 60_000, opts.signal);
    const retry = opts.retry !== false && cmd !== 'Provision';

    if (res.status === 449 && retry) {
      await this.provision();
      return this.command(cmd, body, { ...opts, retry: false });
    }
    if (res.status === 451 && retry) {
      const loc = res.headers['x-ms-location'];
      if (typeof loc === 'string' && loc) {
        this.log.info({ loc }, 'ActiveSync: Umleitung');
        this.url = endpointUrl(loc);
        return this.command(cmd, body, { ...opts, retry: false });
      }
    }
    if (res.status >= 400) throw this.httpError(res);
    if (!res.body.length) return null;
    const ct = String(res.headers['content-type'] ?? '');
    if (!ct.includes('wbxml')) throw new EasError(`Unerwartete Antwort des ActiveSync-Servers (${ct || 'ohne Typ'})`);
    const tree = decode(res.body);

    const status = num(tree, `${tree.tag.split(':')[0]}:Status`);
    if (status !== undefined && PROVISION_STATUS.has(status) && retry) {
      await this.provision();
      return this.command(cmd, body, { ...opts, retry: false });
    }
    return tree;
  }

  /** Zweistufiges Provisioning (MS-ASPROV). Die Richtlinien werden bestätigt, aber nicht durchgesetzt. */
  provision(): Promise<void> {
    this.provisioning ??= this.doProvision().finally(() => {
      this.provisioning = null;
    });
    return this.provisioning;
  }

  private async doProvision() {
    const policyType = 'MS-EAS-Provisioning-WBXML';
    await this.store.setState({ policyKey: null });
    const deviceInfo =
      this.versionNumber >= 14.1
        ? el(
            'Settings:DeviceInformation',
            el('Settings:Set', el('Settings:Model', 'Postwerk'), el('Settings:FriendlyName', 'Postwerk Webmail'), el('Settings:OS', 'Postwerk'), el('Settings:UserAgent', USER_AGENT)),
          )
        : null;
    const first = await this.command(
      'Provision',
      el('Provision:Provision', deviceInfo, el('Provision:Policies', el('Provision:Policy', el('Provision:PolicyType', policyType)))),
    );
    const st = num(first ?? undefined, 'Provision:Status');
    if (st !== 1) throw new EasError(`Provisioning abgelehnt (Status ${st ?? '–'})`, st);
    if (child(first ?? undefined, 'Provision:RemoteWipe')) {
      // Fernlöschen ist für einen Webclient bedeutungslos – nur protokollieren
      this.log.warn('ActiveSync: Server verlangt Remote Wipe – wird ignoriert');
    }
    const policy = child(first ?? undefined, 'Provision:Policies', 'Provision:Policy');
    const policyStatus = num(policy, 'Provision:Status');
    if (policyStatus === 2) {
      // Keine Richtlinie für dieses Gerät nötig
      await this.store.setState({ policyKey: '0' });
      return;
    }
    const tempKey = text(policy, 'Provision:PolicyKey');
    if (!tempKey) throw new EasError('Provisioning: kein Richtlinienschlüssel erhalten');

    const second = await this.command(
      'Provision',
      el(
        'Provision:Provision',
        el('Provision:Policies', el('Provision:Policy', el('Provision:PolicyType', policyType), el('Provision:PolicyKey', tempKey), el('Provision:Status', 1))),
      ),
    );
    const finalKey = text(second ?? undefined, 'Provision:Policies', 'Provision:Policy', 'Provision:PolicyKey');
    if (!finalKey) throw new EasError('Provisioning: Bestätigung fehlgeschlagen');
    await this.store.setState({ policyKey: finalKey });
  }
}
