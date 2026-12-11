import { XMLParser } from 'fast-xml-parser';
import { HttpError } from '../../lib/errors.js';
import { davError, NextcloudError, type NextcloudClient, type RawResponse } from './client.js';

/** Eine Ressource aus einer Multistatus-Antwort (nur Eigenschaften mit Status 200) */
export interface DavResource {
  href: string;
  /** href wie vom Server geliefert (noch URL-kodiert) */
  rawHref: string;
  props: Record<string, unknown>;
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  // Nextcloud (Sabre) schickt Zeilenenden in calendar-/address-data als &#13; – numerische Entities dekodieren
  htmlEntities: true,
  isArray: (name) => ['response', 'propstat', 'comp', 'privilege', 'href'].includes(name),
});

/** Text eines Elements (fast-xml-parser liefert bei Attributen ein Objekt mit #text) */
export function text(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object' && '#text' in (v as object)) return text((v as { '#text': unknown })['#text']);
  return '';
}

export function parseMultistatus(xml: string): DavResource[] {
  const doc = parser.parse(xml) as { multistatus?: { response?: unknown[] } };
  const out: DavResource[] = [];
  for (const r of (doc.multistatus?.response ?? []) as Record<string, unknown>[]) {
    const href = text((r.href as unknown[] | undefined)?.[0]);
    if (!href) continue;
    const props: Record<string, unknown> = {};
    for (const ps of (r.propstat ?? []) as Record<string, unknown>[]) {
      if (!/\s2\d\d\s/.test(` ${text(ps.status)} `)) continue;
      Object.assign(props, ps.prop as object);
    }
    out.push({ href: safeDecode(href), rawHref: href, props });
  }
  return out;
}

function safeDecode(href: string): string {
  try {
    // als Pfad normalisieren (manche Server liefern absolute URLs)
    const p = href.startsWith('http') ? new URL(href).pathname : href;
    return decodeURI(p);
  } catch {
    return href;
  }
}

/** Pfad für eine Anfrage kodieren (Segmente einzeln, Schrägstriche bleiben) */
function encodePath(p: string): string {
  return p
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
}

export const xmlEscape = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);

/** Sammlungs-Pfade eines Kontos (null = Dienst nicht vorhanden) */
export interface DavHomes {
  calendarHome: string | null;
  addressbookHome: string | null;
}

/**
 * CalDAV/CardDAV über einen HTTP-Transport mit Basic-Auth – die Nextcloud-Verbindung
 * oder ein fremdes DAV-Konto (dann mit per Discovery ermittelten Pfaden).
 */
export class DavClient {
  private origin: string;

  constructor(
    private nc: NextcloudClient,
    private homes: DavHomes,
  ) {
    this.origin = new URL(nc.baseUrl).origin;
  }

  /** Pfade der Nextcloud: aus Installationspfad und Benutzer-ID abgeleitet */
  static forNextcloud(nc: NextcloudClient) {
    const basePath = new URL(nc.baseUrl).pathname.replace(/\/+$/, '');
    return new DavClient(nc, {
      calendarHome: `${basePath}/remote.php/dav/calendars/${nc.davUser}/`,
      addressbookHome: `${basePath}/remote.php/dav/addressbooks/users/${nc.davUser}/`,
    });
  }

  get calendarHome() {
    return this.homes.calendarHome;
  }

  get addressbookHome() {
    return this.homes.addressbookHome;
  }

  private fail(res: RawResponse, what: string) {
    return davError(res, what, this.nc.label);
  }

  private url(path: string) {
    return this.origin + encodePath(path);
  }

  async propfind(path: string, depth: '0' | '1', props: string): Promise<DavResource[]> {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:x1="http://apple.com/ns/ical/" xmlns:oc="http://owncloud.org/ns"><d:prop>${props}</d:prop></d:propfind>`;
    const res = await this.nc.request('PROPFIND', this.url(path), {
      headers: { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' },
      body,
    });
    if (res.status !== 207) throw this.fail(res, 'Abruf fehlgeschlagen');
    return parseMultistatus(res.body.toString('utf8'));
  }

  async report(path: string, body: string): Promise<DavResource[]> {
    const res = await this.nc.request('REPORT', this.url(path), {
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: `<?xml version="1.0" encoding="utf-8"?>${body}`,
      timeoutMs: 60_000,
    });
    if (res.status !== 207) throw this.fail(res, 'Abruf fehlgeschlagen');
    return parseMultistatus(res.body.toString('utf8'));
  }

  async get(path: string): Promise<{ body: string; etag: string }> {
    const res = await this.nc.request('GET', this.url(path));
    if (res.status === 404) throw new HttpError(404, 'Nicht gefunden – evtl. wurde der Eintrag inzwischen gelöscht', 'not_found');
    if (res.status !== 200) throw this.fail(res, 'Abruf fehlgeschlagen');
    return { body: res.body.toString('utf8'), etag: String(res.headers.etag ?? '') };
  }

  /**
   * Objekt speichern. `etag`: Wert = nur ändern, wenn unverändert; null = nur neu anlegen.
   * Gibt das neue ETag zurück (leer, falls der Server keines meldet).
   */
  async put(path: string, body: string, contentType: string, etag: string | null): Promise<string> {
    const headers: Record<string, string> = { 'Content-Type': `${contentType}; charset=utf-8` };
    if (etag) headers['If-Match'] = etag;
    else headers['If-None-Match'] = '*';
    const res = await this.nc.request('PUT', this.url(path), { headers, body });
    if (res.status === 412) throw conflict();
    if (res.status !== 201 && res.status !== 204 && res.status !== 200) throw this.fail(res, 'Speichern fehlgeschlagen');
    return String(res.headers.etag ?? '');
  }

  async delete(path: string, etag?: string | null): Promise<void> {
    const res = await this.nc.request('DELETE', this.url(path), { headers: etag ? { 'If-Match': etag } : {} });
    if (res.status === 412) throw conflict();
    if (res.status >= 400 && res.status !== 404) throw this.fail(res, 'Löschen fehlgeschlagen');
  }

  async move(from: string, to: string): Promise<void> {
    const res = await this.nc.request('MOVE', this.url(from), { headers: { Destination: this.url(to), Overwrite: 'F' } });
    if (res.status === 412) throw conflict();
    if (res.status !== 201 && res.status !== 204) throw this.fail(res, 'Verschieben fehlgeschlagen');
  }
}

export function conflict() {
  return new HttpError(409, 'Der Eintrag wurde inzwischen geändert – bitte neu laden', 'conflict');
}

/* --------------------------------- IDs --------------------------------- */

/** Pfade gehen als base64url an den Browser */
export const encodeId = (href: string) => Buffer.from(href, 'utf8').toString('base64url');

/** Quelle der Nextcloud – ihre IDs bleiben ohne Präfix (gespeicherte Einstellungen bleiben gültig) */
export const NC_SOURCE = 'nc';

/**
 * ID eines Kalenders/Adressbuchs mit Quelle: Nextcloud = base64url(href),
 * DAV-Konto = d.<kontoId>.<base64url(href)> ('.' kommt in base64url nicht vor).
 */
export function encodeSourceId(source: string, href: string): string {
  return source === NC_SOURCE ? encodeId(href) : `d.${source}.${encodeId(href)}`;
}

export function decodeSourceId(id: string): { source: string; href: string } {
  const m = /^d\.([^.]+)\.(.+)$/.exec(id);
  const source = m ? m[1] : NC_SOURCE;
  return { source, href: decodeId(m ? m[2] : id, '/') };
}

/** ID → Pfad, nur innerhalb von `under` (verhindert Zugriff auf fremde Pfade) */
export function decodeId(id: string, under: string): string {
  let href: string;
  try {
    href = Buffer.from(id, 'base64url').toString('utf8');
  } catch {
    throw new NextcloudError('Ungültige ID', 400);
  }
  if (!href.startsWith(under) || href.split('/').some((s) => s === '..' || s === '.')) throw new HttpError(404, 'Nicht gefunden', 'not_found');
  return href;
}
