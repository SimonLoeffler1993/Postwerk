import { HttpError } from '../../lib/errors.js';
import { NextcloudClient, NextcloudError, type RawResponse } from '../nextcloud/client.js';
import { parseMultistatus, text, type DavResource } from '../nextcloud/dav.js';

/** Ergebnis der Discovery: vollständige URLs der Sammlungen (können auf anderen Hosts liegen) */
export interface DiscoveredHomes {
  calendarHome: string | null;
  addressbookHome: string | null;
}

export interface DavLogin {
  username: string;
  password: string;
  allowSelfSigned: boolean;
  label: string;
}

const MAX_REDIRECTS = 3;
const PROPS =
  '<d:current-user-principal/><d:resourcetype/><c:calendar-home-set/><card:addressbook-home-set/>';

/** Transport mit Basic-Auth für einen beliebigen DAV-Server */
export function davTransport(url: string, login: DavLogin) {
  return new NextcloudClient(new URL(url).origin, { loginName: login.username, appPassword: login.password, userId: login.username }, login.allowSelfSigned, login.label);
}

/** PROPFIND Depth 0 mit Weiterleitungen (wichtig für /.well-known/*) */
async function propfind(url: string, login: DavLogin): Promise<{ url: string; res: DavResource[] } | null> {
  let target = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const client = davTransport(target, login);
    const r: RawResponse = await client.request('PROPFIND', target, {
      headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop>${PROPS}</d:prop></d:propfind>`,
    });
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.location) {
      target = new URL(String(r.headers.location), target).toString();
      continue;
    }
    if (r.status === 401) throw new NextcloudError('Anmeldung fehlgeschlagen – bitte Benutzername und Passwort prüfen', 400, login.label);
    if (r.status !== 207) return null;
    return { url: target, res: parseMultistatus(r.body.toString('utf8')) };
  }
  return null;
}

/** href eines Elements wie <d:current-user-principal><d:href>…</d:href></…> */
function hrefOf(v: unknown): string {
  if (!v || typeof v !== 'object') return '';
  return text((v as { href?: unknown[] }).href?.[0]);
}

function isType(props: Record<string, unknown>, type: string) {
  const rt = props.resourcetype;
  return !!rt && typeof rt === 'object' && type in rt;
}

const asDir = (u: string) => (u.endsWith('/') ? u : `${u}/`);

/**
 * CalDAV/CardDAV-Sammlungen finden (RFC 6764): eingegebene URL bzw. /.well-known/caldav|carddav
 * → current-user-principal → calendar-home-set / addressbook-home-set. Ist die URL selbst ein
 * Kalender oder Adressbuch, wird genau diese Sammlung verwendet.
 */
export async function discover(serverUrl: string, login: DavLogin): Promise<DiscoveredHomes> {
  const base = new URL(serverUrl);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new HttpError(400, 'Ungültige Server-Adresse', 'bad_request');
  const found: DiscoveredHomes = { calendarHome: null, addressbookHome: null };
  const principals = new Set<string>();

  const inspect = (hit: { url: string; res: DavResource[] }) => {
    const r = hit.res[0];
    if (!r) return;
    if (isType(r.props, 'calendar')) found.calendarHome ??= asDir(new URL(r.rawHref, hit.url).toString());
    if (isType(r.props, 'addressbook')) found.addressbookHome ??= asDir(new URL(r.rawHref, hit.url).toString());
    const cal = hrefOf(r.props['calendar-home-set']);
    const card = hrefOf(r.props['addressbook-home-set']);
    if (cal) found.calendarHome ??= asDir(new URL(cal, hit.url).toString());
    if (card) found.addressbookHome ??= asDir(new URL(card, hit.url).toString());
    const p = hrefOf(r.props['current-user-principal']);
    if (p) principals.add(new URL(p, hit.url).toString());
  };

  const candidates = [base.toString(), new URL('/.well-known/caldav', base).toString(), new URL('/.well-known/carddav', base).toString()];
  for (const url of candidates) {
    if (found.calendarHome && found.addressbookHome) break;
    const hit = await propfind(url, login).catch((e: unknown) => {
      // Anmeldefehler sofort melden, alles andere: nächsten Kandidaten probieren
      if (e instanceof NextcloudError && e.statusCode === 400) throw e;
      if (url === candidates[0]) throw e;
      return null;
    });
    if (hit) inspect(hit);
    for (const p of [...principals]) {
      principals.delete(p);
      const ph = await propfind(p, login).catch(() => null);
      if (ph) inspect(ph);
    }
  }

  if (!found.calendarHome && !found.addressbookHome) {
    throw new NextcloudError('Kein CalDAV oder CardDAV unter dieser Adresse gefunden', 400, login.label);
  }
  return found;
}
