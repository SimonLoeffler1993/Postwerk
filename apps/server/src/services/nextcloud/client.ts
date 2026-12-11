import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import type { NextcloudPolicyDTO } from '@postwerk/shared';
import { HttpError } from '../../lib/errors.js';

const USER_AGENT = 'Postwerk';
const TIMEOUT_MS = 30_000;
/** Uploads: Abbruch erst, wenn so lange keine Daten fließen */
const UPLOAD_IDLE_MS = 120_000;

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  body?: Buffer | string | Readable;
  /** Länge bei Stream-Body (Content-Length) */
  length?: number;
  auth?: boolean;
  timeoutMs?: number;
}

export class NextcloudError extends HttpError {
  /** `label`: Herkunft in der Meldung, z.B. „CalDAV (Fastmail)“ */
  constructor(message: string, status = 502, label = 'Nextcloud') {
    super(status, `${label}: ${message}`, 'nextcloud');
  }
}

export interface NextcloudCredentials {
  serverUrl: string;
  loginName: string;
  appPassword: string;
  /** Benutzer-ID für WebDAV-Pfade */
  userId: string;
}

export interface CreatedShare {
  id: string;
  url: string;
  /** YYYY-MM-DD */
  expiration: string | null;
}

export interface ShareOptions {
  permissions: number;
  password?: string;
  /** YYYY-MM-DD */
  expireDate?: string;
  note?: string;
  hideDownload?: boolean;
}

/** URL-Pfad aus Segmenten (jedes Segment einzeln kodiert) */
export const davPath = (path: string) =>
  path
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');

/** Normalisierte Basis-URL der Nextcloud (ohne abschließenden Schrägstrich, ohne index.php) */
export function normalizeServerUrl(input: string): string {
  const u = new URL(input.trim());
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new NextcloudError('Ungültige Server-Adresse', 400);
  let p = u.pathname.replace(/\/index\.php.*$/, '').replace(/\/+$/, '');
  if (p === '/') p = '';
  return `${u.protocol}//${u.host}${p}`;
}

/**
 * HTTP-Zugriff auf eine Nextcloud: Login Flow v2, WebDAV und OCS-Freigaben.
 * node:http(s) statt fetch, damit selbstsignierte Zertifikate pro Server erlaubt werden können.
 */
export class NextcloudClient {
  constructor(
    readonly baseUrl: string,
    private creds: { loginName: string; appPassword: string; userId: string } | null,
    private allowSelfSigned = false,
    /** Herkunft in Fehlermeldungen (für fremde CalDAV-/CardDAV-Server) */
    readonly label = 'Nextcloud',
  ) {}

  static forCredentials(c: NextcloudCredentials, allowSelfSigned: boolean) {
    return new NextcloudClient(c.serverUrl, { loginName: c.loginName, appPassword: c.appPassword, userId: c.userId }, allowSelfSigned);
  }

  private prepare(target: string, opts: RequestOptions) {
    const url = new URL(target.startsWith('http') ? target : this.baseUrl + target);
    const mod = url.protocol === 'http:' ? http : https;
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, ...opts.headers };
    if (opts.auth !== false && this.creds) {
      headers.Authorization = `Basic ${Buffer.from(`${this.creds.loginName}:${this.creds.appPassword}`, 'utf8').toString('base64')}`;
    }
    return { url, mod, headers };
  }

  request(method: string, target: string, opts: RequestOptions = {}): Promise<RawResponse> {
    const { url, mod, headers } = this.prepare(target, opts);
    const body = opts.body;
    if (typeof body === 'string' || Buffer.isBuffer(body)) headers['Content-Length'] = String(Buffer.byteLength(body));
    else if (body && opts.length !== undefined) headers['Content-Length'] = String(opts.length);

    return new Promise((resolve, reject) => {
      const req = mod.request(url, { method, headers, rejectUnauthorized: !this.allowSelfSigned }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.setTimeout(opts.timeoutMs ?? TIMEOUT_MS, () => req.destroy(new NextcloudError('Zeitüberschreitung bei der Verbindung', 502, this.label)));
      req.on('error', (e) => reject(e instanceof HttpError ? e : connectionError(e, this.label)));
      if (body && typeof body !== 'string' && !Buffer.isBuffer(body)) {
        body.on('error', (e) => req.destroy(e));
        body.pipe(req);
      } else {
        if (body) req.write(body);
        req.end();
      }
    });
  }

  private async ocs<T>(method: string, path: string, form?: Record<string, string>): Promise<T> {
    const sep = path.includes('?') ? '&' : '?';
    const res = await this.request(method, `${path}${sep}format=json`, {
      headers: {
        'OCS-APIRequest': 'true',
        Accept: 'application/json',
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const json = parseJson(res.body) as { ocs?: { meta?: { message?: string; statuscode?: number }; data?: T } } | null;
    if (res.status === 401) throw new NextcloudError('Anmeldung fehlgeschlagen – bitte die Nextcloud neu verbinden');
    if (res.status >= 400 || !json?.ocs) {
      const msg = json?.ocs?.meta?.message;
      throw new NextcloudError(msg || `Server antwortete mit HTTP ${res.status}`);
    }
    return json.ocs.data as T;
  }

  /* ------------------------------ Login Flow v2 ------------------------------ */

  async loginFlowStart(): Promise<{ loginUrl: string; token: string; endpoint: string }> {
    const res = await this.request('POST', '/index.php/login/v2', { auth: false, headers: { Accept: 'application/json' } });
    const json = parseJson(res.body) as { login?: string; poll?: { token?: string; endpoint?: string } } | null;
    if (res.status !== 200 || !json?.login || !json.poll?.token || !json.poll.endpoint) {
      throw new NextcloudError(
        res.status === 404 ? 'Unter dieser Adresse wurde keine Nextcloud gefunden' : `Anmeldung konnte nicht gestartet werden (HTTP ${res.status})`,
      );
    }
    return { loginUrl: json.login, token: json.poll.token, endpoint: json.poll.endpoint };
  }

  /** null = Benutzer hat die Anmeldung im Browser noch nicht abgeschlossen */
  async loginFlowPoll(endpoint: string, token: string): Promise<{ server: string; loginName: string; appPassword: string } | null> {
    const res = await this.request('POST', endpoint, {
      auth: false,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ token }).toString(),
    });
    if (res.status === 404) return null;
    const json = parseJson(res.body) as { server?: string; loginName?: string; appPassword?: string } | null;
    if (res.status !== 200 || !json?.loginName || !json.appPassword) {
      throw new NextcloudError(`Anmeldung fehlgeschlagen (HTTP ${res.status})`);
    }
    return { server: json.server || this.baseUrl, loginName: json.loginName, appPassword: json.appPassword };
  }

  /** Benutzer-ID der Anmeldung (prüft zugleich die Zugangsdaten) */
  async currentUserId(): Promise<string> {
    const data = await this.ocs<{ id?: string }>('GET', '/ocs/v2.php/cloud/user');
    if (!data?.id) throw new NextcloudError('Benutzer konnte nicht ermittelt werden');
    return data.id;
  }

  /** App-Passwort in der Nextcloud widerrufen (beim Trennen) */
  async revokeAppPassword(): Promise<void> {
    await this.ocs('DELETE', '/ocs/v2.php/core/apppassword');
  }

  async policy(): Promise<NextcloudPolicyDTO> {
    const data = await this.ocs<{
      capabilities?: {
        files_sharing?: {
          public?: {
            enabled?: boolean;
            password?: { enforced?: boolean };
            expire_date?: { enabled?: boolean; enforced?: boolean; days?: number | string };
          };
        };
      };
    }>('GET', '/ocs/v2.php/cloud/capabilities');
    const pub = data?.capabilities?.files_sharing?.public;
    const days = Number(pub?.expire_date?.days);
    return {
      passwordEnforced: !!pub?.password?.enforced,
      expireEnforced: !!pub?.expire_date?.enforced,
      expireMaxDays: pub?.expire_date?.enabled && Number.isFinite(days) && days > 0 ? days : null,
    };
  }

  /* --------------------------------- WebDAV --------------------------------- */

  /** Benutzer-ID für DAV-Pfade */
  get davUser(): string {
    if (!this.creds) throw new NextcloudError('Nicht verbunden');
    return this.creds.userId;
  }

  private dav(path: string) {
    return this.filesPath(path);
  }

  /** WebDAV-URL-Pfad einer Datei (relativ zur Server-Adresse) */
  filesPath(path: string) {
    if (!this.creds) throw new NextcloudError('Nicht verbunden');
    return `/remote.php/dav/files/${encodeURIComponent(this.creds.userId)}/${davPath(path)}`;
  }

  /** Datei als Stream herunterladen (wird nicht im Speicher gepuffert) */
  download(path: string): Promise<{ stream: http.IncomingMessage; size: number; contentType: string }> {
    const { url, mod, headers } = this.prepare(this.filesPath(path), {});
    return new Promise((resolve, reject) => {
      const req = mod.request(url, { method: 'GET', headers, rejectUnauthorized: !this.allowSelfSigned }, (res) => {
        const status = res.statusCode ?? 0;
        if (status === 200) {
          resolve({
            stream: res,
            size: Number(res.headers['content-length'] ?? 0),
            contentType: String(res.headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim(),
          });
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          if (status === 404) reject(new HttpError(404, 'Datei nicht gefunden – evtl. wurde sie inzwischen verschoben', 'not_found'));
          else reject(davError({ status, headers: res.headers, body: Buffer.concat(chunks) }, 'Herunterladen fehlgeschlagen'));
        });
      });
      // Abbruch erst, wenn so lange keine Daten fließen
      req.setTimeout(UPLOAD_IDLE_MS, () => req.destroy(new NextcloudError('Zeitüberschreitung beim Herunterladen')));
      req.on('error', (e) => reject(e instanceof HttpError ? e : connectionError(e, this.label)));
      req.end();
    });
  }

  /** Ordner samt übergeordneter Ordner anlegen (vorhandene werden übersprungen) */
  async ensureFolder(path: string): Promise<void> {
    let cur = '';
    for (const seg of path.split('/').filter(Boolean)) {
      cur += `/${seg}`;
      const res = await this.request('MKCOL', this.dav(cur));
      // 201 angelegt, 405 existiert bereits
      if (res.status !== 201 && res.status !== 405) throw davError(res, `Ordner ${cur} konnte nicht angelegt werden`);
    }
  }

  async exists(path: string): Promise<boolean> {
    const res = await this.request('PROPFIND', this.dav(path), { headers: { Depth: '0' } });
    if (res.status === 404) return false;
    if (res.status === 207 || res.status === 200) return true;
    throw davError(res, 'Ordner konnte nicht gelesen werden');
  }

  async upload(path: string, stream: Readable, size: number, contentType: string): Promise<void> {
    const res = await this.request('PUT', this.dav(path), {
      body: stream,
      length: size,
      headers: { 'Content-Type': contentType || 'application/octet-stream' },
      timeoutMs: UPLOAD_IDLE_MS,
    });
    if (res.status === 507) throw new NextcloudError('Kein freier Speicherplatz mehr in der Nextcloud');
    if (res.status === 413) throw new NextcloudError('Die Datei ist für die Nextcloud zu groß');
    if (res.status !== 201 && res.status !== 204) throw davError(res, 'Hochladen fehlgeschlagen');
  }

  async remove(path: string): Promise<void> {
    const res = await this.request('DELETE', this.dav(path));
    if (res.status >= 400 && res.status !== 404) throw davError(res, 'Löschen fehlgeschlagen');
  }

  /* ------------------------------- Freigaben ------------------------------- */

  /** Öffentlichen Link auf eine Datei erstellen (path relativ zum Benutzerordner) */
  async createShare(path: string, o: ShareOptions): Promise<CreatedShare> {
    const form: Record<string, string> = { path: `/${path.split('/').filter(Boolean).join('/')}`, shareType: '3', permissions: String(o.permissions) };
    if (o.password) form.password = o.password;
    if (o.expireDate) form.expireDate = o.expireDate;
    const created = await this.ocs<{ id: string | number; url: string; expiration?: string | null }>(
      'POST',
      '/ocs/v2.php/apps/files_sharing/api/v1/shares',
      form,
    );
    // Notiz und "Download verbergen" setzen nicht alle Versionen beim Anlegen – daher nachträglich
    if (o.note || o.hideDownload) {
      const update: Record<string, string> = {};
      if (o.note) update.note = o.note;
      if (o.hideDownload) update.hideDownload = 'true';
      await this.ocs('PUT', `/ocs/v2.php/apps/files_sharing/api/v1/shares/${encodeURIComponent(String(created.id))}`, update);
    }
    return { id: String(created.id), url: created.url, expiration: created.expiration ? created.expiration.slice(0, 10) : null };
  }

  async deleteShare(id: string): Promise<void> {
    await this.ocs('DELETE', `/ocs/v2.php/apps/files_sharing/api/v1/shares/${encodeURIComponent(id)}`);
  }
}

function parseJson(b: Buffer): unknown {
  try {
    return JSON.parse(b.toString('utf8'));
  } catch {
    return null;
  }
}

export function davError(res: RawResponse, what: string, label = 'Nextcloud'): NextcloudError {
  if (res.status === 401)
    return new NextcloudError(
      label === 'Nextcloud' ? 'Anmeldung fehlgeschlagen – bitte die Nextcloud neu verbinden' : 'Anmeldung fehlgeschlagen – bitte Benutzername und Passwort prüfen',
      502,
      label,
    );
  if (res.status === 403) return new NextcloudError(`${what} (keine Berechtigung)`, 502, label);
  const msg = /<s:message>([^<]*)<\/s:message>/.exec(res.body.toString('utf8'))?.[1];
  return new NextcloudError(`${what}${msg ? `: ${msg}` : ` (HTTP ${res.status})`}`, 502, label);
}

function connectionError(e: Error & { code?: string }, label: string): NextcloudError {
  if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return new NextcloudError('Server nicht gefunden (DNS)', 502, label);
  if (e.code === 'ECONNREFUSED') return new NextcloudError('Verbindung abgelehnt', 502, label);
  if (/certificate|self[- ]signed|CERT_/i.test(e.message ?? '') || e.code?.startsWith('CERT_') || e.code === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    return new NextcloudError('TLS-Zertifikat ungültig – bei selbstsignierten Zertifikaten die Option „Selbstsigniertes Zertifikat erlauben“ setzen', 502, label);
  }
  return new NextcloudError(`Verbindung fehlgeschlagen (${e.message})`, 502, label);
}
