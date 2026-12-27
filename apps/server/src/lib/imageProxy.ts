import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import type { LookupFunction } from 'node:net';
import { config } from '../config.js';

const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED = /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/i;

const PRIVATE = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 16],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  PRIVATE.addSubnet(addr, prefix, 'ipv4');
}
for (const [addr, prefix] of [
  ['::', 96], // unspezifiziert, Loopback und veraltete IPv4-kompatible Adressen
  ['64:ff9b::', 96], // NAT64: dahinter kann jede IPv4-Adresse stecken
  ['64:ff9b:1::', 48],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(addr, prefix, 'ipv6');
}

/**
 * Prüft, ob eine IP in einem privaten / lokalen Netz liegt (SSRF-Schutz).
 * IPv4-gemappte Adressen (::ffff:…) vergleicht BlockList auch mit den IPv4-Netzen.
 */
export function isPrivateIp(ip: string): boolean {
  return PRIVATE.check(ip, net.isIPv4(ip) ? 'ipv4' : 'ipv6');
}

const safeLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 4);
    const list = (addresses as dns.LookupAddress[]).filter((a) => config.proxyAllowPrivate || !isPrivateIp(a.address));
    if (!list.length) return callback(new Error('Blockierte Zieladresse'), '', 4);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

function get(url: string, redirects: number): Promise<{ contentType: string; body: Buffer } | null> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return resolve(null);
    }
    // IPv6-Adressen stehen in URLs in eckigen Klammern; für IP-Adressen läuft kein Lookup, daher hier prüfen
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !config.proxyAllowPrivate && isPrivateIp(host)) return resolve(null);
    const mod = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!mod) return resolve(null);
    const req = mod.get(
      u,
      {
        lookup: safeLookup,
        timeout: 8000,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Postwerk-ImageProxy)', Accept: 'image/*' },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
          res.resume();
          let next: string;
          try {
            next = new URL(res.headers.location, u).toString();
          } catch {
            // würde hier im Callback sonst den ganzen Prozess beenden
            return resolve(null);
          }
          return resolve(get(next, redirects - 1));
        }
        const type = (res.headers['content-type'] ?? '').split(';')[0].trim();
        if (status !== 200 || !ALLOWED.test(type)) {
          res.resume();
          return resolve(null);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) {
            req.destroy();
            resolve(null);
          } else chunks.push(c);
        });
        res.on('end', () => resolve({ contentType: type, body: Buffer.concat(chunks) }));
        res.on('error', () => resolve(null));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

export function fetchImage(url: string) {
  return get(url, 3);
}
