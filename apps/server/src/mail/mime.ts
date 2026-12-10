import { simpleParser, type AddressObject, type EmailAddress } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { randomBytes } from 'node:crypto';
import type { AddressDTO, AttachmentDTO } from '@postwerk/shared';
import type { OutgoingMessage } from './provider.js';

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
    headers: { 'X-Mailer': 'Postwerk' },
    icalEvent: msg.icalEvent ? { method: msg.icalEvent.method, content: msg.icalEvent.content, filename: 'invite.ics' } : undefined,
  });
  const node = composer.compile();
  if (opts.keepBcc) (node as unknown as { keepBcc: boolean }).keepBcc = true;
  return node.build();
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
