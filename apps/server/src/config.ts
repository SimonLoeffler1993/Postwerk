import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

function bool(v: string | undefined, def: boolean): boolean {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const dataDir = path.resolve(process.env.DATA_DIR ?? './data');
mkdirSync(dataDir, { recursive: true });

function loadSecret(): string {
  const env = process.env.APP_SECRET;
  if (env && env.length >= 16) return env;
  const file = path.join(dataDir, 'secret.key');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  const generated = randomBytes(48).toString('base64');
  writeFileSync(file, generated, { mode: 0o600 });
  console.warn(`[postwerk] Kein APP_SECRET gesetzt – neuer Schlüssel wurde in ${file} gespeichert. Bitte sichern!`);
  return generated;
}

/** Photon-Server für Adressvorschläge; „off“ schaltet sie ab (leerer String) */
function geocoderUrl(v: string | undefined): string {
  const url = v?.trim() || 'https://photon.komoot.io';
  return ['off', 'false', 'no', '0'].includes(url.toLowerCase()) ? '' : url;
}

/**
 * Wessen X-Forwarded-*-Header gelten. Standard: nur die des direkten Gegenübers (Reverse Proxy).
 * Alles davor in X-Forwarded-For kann der Client frei erfinden und so das Login-Limit umgehen.
 * Bei mehreren Proxys hintereinander: deren IPs/Netze mit Komma getrennt angeben.
 */
function trustProxy(v: string | undefined): false | string | ((addr: string, hop: number) => boolean) {
  const value = v?.trim();
  if (value && /[.:]/.test(value)) return value;
  return bool(value, true) && ((_addr, hop) => hop === 0);
}

export const config = {
  version: process.env.POSTWERK_VERSION ?? '0.1.0',
  port: Number(process.env.PORT ?? 8080),
  host: process.env.HOST ?? '0.0.0.0',
  dataDir,
  secret: loadSecret(),
  publicUrl: (process.env.PUBLIC_URL ?? '').replace(/\/$/, ''),
  trustProxy: trustProxy(process.env.TRUST_PROXY),
  allowRegistrationDefault: bool(process.env.ALLOW_REGISTRATION, false),
  useIspdb: bool(process.env.AUTOCONFIG_ISPDB, true),
  geocoderUrl: geocoderUrl(process.env.GEOCODER_URL),
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 25),
  /** Größenlimit für Anhänge, die über die Nextcloud als Link versendet werden */
  maxCloudUploadMb: Number(process.env.MAX_CLOUD_UPLOAD_MB ?? 2048),
  sessionDays: Number(process.env.SESSION_DAYS ?? 30),
  logLevel: process.env.LOG_LEVEL ?? 'info',
  webDir: process.env.WEB_DIR ? path.resolve(process.env.WEB_DIR) : '',
  /** Bild-Proxy darf private Netze abrufen (Standard: nein, SSRF-Schutz) */
  proxyAllowPrivate: bool(process.env.PROXY_ALLOW_PRIVATE, false),
};

export type Config = typeof config;
