import type {
  AddressDTO,
  AuthCheckDTO,
  AuthResult,
  HeaderAnalysisDTO,
  HeaderCategory,
  HeaderFindingDTO,
  HeaderLineDTO,
  HeaderVerdict,
  ReceivedHopDTO,
} from '@postwerk/shared';

/**
 * Einfache, nachvollziehbare Auswertung der Header einer Nachricht.
 * Sie gibt Hinweise für die Spam-/Phishing-Einschätzung, ist aber kein Spamfilter:
 * sie verlässt sich auf die Prüfergebnisse des empfangenden Servers
 * (Authentication-Results, Spam-Score) und auf typische Auffälligkeiten.
 */

/* ------------------------------- Parsen ------------------------------- */

/** Header entfalten (RFC 5322 „folding“), Reihenfolge bleibt erhalten */
export function parseHeaderBlock(raw: string): HeaderLineDTO[] {
  const out: HeaderLineDTO[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    if (/^[ \t]/.test(line)) {
      const last = out[out.length - 1];
      if (last) last.value = `${last.value} ${line.trim()}`.trim();
      continue;
    }
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    out.push({ name: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() });
  }
  return out;
}

const CATEGORY_ORDER: HeaderCategory[] = ['sender', 'auth', 'spam', 'route', 'list', 'technical', 'other'];

export function categorize(name: string): HeaderCategory {
  const n = name.toLowerCase();
  if (['from', 'sender', 'reply-to', 'return-path', 'to', 'cc', 'bcc', 'delivered-to', 'x-original-to', 'envelope-to', 'disposition-notification-to', 'return-receipt-to'].includes(n))
    return 'sender';
  if (
    n === 'authentication-results' ||
    n.startsWith('arc-') ||
    n === 'dkim-signature' ||
    n === 'received-spf' ||
    n === 'x-google-dkim-signature' ||
    n.startsWith('x-ms-exchange-authentication') ||
    n === 'authentication-results-original'
  )
    return 'auth';
  if (n === 'received' || n === 'x-received' || n === 'x-originating-ip') return 'route';
  if (
    n.startsWith('x-spam') ||
    n.startsWith('x-rspamd') ||
    n === 'x-spamd-result' ||
    n === 'x-spamd-bar' ||
    n === 'x-virus-scanned' ||
    n === 'x-ms-exchange-organization-scl' ||
    n.startsWith('x-microsoft-antispam') ||
    n.startsWith('x-forefront-antispam') ||
    n === 'x-mailscanner-spamcheck'
  )
    return 'spam';
  if (n.startsWith('list-') || n === 'precedence' || n === 'feedback-id' || n.startsWith('x-campaign') || n === 'x-mailgun-tag' || n === 'auto-submitted')
    return 'list';
  if (
    ['message-id', 'date', 'subject', 'mime-version', 'x-mailer', 'user-agent', 'in-reply-to', 'references', 'thread-index', 'thread-topic', 'importance', 'x-priority'].includes(n) ||
    n.startsWith('content-')
  )
    return 'technical';
  return 'other';
}

/** Kommentare in Klammern entfernen (auch verschachtelt) */
function stripComments(s: string): string {
  let prev: string;
  do {
    prev = s;
    s = s.replace(/\([^()]*\)/g, ' ');
  } while (s !== prev);
  return s.replace(/\s+/g, ' ').trim();
}

function headerValues(headers: HeaderLineDTO[], name: string): string[] {
  const n = name.toLowerCase();
  return headers.filter((h) => h.name.toLowerCase() === n).map((h) => h.value);
}

/* ------------------------------ Domains ------------------------------ */

const SECOND_LEVEL = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp', 'or.jp',
  'com.br', 'co.za', 'com.cn', 'com.tr', 'co.in', 'gv.at', 'ac.at', 'or.at', 'co.at', 'com.mx', 'com.ar', 'co.kr',
]);

export function domainOf(address: string | undefined | null): string | null {
  if (!address) return null;
  const m = /@([^\s@<>"';,]+)/.exec(address);
  return m ? m[1].toLowerCase().replace(/\.$/, '') : null;
}

/** registrierbare Domain (vereinfacht ohne Public-Suffix-Liste) */
export function orgDomain(domain: string | null | undefined): string | null {
  if (!domain) return null;
  const labels = domain.toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  return SECOND_LEVEL.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

function sameOrg(a: string | null | undefined, b: string | null | undefined): boolean {
  const oa = orgDomain(a);
  const ob = orgDomain(b);
  return !oa || !ob || oa === ob;
}

/* --------------------------- Authentifizierung --------------------------- */

const AUTH_RESULTS: AuthResult[] = ['pass', 'fail', 'softfail', 'neutral', 'none', 'temperror', 'permerror', 'policy'];

function toResult(v: string | undefined): AuthResult | null {
  const r = v?.toLowerCase();
  if (!r) return null;
  if (r === 'hardfail') return 'fail';
  return (AUTH_RESULTS as string[]).includes(r) ? (r as AuthResult) : null;
}

interface MethodResult {
  method: 'spf' | 'dkim' | 'dmarc';
  result: AuthResult | null;
  props: Record<string, string>;
}

/** Authentication-Results (RFC 8601) zerlegen */
function parseAuthResults(value: string): { authserv: string | null; results: MethodResult[] } {
  const parts = stripComments(value).split(';').map((p) => p.trim()).filter(Boolean);
  let authserv: string | null = null;
  // Microsoft lässt die authserv-id weg und beginnt direkt mit „spf=…“
  if (parts.length && !/^[\w.-]+\s*=/.test(parts[0])) authserv = parts.shift()!.split(/\s+/)[0].toLowerCase();
  const results: MethodResult[] = [];
  for (const p of parts) {
    const m = /^(spf|dkim|dmarc)\s*=\s*([\w-]+)/i.exec(p);
    if (!m) continue;
    const props: Record<string, string> = {};
    for (const pm of p.matchAll(/([\w-]+\.[\w-]+)\s*=\s*("[^"]*"|[^\s;]+)/g)) props[pm[1].toLowerCase()] = pm[2].replace(/^"|"$/g, '');
    results.push({ method: m[1].toLowerCase() as MethodResult['method'], result: toResult(m[2]), props });
  }
  return { authserv, results };
}

function analyzeAuth(headers: HeaderLineDTO[], fromDomain: string | null): HeaderAnalysisDTO['auth'] {
  const auth: HeaderAnalysisDTO['auth'] = { spf: { result: null }, dkim: { result: null }, dmarc: { result: null } };
  const arValues = headerValues(headers, 'Authentication-Results');
  if (arValues.length) {
    // Nur dem obersten (zuletzt hinzugefügten, also vom eigenen Server stammenden) Prüfer vertrauen,
    // inklusive weiterer Header desselben Prüfers
    const parsed = arValues.map(parseAuthResults);
    const trusted = parsed[0].authserv;
    const relevant = parsed.filter((p, i) => i === 0 || (trusted !== null && p.authserv === trusted));
    const all = relevant.flatMap((p) => p.results);

    const spf = all.find((r) => r.method === 'spf');
    if (spf) auth.spf = { result: spf.result, domain: spf.props['smtp.mailfrom'] ? domainOf(spf.props['smtp.mailfrom']) ?? spf.props['smtp.mailfrom'] : spf.props['smtp.helo'] };

    const dkims = all.filter((r) => r.method === 'dkim');
    const dkimDomain = (r: MethodResult) => r.props['header.d'] ?? domainOf(r.props['header.i']) ?? undefined;
    const dkim =
      dkims.find((r) => r.result === 'pass' && sameOrg(dkimDomain(r), fromDomain) && !!fromDomain) ??
      dkims.find((r) => r.result === 'pass') ??
      dkims[0];
    if (dkim) auth.dkim = { result: dkim.result, domain: dkimDomain(dkim)?.toLowerCase() };

    const dmarc = all.find((r) => r.method === 'dmarc');
    if (dmarc) auth.dmarc = { result: dmarc.result, domain: dmarc.props['header.from']?.toLowerCase() };
  }
  if (auth.spf.result === null) {
    const rs = headerValues(headers, 'Received-SPF')[0];
    if (rs) {
      const m = /^\s*([\w-]+)/.exec(rs);
      const env = /envelope-from=("?)([^";\s]+)\1/i.exec(rs);
      auth.spf = { result: toResult(m?.[1]), domain: env ? (domainOf(env[2]) ?? undefined) : undefined };
    }
  }
  return auth;
}

/* ------------------------------ Spam-Score ------------------------------ */

function num(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

function analyzeSpam(headers: HeaderLineDTO[]): HeaderAnalysisDTO['spam'] {
  const spam: HeaderAnalysisDTO['spam'] = { score: null, threshold: null, flagged: null, source: null };
  const take = (source: string, score: number | null, threshold: number | null, flagged: boolean | null) => {
    if (score === null && flagged === null) return;
    if (spam.source === null) spam.source = source;
    if (spam.score === null && score !== null) {
      spam.score = score;
      spam.threshold = threshold;
    }
    if (spam.flagged === null && flagged !== null) spam.flagged = flagged;
  };
  const first = (name: string) => headerValues(headers, name)[0];

  const status = first('X-Spam-Status');
  if (status) {
    const flag = /^\s*(yes|no)\b/i.exec(status);
    take(
      'X-Spam-Status',
      num(/score=(-?[\d.]+)/i.exec(status)?.[1]),
      num(/required=(-?[\d.]+)/i.exec(status)?.[1]),
      flag ? flag[1].toLowerCase() === 'yes' : null,
    );
  }
  const spamd = first('X-Spamd-Result');
  if (spamd) {
    const m = /(true|false)\s*\[\s*(-?[\d.]+)\s*\/\s*(-?[\d.]+)\s*\]/i.exec(spamd);
    if (m) take('X-Spamd-Result', num(m[2]), num(m[3]), m[1].toLowerCase() === 'true');
  }
  const flag = first('X-Spam-Flag') ?? first('X-Spam');
  if (flag) take(first('X-Spam-Flag') ? 'X-Spam-Flag' : 'X-Spam', null, null, /^\s*(yes|true)/i.test(flag));
  const score = first('X-Spam-Score') ?? first('X-Rspamd-Score');
  if (score) {
    const m = /(-?[\d.]+)(?:\s*\/\s*(-?[\d.]+))?/.exec(score);
    if (m) take(first('X-Spam-Score') ? 'X-Spam-Score' : 'X-Rspamd-Score', num(m[1]), num(m[2]), null);
  }
  const scl = first('X-MS-Exchange-Organization-SCL') ?? /\bSCL:(-?\d+)/i.exec(first('X-Forefront-Antispam-Report') ?? '')?.[1];
  if (scl !== undefined) {
    const v = num(scl);
    if (v !== null) take('SCL', v, 5, v >= 5);
  }
  return spam;
}

/* ------------------------------ Zustellweg ------------------------------ */

function parseDate(s: string | undefined): Date | null {
  if (!s) return null;
  const d = new Date(stripComments(s));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseReceived(value: string): ReceivedHopDTO & { time: Date | null } {
  const semi = value.lastIndexOf(';');
  const main = semi >= 0 ? value.slice(0, semi) : value;
  const time = semi >= 0 ? parseDate(value.slice(semi + 1)) : null;
  const plain = stripComments(main);
  const from = /^\s*from\s+([\s\S]*?)\s+(?:by|with|id|via|for)\s/i.exec(main)?.[1] ?? /\bfrom\s+(\S+)/i.exec(plain)?.[1];
  const by = /\bby\s+(\S+)/i.exec(plain)?.[1];
  const withProto = /\bwith\s+(\S+)/i.exec(plain)?.[1];
  return {
    ...(from ? { from: from.replace(/\s+/g, ' ').trim() } : {}),
    ...(by ? { by } : {}),
    ...(withProto ? { with: withProto } : {}),
    ...(time ? { date: time.toISOString() } : {}),
    time,
  };
}

function analyzeHops(headers: HeaderLineDTO[]) {
  // oberster Received-Header = letzter Hop → umdrehen für chronologische Reihenfolge
  const parsed = headerValues(headers, 'Received').map(parseReceived).reverse();
  let prev: Date | null = null;
  const hops: ReceivedHopDTO[] = parsed.map(({ time, ...hop }) => {
    const out: ReceivedHopDTO = { ...hop };
    if (time && prev) out.delaySec = Math.max(0, Math.round((time.getTime() - prev.getTime()) / 1000));
    if (time) prev = time;
    return out;
  });
  const times = parsed.map((p) => p.time).filter((t): t is Date => !!t);
  return { hops, first: times[0] ?? null, last: times[times.length - 1] ?? null };
}

/* ------------------------------- Prüfungen ------------------------------- */

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;

type Method = 'spf' | 'dkim' | 'dmarc';

function authFinding(method: Method, check: AuthCheckDTO): HeaderFindingDTO | null {
  const params = check.domain ? { domain: check.domain } : undefined;
  const f = (level: HeaderFindingDTO['level'], suffix: string): HeaderFindingDTO => ({ level, code: `${method}${suffix}`, ...(params ? { params } : {}) });
  switch (check.result) {
    case null:
      return null;
    case 'pass':
      return f('ok', 'Pass');
    case 'fail':
      return f('bad', 'Fail');
    case 'softfail':
      return method === 'spf' ? f('warn', 'Softfail') : f('bad', 'Fail');
    case 'none':
    case 'neutral':
      // SPF fehlt selten bei seriösen Absendern, DKIM/DMARC dagegen häufiger
      return f(method === 'spf' ? 'warn' : 'info', 'None');
    default:
      return f('warn', 'Error');
  }
}

export function analyzeHeaders(raw: string, parsed: { from: AddressDTO[]; replyTo: AddressDTO[] }, now = new Date()): HeaderAnalysisDTO {
  const headers = parseHeaderBlock(raw);
  const groups = CATEGORY_ORDER.map((category) => ({ category, headers: headers.filter((h) => categorize(h.name) === category) })).filter(
    (g) => g.headers.length > 0,
  );

  const from = parsed.from[0];
  const fromAddr = from?.address?.toLowerCase() ?? null;
  const fromDomain = domainOf(fromAddr);
  const auth = analyzeAuth(headers, fromDomain);
  const spam = analyzeSpam(headers);
  const { hops, first, last } = analyzeHops(headers);
  const findings: HeaderFindingDTO[] = [];
  const add = (level: HeaderFindingDTO['level'], code: string, params?: HeaderFindingDTO['params']) =>
    findings.push({ level, code, ...(params ? { params } : {}) });

  // Server-Spam-Bewertung
  const scoreParams = {
    source: spam.source ?? '',
    score: spam.score ?? '–',
    threshold: spam.threshold ?? '–',
  };
  if (spam.flagged === true) add('bad', 'spamFlagged', scoreParams);
  else if (spam.score !== null && spam.threshold !== null && spam.score >= spam.threshold) add('bad', 'spamScoreHigh', scoreParams);
  else if (spam.score !== null && spam.threshold !== null && spam.threshold > 0 && spam.score >= spam.threshold * 0.6)
    add('warn', 'spamScoreElevated', scoreParams);
  else if (spam.score !== null) add('ok', 'spamScoreLow', scoreParams);
  else if (spam.flagged === false) add('ok', 'spamNotFlagged', scoreParams);

  // Authentifizierung
  if (auth.spf.result === null && auth.dkim.result === null && auth.dmarc.result === null) {
    const sig = headerValues(headers, 'DKIM-Signature')[0];
    const d = sig ? /\bd=([^;\s]+)/i.exec(sig)?.[1] : undefined;
    add('info', 'authMissing');
    if (d) add('info', 'dkimUnverified', { domain: d.toLowerCase() });
  } else {
    for (const m of ['spf', 'dkim', 'dmarc'] as const) {
      const f = authFinding(m, auth[m]);
      if (f) findings.push(f);
    }
  }
  if (
    auth.dkim.result === 'pass' &&
    auth.dkim.domain &&
    fromDomain &&
    !sameOrg(auth.dkim.domain, fromDomain) &&
    auth.dmarc.result !== 'pass'
  )
    add('warn', 'dkimNotAligned', { dkim: auth.dkim.domain, from: fromDomain });

  // Absender
  if (!fromAddr) add('bad', 'fromMissing');
  if (from?.name) {
    const shown = EMAIL_RE.exec(from.name)?.[0]?.toLowerCase();
    if (shown && shown !== fromAddr) add('bad', 'displayNameSpoof', { shown, actual: fromAddr ?? '' });
  }
  const replyOther = parsed.replyTo.find((r) => !sameOrg(domainOf(r.address), fromDomain));
  if (replyOther) add('warn', 'replyToDiffers', { replyTo: replyOther.address, from: fromDomain ?? '' });

  const returnPath = headerValues(headers, 'Return-Path')[0];
  const rpDomain = domainOf(returnPath);
  if (rpDomain && fromDomain && !sameOrg(rpDomain, fromDomain)) add('info', 'returnPathDiffers', { returnPath: rpDomain, from: fromDomain });

  const sender = headerValues(headers, 'Sender')[0];
  const senderDomain = domainOf(sender);
  if (senderDomain && fromDomain && !sameOrg(senderDomain, fromDomain)) add('info', 'senderDiffers', { sender: senderDomain, from: fromDomain });

  // Technische Merkmale
  const messageId = headerValues(headers, 'Message-ID')[0];
  if (!messageId) add('warn', 'messageIdMissing');
  else {
    const midDomain = domainOf(messageId.replace(/[<>]/g, ''));
    if (midDomain && fromDomain && !sameOrg(midDomain, fromDomain)) add('info', 'messageIdDomain', { domain: midDomain });
  }

  const dateRaw = headerValues(headers, 'Date')[0];
  const date = parseDate(dateRaw);
  if (!dateRaw) add('warn', 'dateMissing');
  else if (date) {
    const ref = last ?? now;
    const ahead = (date.getTime() - ref.getTime()) / 3_600_000;
    if (ahead > 2) add('warn', 'dateFuture', { hours: Math.round(ahead) });
    if (first) {
      const behind = (first.getTime() - date.getTime()) / 3_600_000;
      if (behind > 24) add('warn', 'dateOld', { hours: Math.round(behind) });
    }
  }

  // Massenmail
  const precedence = headerValues(headers, 'Precedence')[0]?.toLowerCase();
  if (headerValues(headers, 'List-Unsubscribe').length || precedence === 'bulk' || precedence === 'list') add('info', 'bulk');

  // Zustellweg
  if (first && last) {
    const minutes = Math.round((last.getTime() - first.getTime()) / 60_000);
    if (minutes >= 60) add('info', 'slowDelivery', { minutes });
  }

  // nach Schwere sortieren, damit das Wichtigste oben steht (sort ist stabil)
  findings.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  return { raw, headers, groups, auth, spam, hops, findings, verdict: verdictOf(findings) };
}

const LEVEL_ORDER = { bad: 0, warn: 1, info: 2, ok: 3 } as const;

function verdictOf(findings: HeaderFindingDTO[]): HeaderVerdict {
  if (findings.some((f) => f.code === 'spamFlagged' || f.code === 'spamScoreHigh')) return 'spam';
  const points = findings.reduce((s, f) => s + (f.level === 'bad' ? 3 : f.level === 'warn' ? 1 : 0), 0);
  if (points >= 5) return 'spam';
  if (points >= 2) return 'suspicious';
  return 'ok';
}
