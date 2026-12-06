import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import type { LookupFunction } from 'node:net';
import { config } from '../config.js';

const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED = /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/i;

/** Prüft, ob eine IP in einem privaten / lokalen Netz liegt (SSRF-Schutz) */
export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6 === '::' || v6 === '::1') return true;
  if (v6.startsWith('::ffff:')) return isPrivateIp(v6.slice(7));
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v6);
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
    if (net.isIP(u.hostname) && !config.proxyAllowPrivate && isPrivateIp(u.hostname)) return resolve(null);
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
          return resolve(get(new URL(res.headers.location, u).toString(), redirects - 1));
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
