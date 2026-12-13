import { simpleParser, type AddressObject, type EmailAddress } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import MimeNode from 'nodemailer/lib/mime-node/index.js';
import { randomBytes } from 'node:crypto';
import type { AddressDTO, AttachmentDTO, IdentityDTO } from '@postwerk/shared';
import type { OutgoingAttachment, OutgoingMessage } from './provider.js';

export interface ParsedAttachment extends AttachmentDTO {
  content: Buffer;
}

export interface ParsedMessage {
  from: AddressDTO[];
  to: AddressDTO[];
  cc: AddressDTO[];
  bcc: AddressDTO[];
  replyTo: AddressDTO[];
  subject: string;
  date: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  html: string | null;
  text: string | null;
  attachments: ParsedAttachment[];
  /** unveränderter Header-Block der Rohnachricht (für Header-Ansicht und Spam-Analyse) */
  headers: string;
  /** Disposition-Notification-To: Absender bittet um Lesebestätigung */
  mdnRequestedBy: AddressDTO | null;
  /**
   * RFC 8098 2.1: ohne Zustimmung nur antworten, wenn die Adresse dem Return-Path entspricht.
   * true = abweichend, fehlender Return-Path oder mehrere Adressen.
   */
  mdnSuspicious: boolean;
}

/** Lesebestätigungs-Anforderung aus den geparsten Headern ermitteln */
function mdnRequest(headers: Map<string, unknown>): { mdnRequestedBy: AddressDTO | null; mdnSuspicious: boolean } {
  const dnt = flattenAddresses(headers.get('disposition-notification-to') as AddressObject | undefined);
  if (!dnt.length) return { mdnRequestedBy: null, mdnSuspicious: false };
  const rp = flattenAddresses(headers.get('return-path') as AddressObject | undefined);
  const same = rp.length === 1 && rp[0].address.toLowerCase() === dnt[0].address.toLowerCase();
  return { mdnRequestedBy: dnt[0], mdnSuspicious: dnt.length > 1 || !same };
}

function flattenAddresses(input: AddressObject | AddressObject[] | undefined): AddressDTO[] {
  if (!input) return [];
  const list = Array.isArray(input) ? input : [input];
  const out: AddressDTO[] = [];
  const walk = (items: EmailAddress[]) => {
    for (const a of items) {
      if (a.group) walk(a.group);
      else if (a.address) out.push({ name: a.name || undefined, address: a.address });
    }
  };
  for (const obj of list) walk(obj.value);
  return out;
}

/** Header-Block bis zur ersten Leerzeile */
export function extractHeaderBlock(raw: Buffer): string {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  const ends = [crlf, lf].filter((i) => i >= 0);
  const end = ends.length ? Math.min(...ends) : raw.length;
  return raw.subarray(0, end).toString('utf8');
}

export async function parseRaw(raw: Buffer): Promise<ParsedMessage> {
  const m = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const refs = m.references ? (Array.isArray(m.references) ? m.references : [m.references]) : [];
  return {
    from: flattenAddresses(m.from),
    to: flattenAddresses(m.to),
    cc: flattenAddresses(m.cc),
    bcc: flattenAddresses(m.bcc),
    replyTo: flattenAddresses(m.replyTo),
    subject: m.subject ?? '',
    date: (m.date ?? new Date()).toISOString(),
    messageId: m.messageId ?? null,
    inReplyTo: m.inReplyTo ?? null,
    references: refs,
    html: typeof m.html === 'string' ? m.html : null,
    text: m.text ?? null,
    attachments: m.attachments.map((a, i) => ({
      id: String(i),
      filename: a.filename || (a.contentType === 'message/rfc822' ? 'nachricht.eml' : `anhang-${i + 1}`),
      contentType: a.contentType || 'application/octet-stream',
      size: a.size ?? a.content.length,
      inline: a.contentDisposition === 'inline' || (!!a.cid && a.related === true),
      cid: a.cid ? a.cid.replace(/^<|>$/g, '') : null,
      content: a.content,
    })),
    headers: extractHeaderBlock(raw),
    ...mdnRequest(m.headers as Map<string, unknown>),
  };
}

function fmt(a: AddressDTO) {
  return a.name ? { name: a.name, address: a.address } : a.address;
}

export function newMessageId(fromAddress: string): string {
  const domain = fromAddress.split('@')[1] || 'postwerk.local';
  return `<${randomBytes(16).toString('hex')}@${domain}>`;
}

/** Baut eine RFC-5322-Nachricht. Mit keepBcc für die Ablage in "Gesendet". */
export async function buildRaw(
  msg: OutgoingMessage,
  opts: { keepBcc?: boolean; messageId?: string; date?: Date } = {},
): Promise<Buffer> {
  const composer = new MailComposer({
    from: fmt(msg.from),
    to: msg.to.map(fmt),
    cc: msg.cc.length ? msg.cc.map(fmt) : undefined,
    bcc: msg.bcc.length ? msg.bcc.map(fmt) : undefined,
    replyTo: msg.replyTo?.length ? msg.replyTo.map(fmt) : undefined,
    subject: msg.subject,
    html: msg.html || undefined,
    text: msg.text ?? htmlToText(msg.html),
    inReplyTo: msg.inReplyTo ?? undefined,
    references: msg.references?.length ? msg.references : undefined,
    messageId: opts.messageId,
    date: opts.date,
    attachments: msg.attachments.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      content: a.content,
      cid: a.cid,
      contentDisposition: a.inline ? ('inline' as const) : ('attachment' as const),
    })),
    headers: {
      'X-Mailer': 'Postwerk',
      ...(msg.autoReply ? { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' } : {}),
      ...(msg.readReceiptTo ? { 'Disposition-Notification-To': formatAddressHeader(msg.readReceiptTo) } : {}),
    },
    icalEvent: msg.icalEvent ? { method: msg.icalEvent.method, content: msg.icalEvent.content, filename: 'invite.ics' } : undefined,
  });
  const node = composer.compile();
  if (opts.keepBcc) (node as unknown as { keepBcc: boolean }).keepBcc = true;
  return node.build();
}

function formatAddressHeader(a: AddressDTO): string {
  if (!a.name) return `<${a.address}>`;
  // freie Header kodiert MailComposer nicht als Adresse → RFC 2047 selbst
  const name = /^[\x20-\x7e]*$/.test(a.name)
    ? `"${a.name.replace(/["\\]/g, '\\$&')}"`
    : `=?UTF-8?B?${Buffer.from(a.name, 'utf8').toString('base64')}?=`;
  return `${name} <${a.address}>`;
}

const MDN_TEXT = {
  de: (subject: string, date: string, to: string) =>
    `Dies ist eine Lesebestätigung für deine Nachricht an ${to}\r\n\r\nBetreff: ${subject}\r\nGesendet: ${date}\r\n\r\n` +
    'Die Nachricht wurde beim Empfänger angezeigt. Das bedeutet nicht, dass sie gelesen oder verstanden wurde.\r\n',
  en: (subject: string, date: string, to: string) =>
    `This is a read receipt for the message you sent to ${to}\r\n\r\nSubject: ${subject}\r\nSent: ${date}\r\n\r\n` +
    'The message has been displayed to the recipient. This is no guarantee that it has been read or understood.\r\n',
};

/**
 * Lesebestätigung (MDN, RFC 8098) als multipart/report bauen.
 * automatic = ohne Rückfrage gesendet (Einstellung „immer“).
 */
export async function buildMdn(opts: {
  original: ParsedMessage;
  from: AddressDTO;
  to: AddressDTO;
  automatic: boolean;
  language: 'de' | 'en';
  date?: Date;
}): Promise<Buffer> {
  const { original, from, to, language } = opts;
  const date = opts.date ?? new Date();
  const root = new MimeNode('multipart/report; report-type=disposition-notification');
  // MimeNode kodiert Adress-Header aus Objekten selbst
  const addr = (a: AddressDTO) => (a.name ? { name: a.name, address: a.address } : a.address) as unknown as string;
  root.setHeader('From', addr(from));
  root.setHeader('To', addr(to));
  root.setHeader('Subject', `${language === 'de' ? 'Lesebestätigung' : 'Read'}: ${original.subject}`);
  root.setHeader('Date', date.toUTCString().replace(/GMT/, '+0000'));
  root.setHeader('Message-ID', newMessageId(from.address));
  root.setHeader('X-Mailer', 'Postwerk');
  if (original.messageId) {
    root.setHeader('In-Reply-To', original.messageId);
    root.setHeader('References', [...original.references, original.messageId].join(' '));
  }
  root.setHeader('MIME-Version', '1.0');

  const sent = new Date(original.date).toLocaleString(language === 'de' ? 'de-DE' : 'en-GB');
  root.createChild('text/plain; charset=utf-8').setContent(MDN_TEXT[language](original.subject, sent, from.address));

  const fields = [
    'Reporting-UA: postwerk; Postwerk',
    `Final-Recipient: rfc822;${from.address}`,
    original.messageId ? `Original-Message-ID: ${original.messageId}` : null,
    `Disposition: manual-action/${opts.automatic ? 'MDN-sent-automatically' : 'MDN-sent-manually'}; displayed`,
  ].filter(Boolean);
  root
    .createChild('message/disposition-notification')
    .setHeader('Content-Transfer-Encoding', '7bit')
    .setContent(fields.join('\r\n') + '\r\n');

  root.createChild('text/rfc822-headers; charset=utf-8').setContent(original.headers.replace(/\r?\n/g, '\r\n') + '\r\n');
  return root.build();
}

/** Eingebettete Bilder (data:-URIs aus dem Editor) in CID-Anhänge umwandeln */
export function inlineDataImages(input: string): { html: string; attachments: OutgoingAttachment[] } {
  const attachments: OutgoingAttachment[] = [];
  const html = input.replace(/src="data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)"/gi, (_m, type: string, b64: string) => {
    const n = attachments.length + 1;
    const cid = `img${n}.${Date.now()}@postwerk`;
    attachments.push({
      filename: `bild-${n}.${type.split('/')[1].replace('jpeg', 'jpg').replace(/\+.*/, '')}`,
      contentType: type,
      content: Buffer.from(b64, 'base64'),
      cid,
      inline: true,
    });
    return `src="cid:${cid}"`;
  });
  return { html, attachments };
}

/** Identität, an die eine Nachricht ging (An/Cc) – oder undefined */
export function addressedIdentity(identities: IdentityDTO[], parsed: Pick<ParsedMessage, 'to' | 'cc'>): IdentityDTO | undefined {
  const recipients = new Set([...parsed.to, ...parsed.cc].map((a) => a.address.toLowerCase()));
  return identities.find((i) => recipients.has(i.email.toLowerCase()));
}

/** HTML-Fragment in ein vollständiges Dokument mit Grundformatierung einbetten */
export function wrapHtml(body: string): string {
  if (/<html[\s>]/i.test(body)) return body;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="font-family:Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1f2328">${body}</body></html>`;
}

/** Einfache HTML→Text-Umwandlung für den text/plain-Teil und Vorschauen */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/* ---------- Dekodierung einzelner Body-Teile (für IMAP-Vorschau) ---------- */

export function decodeQuotedPrintable(input: Buffer): Buffer {
  const s = input.toString('latin1').replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(s.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export function decodePart(content: Buffer, encoding?: string, charset?: string): string {
  let buf = content;
  const enc = (encoding || '').toLowerCase();
  if (enc === 'base64') buf = Buffer.from(content.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  else if (enc === 'quoted-printable') buf = decodeQuotedPrintable(content);
  try {
    return new TextDecoder((charset || 'utf-8').toLowerCase(), { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

export function makePreview(text: string, max = 200): string {
  return text
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('>'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
