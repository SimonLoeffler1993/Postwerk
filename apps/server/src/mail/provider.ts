import type { AddressDTO, MailboxDTO, MessageListDTO, MessageSort, MessageSummaryDTO, Protocol, ImapConfig, JmapConfig, EasConfig } from '@postwerk/shared';
import type { ParsedMessage } from './mime.js';
import { mailServerError } from '../lib/errors.js';

export interface AccountRecord {
  id: string;
  userId: string;
  name: string;
  email: string;
  protocol: Protocol;
  config: ImapConfig | JmapConfig | EasConfig;
  color: string;
  sortOrder: number;
}

export interface AccountSecrets {
  /** IMAP-Passwort bzw. JMAP-Passwort/Token */
  password: string;
  smtpPassword?: string;
}

export interface ListOptions {
  offset: number;
  limit: number;
  /** Sucheingabe (siehe parseSearch in @postwerk/shared) */
  search?: string;
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  /** Standard: Datum absteigend */
  sort?: MessageSort;
}

/** Suche über alle Ordner eines Postfachs */
export interface SearchOptions extends ListOptions {
  search: string;
  /** auch Papierkorb und Spam durchsuchen */
  includeTrash?: boolean;
  /** Suche abbrechen, sobald niemand mehr auf das Ergebnis wartet */
  signal?: AbortSignal;
}

export interface OutgoingAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
  cid?: string;
  inline?: boolean;
}

export interface OutgoingMessage {
  from: AddressDTO;
  to: AddressDTO[];
  cc: AddressDTO[];
  bcc: AddressDTO[];
  /** Reply-To-Header */
  replyTo?: AddressDTO[];
  subject: string;
  html: string;
  text?: string;
  inReplyTo?: string | null;
  references?: string[];
  attachments: OutgoingAttachment[];
  /** iMIP: Einladung, Antwort oder Absage als text/calendar-Teil */
  icalEvent?: { method: 'REQUEST' | 'REPLY' | 'CANCEL'; content: string };
  /** Lesebestätigung an diese Adresse anfordern (Disposition-Notification-To) */
  readReceiptTo?: AddressDTO;
  /** Empfangsbestätigung per SMTP-DSN anfordern (nur wo das Protokoll es kann) */
  dsn?: boolean;
  /** Abwesenheitsnotiz: als automatische Antwort kennzeichnen (RFC 3834) */
  autoReply?: boolean;
}

export interface SendOptions {
  /** Ursprungsnachricht als beantwortet markieren */
  replyToMessageId?: string | null;
  /** Entwurf nach dem Senden entfernen */
  draftId?: string | null;
}

export type ProviderEvent =
  | { type: 'new'; mailboxId: string; summary: MessageSummaryDTO | null }
  | { type: 'changed'; mailboxId?: string | null }
  | { type: 'status'; status: 'ok' | 'error' | 'connecting'; error?: string };

export interface AttachmentContent {
  filename: string;
  contentType: string;
  content: Buffer;
}

export interface MessageWithFlags {
  summary: MessageSummaryDTO;
  parsed: ParsedMessage;
}

/** Gemeinsame Schnittstelle für IMAP/SMTP und JMAP */
export interface MailProvider {
  readonly protocol: Protocol;
  /** Verbindung + Anmeldung prüfen (wirft bei Fehler) */
  verify(): Promise<void>;
  listMailboxes(): Promise<MailboxDTO[]>;
  createMailbox(name: string, parentId?: string | null): Promise<void>;
  renameMailbox(id: string, newName: string): Promise<void>;
  deleteMailbox(id: string): Promise<void>;
  listMessages(mailboxId: string, opts: ListOptions): Promise<MessageListDTO>;
  /** Alle Ordner durchsuchen, ohne Papierkorb und Spam (außer mit includeTrash); höchstens UNIFIED_MAX Treffer blätterbar */
  searchMessages(opts: SearchOptions): Promise<MessageListDTO>;
  getMessage(id: string): Promise<MessageWithFlags>;
  getAttachment(messageId: string, attachmentId: string): Promise<AttachmentContent>;
  setFlags(ids: string[], flags: { seen?: boolean; flagged?: boolean }): Promise<void>;
  move(ids: string[], targetMailboxId: string): Promise<void>;
  delete(ids: string[], permanent?: boolean): Promise<void>;
  send(msg: OutgoingMessage, opts?: SendOptions): Promise<void>;
  saveDraft(msg: OutgoingMessage, replaceId?: string | null): Promise<string | null>;
  /** Fertig gebaute Nachricht (Lesebestätigung, Abwesenheitsnotiz) verschicken – ohne Kopie in „Gesendet“ */
  sendRaw(raw: Buffer, from: string, to: string): Promise<void>;
  /** Angeforderte Lesebestätigung als beantwortet markieren ($MDNSent) */
  markMdnSent(id: string): Promise<void>;
  /** Änderungen beobachten (IDLE / JMAP Push). Gibt eine Abmeldefunktion zurück. */
  watch(listener: (ev: ProviderEvent) => void): () => void;
  close(): Promise<void>;
}

export const ROLE_ORDER: Record<string, number> = {
  inbox: 0,
  drafts: 1,
  sent: 2,
  archive: 3,
  junk: 4,
  trash: 5,
};

export function sortMailboxes(list: MailboxDTO[]): MailboxDTO[] {
  return list.sort((a, b) => {
    const ra = a.role ? (ROLE_ORDER[a.role] ?? 9) : 10;
    const rb = b.role ? (ROLE_ORDER[b.role] ?? 9) : 10;
    if (ra !== rb) return ra - rb;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.name.localeCompare(b.name, 'de');
  });
}

/** Ordner für die Suche im ganzen Postfach: ohne reine Gliederungsordner, Papierkorb und Spam samt Unterordnern */
export function searchableMailboxes(list: MailboxDTO[], includeTrash = false): MailboxDTO[] {
  const byId = new Map(list.map((m) => [m.id, m]));
  const discarded = (m: MailboxDTO) => {
    const seen = new Set<string>();
    for (let cur: MailboxDTO | undefined = m; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      if (cur.role === 'trash' || cur.role === 'junk') return true;
      seen.add(cur.id);
    }
    return false;
  };
  return list.filter((m) => !m.noSelect && (includeTrash || !discarded(m)));
}

export type WatchStatus = Extract<ProviderEvent, { type: 'status' }>['status'];

/**
 * Status-Meldungen eines Watchers vereinheitlichen:
 * - Fehlertexte verständlich machen (mailServerError)
 * - ein Fehler bleibt sichtbar, bis die Verbindung wirklich wieder steht
 *   („connecting“ während eines Fehlers wird nicht gemeldet)
 * - unveränderte Meldungen nicht wiederholen
 */
export function statusReporter(listener: (ev: ProviderEvent) => void) {
  let last: { status: WatchStatus; error?: string } | null = null;
  const report = (status: WatchStatus, err?: unknown) => {
    const error = status === 'error' ? mailServerError(err).message : undefined;
    if (status === 'connecting' && last?.status === 'error') return;
    if (last && last.status === status && last.error === error) return;
    last = { status, error };
    listener({ type: 'status', status, ...(error ? { error } : {}) });
  };
  // defineProperty statt Object.assign: assign würde den Getter nur einmal auslesen
  return Object.defineProperty(report, 'state', { get: () => last?.status ?? null }) as typeof report & {
    readonly state: WatchStatus | null;
  };
}
