import { promises as dns } from 'node:dns';
import type { AutoconfigResultDTO, ImapConfig } from '@postwerk/shared';
import { config } from '../config.js';

type Sec = ImapConfig['imapSecurity'];

async function fetchText(url: string, timeoutMs = 6000): Promise<{ status: number; text: string } | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    return { status: res.status, text: res.status < 400 ? await res.text() : '' };
  } catch {
    return null;
  }
}

function socketToSec(s: string | undefined): Sec {
  const v = (s ?? '').toUpperCase();
  if (v === 'SSL' || v === 'TLS') return 'tls';
  if (v === 'STARTTLS') return 'starttls';
  return 'none';
}

/** Minimaler Parser für das Thunderbird-Autoconfig-Format */
export function parseAutoconfigXml(xml: string): Omit<ImapConfig, 'username'> | null {
  const server = (tag: string, type: string) => {
    const re = new RegExp(`<${tag}[^>]*type="${type}"[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
    const block = xml.match(re)?.[1];
    if (!block) return null;
    const get = (t: string) => block.match(new RegExp(`<${t}>([^<]*)</${t}>`, 'i'))?.[1]?.trim();
    return { host: get('hostname'), port: Number(get('port')), sec: socketToSec(get('socketType')) };
  };
  const imap = server('incomingServer', 'imap');
  const smtp = server('outgoingServer', 'smtp');
  if (!imap?.host || !smtp?.host) return null;
  return {
    imapHost: imap.host,
    imapPort: imap.port || (imap.sec === 'tls' ? 993 : 143),
    imapSecurity: imap.sec,
    smtpHost: smtp.host,
    smtpPort: smtp.port || (smtp.sec === 'tls' ? 465 : 587),
    smtpSecurity: smtp.sec,
  };
}

async function srv(name: string) {
  try {
    const r = await dns.resolveSrv(name);
    return r.filter((x) => x.name && x.name !== '.').sort((a, b) => a.priority - b.priority)[0] ?? null;
  } catch {
    return null;
  }
}

async function detectJmap(domain: string): Promise<string | null> {
  const candidates = [`https://${domain}/.well-known/jmap`, `https://mail.${domain}/.well-known/jmap`];
  const s = await srv(`_jmap._tcp.${domain}`);
  if (s) candidates.unshift(`https://${s.name}${s.port && s.port !== 443 ? `:${s.port}` : ''}/.well-known/jmap`);
  for (const url of candidates) {
    const r = await fetchText(url, 4000);
    // 401 = Endpunkt existiert, verlangt Anmeldung
    if (r && (r.status === 401 || (r.status === 200 && r.text.includes('apiUrl')))) return url;
  }
  return null;
}

const AD_RESPONSE = 'http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006';

/** Aus einer Autodiscover-Antwort (POX, mobilesync) die ActiveSync-URL lesen */
export function parseAutodiscoverXml(xml: string): string | null {
  const block = xml.match(/<Action>([\s\S]*?)<\/Action>/i)?.[1] ?? xml;
  const servers = [...block.matchAll(/<Server>([\s\S]*?)<\/Server>/gi)].map((m) => m[1]);
  for (const s of servers) {
    if (!/<Type>\s*MobileSync\s*<\/Type>/i.test(s)) continue;
    const url = s.match(/<Url>\s*([^<\s]+)\s*<\/Url>/i)?.[1];
    if (url && /^https:\/\//i.test(url)) return url;
  }
  return null;
}

async function probe(url: string, init: RequestInit, timeoutMs = 5000) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    return { status: res.status, headers: res.headers, text: res.status === 200 ? await res.text() : '' };
  } catch {
    return null;
  }
}

/**
 * ActiveSync-Server finden: Autodiscover (POX, ohne Anmeldung – klappt bei manchen Servern),
 * sonst typische Hosts auf einen ActiveSync-Endpunkt prüfen (401 = vorhanden, verlangt Anmeldung).
 */
async function detectEas(email: string, domain: string): Promise<string | null> {
  const body =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/mobilesync/requestschema/2006">' +
    `<Request><EMailAddress>${email.replace(/[<>&"']/g, '')}</EMailAddress><AcceptableResponseSchema>${AD_RESPONSE}</AcceptableResponseSchema></Request>` +
    '</Autodiscover>';
  const ad = await Promise.all(
    [`https://autodiscover.${domain}/autodiscover/autodiscover.xml`, `https://${domain}/autodiscover/autodiscover.xml`].map((u) =>
      probe(u, { method: 'POST', body, headers: { 'Content-Type': 'text/xml' } }),
    ),
  );
  for (const r of ad) {
    const url = r?.status === 200 ? parseAutodiscoverXml(r.text) : null;
    if (url) return url;
  }
  const hosts = [`mail.${domain}`, domain, `autodiscover.${domain}`];
  const results = await Promise.all(hosts.map((h) => probe(`https://${h}/Microsoft-Server-ActiveSync`, { method: 'OPTIONS' })));
  for (let i = 0; i < hosts.length; i++) {
    const r = results[i];
    if (r && (r.status === 401 || (r.status === 200 && r.headers.has('ms-asprotocolversions')))) {
      return `https://${hosts[i]}/Microsoft-Server-ActiveSync`;
    }
  }
  return null;
}

export async function autoconfigure(email: string): Promise<AutoconfigResultDTO> {
  const domain = email.split('@')[1]?.toLowerCase();
  const result: AutoconfigResultDTO = { jmap: null, imap: null, eas: null, source: [] };
  if (!domain) return result;

  const [jmap, eas, imapFromXml] = await Promise.all([
    detectJmap(domain),
    detectEas(email, domain),
    (async () => {
      const urls = [
        `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(email)}`,
        `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`,
      ];
      if (config.useIspdb) urls.push(`https://autoconfig.thunderbird.net/v1.1/${domain}`);
      for (const url of urls) {
        const r = await fetchText(url);
        if (r?.status === 200) {
          const parsed = parseAutoconfigXml(r.text);
          if (parsed) return { parsed, src: new URL(url).hostname };
        }
      }
      return null;
    })(),
  ]);

  if (jmap) {
    result.jmap = { sessionUrl: jmap };
    result.source.push('jmap');
  }
  if (eas) {
    result.eas = { serverUrl: eas };
    result.source.push('eas');
  }
  if (imapFromXml) {
    result.imap = imapFromXml.parsed;
    result.source.push(`autoconfig:${imapFromXml.src}`);
    return result;
  }

  // SRV-Records (RFC 6186 / 8314)
  const [imaps, imap, submissions, submission] = await Promise.all([
    srv(`_imaps._tcp.${domain}`),
    srv(`_imap._tcp.${domain}`),
    srv(`_submissions._tcp.${domain}`),
    srv(`_submission._tcp.${domain}`),
  ]);
  const inc = imaps ? { h: imaps.name, p: imaps.port, s: 'tls' as Sec } : imap ? { h: imap.name, p: imap.port, s: 'starttls' as Sec } : null;
  const out = submissions
    ? { h: submissions.name, p: submissions.port, s: 'tls' as Sec }
    : submission
      ? { h: submission.name, p: submission.port, s: 'starttls' as Sec }
      : null;
  if (inc && out) {
    result.imap = { imapHost: inc.h, imapPort: inc.p, imapSecurity: inc.s, smtpHost: out.h, smtpPort: out.p, smtpSecurity: out.s };
    result.source.push('srv');
    return result;
  }

  // Raten: mail.domain / imap.domain
  if (!result.jmap && !result.eas) {
    result.imap = {
      imapHost: `imap.${domain}`,
      imapPort: 993,
      imapSecurity: 'tls',
      smtpHost: `smtp.${domain}`,
      smtpPort: 465,
      smtpSecurity: 'tls',
    };
    result.source.push('guess');
  }
  return result;
}
