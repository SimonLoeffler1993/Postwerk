import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* Grundtypen                                                          */
/* ------------------------------------------------------------------ */

export type Protocol = 'imap' | 'jmap' | 'eas';

/** Zugriffsrecht eines Benutzers auf ein Postfach */
export type AccountAccess = 'owner' | 'full' | 'read';
export type SharePermission = 'read' | 'full';

export type MailboxRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | null;

export interface AddressDTO {
  name?: string;
  address: string;
}

export interface UserDTO {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
  createdAt: string;
}

export interface MeDTO {
  user: UserDTO;
  csrfToken: string;
  prefs: UserPrefs;
}

export interface SetupStatusDTO {
  needsSetup: boolean;
  allowRegistration: boolean;
  version: string;
}

export interface UserPrefs {
  theme: 'light' | 'dark' | 'system';
  accent: string;
  readingPane: 'right' | 'bottom' | 'off';
  density: 'compact' | 'comfortable';
  language: 'de' | 'en';
  ribbonCollapsed: boolean;
  showNavPane: boolean;
  loadRemoteImages: boolean;
  navWidth: number;
  listWidth: number;
  /** Terminübersicht rechts in der Mail-Ansicht eingeklappt */
  agendaCollapsed: boolean;
  /** Beim Verfassen standardmäßig eine Lesebestätigung (MDN) anfordern */
  requestReadReceipt: boolean;
  /** Beim Verfassen standardmäßig eine Empfangsbestätigung (DSN) anfordern */
  requestDeliveryReceipt: boolean;
  /** Umgang mit angeforderten Lesebestätigungen eingehender Mails */
  mdnResponse: MdnResponse;
  /** Reihenfolge der Postfächer (IDs); nicht enthaltene folgen dahinter */
  accountOrder: string[];
}

export type MdnResponse = 'ask' | 'always' | 'never';

export const DEFAULT_PREFS: UserPrefs = {
  theme: 'system',
  accent: '#0F6E78',
  readingPane: 'right',
  density: 'comfortable',
  language: 'de',
  ribbonCollapsed: false,
  showNavPane: true,
  loadRemoteImages: false,
  navWidth: 260,
  listWidth: 380,
  agendaCollapsed: false,
  requestReadReceipt: false,
  requestDeliveryReceipt: false,
  mdnResponse: 'ask',
  accountOrder: [],
};

export interface ImapConfig {
  imapHost: string;
  imapPort: number;
  imapSecurity: 'tls' | 'starttls' | 'none';
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: 'tls' | 'starttls' | 'none';
  username: string;
  /** Für SMTP abweichender Benutzer – leer = wie IMAP */
  smtpUsername?: string;
  allowSelfSigned?: boolean;
}

export interface JmapConfig {
  sessionUrl: string;
  username: string;
  authType: 'basic' | 'bearer';
}

export interface EasConfig {
  /** Server-URL oder Hostname (…/Microsoft-Server-ActiveSync wird ergänzt) */
  serverUrl: string;
  /** Benutzername (DOMAIN\\user oder UPN) */
  username: string;
  authType: 'basic' | 'bearer';
  /** Geräte-ID gegenüber dem Server – wird automatisch erzeugt */
  deviceId?: string;
  allowSelfSigned?: boolean;
}

export interface AccountCapabilities {
  /** Entwürfe auf dem Server speichern */
  drafts: boolean;
  /** Ordner anlegen/umbenennen/löschen */
  folders: boolean;
  /** Empfangsbestätigung (SMTP-DSN) anforderbar – ActiveSync kennt das nicht */
  dsn: boolean;
}

export interface AccountShareDTO {
  groupId: string;
  groupName: string;
  permission: SharePermission;
}

export interface AccountDTO {
  id: string;
  name: string;
  email: string;
  protocol: Protocol;
  color: string;
  sortOrder: number;
  config: ImapConfig | JmapConfig | EasConfig;
  identities: IdentityDTO[];
  /** Signaturen des Postfachs, nach Name sortiert */
  signatures: SignatureDTO[];
  /** eigenes Postfach oder per Gruppe freigegeben */
  access: AccountAccess;
  /** Besitzer – nur bei freigegebenen Postfächern gesetzt */
  owner?: { id: string; displayName: string } | null;
  /** Freigaben – nur für Besitzer und Admins */
  shares?: AccountShareDTO[];
  capabilities: AccountCapabilities;
  /** Abwesenheitsnotiz beantwortet gerade eingehende Mails */
  autoReplyActive: boolean;
}

/** Abwesenheitsassistent eines Postfachs */
export interface AutoReplyDTO {
  enabled: boolean;
  /** ISO-Zeitpunkt; null = sofort bzw. unbegrenzt */
  startsAt: string | null;
  endsAt: string | null;
  /** leer = „Automatische Antwort: <Betreff>“ */
  subject: string;
  html: string;
  /** eingeschaltet und im gewählten Zeitraum */
  active: boolean;
  /** Absender, die in dieser Abwesenheit schon eine Antwort bekommen haben */
  repliedCount: number;
}

export interface GroupDTO {
  id: string;
  name: string;
  memberIds: string[];
}

export interface IdentityDTO {
  id: string;
  accountId: string;
  name: string;
  email: string;
  /** fest zugeordnete Signatur; null = Standard-Signatur des Postfachs */
  signatureId: string | null;
  isDefault: boolean;
  /** Standard-Antwortadresse(n) für Mails von dieser Identität */
  replyTo: AddressDTO[];
}

export interface SignatureDTO {
  id: string;
  accountId: string;
  name: string;
  html: string;
  /** beim Verfassen vorausgewählt (höchstens eine pro Postfach) */
  isDefault: boolean;
}

export interface MailboxDTO {
  id: string;
  name: string;
  parentId: string | null;
  role: MailboxRole;
  unread: number;
  total: number;
  sortOrder: number;
  /** IMAP-Hierarchietrenner oder null */
  delimiter?: string | null;
  /** vom Mailserver freigegebener Ordner (IMAP-Namespace bzw. JMAP-Fremdkonto) */
  shared?: { kind: 'other' | 'public' | 'account'; owner?: string; label?: string } | null;
  /** keine Schreibrechte (verschieben/löschen/markieren nicht möglich) */
  readOnly?: boolean;
  /** Ordner kann keine Nachrichten enthalten (nur Gliederung) */
  noSelect?: boolean;
}

export interface MessageSummaryDTO {
  id: string;
  mailboxId: string;
  threadId?: string | null;
  from: AddressDTO[];
  to: AddressDTO[];
  subject: string;
  preview: string;
  date: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
  hasAttachments: boolean;
  size: number;
  /** nur in der gemeinsamen Liste „Alle Posteingänge“ gesetzt */
  accountId?: string;
  /** angeforderte Lesebestätigung wurde bereits beantwortet (gesendet oder ignoriert) */
  mdnSent?: boolean;
}

export interface AttachmentDTO {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  inline: boolean;
  cid?: string | null;
}

export interface MessageDTO extends MessageSummaryDTO {
  cc: AddressDTO[];
  bcc: AddressDTO[];
  replyTo: AddressDTO[];
  messageIdHeader: string | null;
  inReplyTo: string | null;
  references: string[];
  /** bereits bereinigtes HTML */
  html: string | null;
  text: string | null;
  attachments: AttachmentDTO[];
  hasRemoteContent: boolean;
  /** ID des text/calendar-Teils (Einladung), falls vorhanden */
  calendarPartId?: string | null;
  /** Absender bittet um eine Lesebestätigung an diese Adresse */
  mdnRequestedBy?: AddressDTO | null;
  /** Bestätigungsadresse weicht vom Return-Path ab – nie automatisch antworten */
  mdnSuspicious?: boolean;
}

/* ---------------------------- Header-Analyse ---------------------------- */

export type HeaderCategory = 'sender' | 'auth' | 'route' | 'spam' | 'list' | 'technical' | 'other';

export interface HeaderLineDTO {
  name: string;
  value: string;
}

export type AuthResult = 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror' | 'policy';

export interface AuthCheckDTO {
  result: AuthResult | null;
  /** geprüfte Domain (smtp.mailfrom, header.d bzw. header.from) */
  domain?: string;
}

export interface ReceivedHopDTO {
  from?: string;
  by?: string;
  with?: string;
  /** ISO-Datum */
  date?: string;
  /** Sekunden seit dem vorherigen Hop */
  delaySec?: number;
}

export type FindingLevel = 'ok' | 'info' | 'warn' | 'bad';

export interface HeaderFindingDTO {
  level: FindingLevel;
  /** Übersetzungsschlüssel unter headers.finding.* */
  code: string;
  params?: Record<string, string | number>;
}

export type HeaderVerdict = 'ok' | 'suspicious' | 'spam';

export interface HeaderAnalysisDTO {
  /** unveränderter Header-Block */
  raw: string;
  /** entfaltete Header in Originalreihenfolge */
  headers: HeaderLineDTO[];
  groups: { category: HeaderCategory; headers: HeaderLineDTO[] }[];
  auth: { spf: AuthCheckDTO; dkim: AuthCheckDTO; dmarc: AuthCheckDTO };
  spam: { score: number | null; threshold: number | null; flagged: boolean | null; source: string | null };
  /** Zustellweg, ältester Hop zuerst */
  hops: ReceivedHopDTO[];
  findings: HeaderFindingDTO[];
  verdict: HeaderVerdict;
}

export interface MessageListDTO {
  items: MessageSummaryDTO[];
  total: number;
  offset: number;
  hasMore: boolean;
  /** Suche: es konnte nicht alles durchsucht werden (Ordner nicht lesbar, Server ohne Volltextsuche) */
  incomplete?: boolean;
  /** Der Abgleich mit dem Server ist gescheitert, die Liste stammt aus dem Cache (ActiveSync) */
  syncError?: string;
}

/* ---------------------------- Sortierung ---------------------------- */

export const MESSAGE_SORT_FIELDS = ['date', 'from', 'subject', 'size'] as const;
export type MessageSortField = (typeof MESSAGE_SORT_FIELDS)[number];
export type SortDirection = 'asc' | 'desc';
export interface MessageSort {
  field: MessageSortField;
  dir: SortDirection;
}
export const DEFAULT_MESSAGE_SORT: MessageSort = { field: 'date', dir: 'desc' };

/** Sortierschlüssel Absender: Name des ersten Absenders, sonst seine Adresse */
export function senderSortKey(from: AddressDTO[]): string {
  const a = from[0];
  return (a?.name?.trim() || a?.address || '').toLowerCase();
}

const textCompare = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
const dateValue = (s: string) => {
  const v = Date.parse(s);
  return Number.isNaN(v) ? 0 : v;
};

/** Vergleich zweier Nachrichten für eine Sortierung; bei Gleichstand neueste zuerst */
export function compareSummaries(
  a: Pick<MessageSummaryDTO, 'from' | 'subject' | 'date' | 'size'>,
  b: Pick<MessageSummaryDTO, 'from' | 'subject' | 'date' | 'size'>,
  sort: MessageSort = DEFAULT_MESSAGE_SORT,
): number {
  let r = 0;
  switch (sort.field) {
    case 'from':
      r = textCompare(senderSortKey(a.from), senderSortKey(b.from));
      break;
    case 'subject':
      r = textCompare(a.subject, b.subject);
      break;
    case 'size':
      r = a.size - b.size;
      break;
    case 'date':
      r = dateValue(a.date) - dateValue(b.date);
      break;
  }
  if (sort.dir === 'desc') r = -r;
  return r || dateValue(b.date) - dateValue(a.date);
}

/** Gemeinsame Liste über mehrere Postfächer; failed = Postfächer, die nicht geladen werden konnten */
export interface UnifiedMessageListDTO extends MessageListDTO {
  failed: string[];
  /** Postfächer, die nur teilweise durchsucht werden konnten */
  incompleteAccounts?: string[];
}

/** Seite von „Alle Posteingänge“ */
export interface UnifiedPageDTO extends UnifiedMessageListDTO {
  /** Positionen der nächsten Seite, je Postfach in der Reihenfolge der Anfrage; null = Ende */
  next: number[] | null;
}

/* ------------------------------- Suche ------------------------------- */

/** Längste erlaubte Sucheingabe */
export const SEARCH_MAX_LENGTH = 500;

/**
 * Zerlegte Sucheingabe. Alle Bedingungen sind mit UND verknüpft; `words` darf irgendwo
 * in der Nachricht stehen (Betreff, Absender, Empfänger, Text).
 */
export interface SearchQuery {
  words: string[];
  from: string[];
  /** Empfänger: An oder Cc */
  to: string[];
  subject: string[];
  attachment?: boolean;
  /** Kalendertage YYYY-MM-DD, beide einschließlich */
  since?: string;
  until?: string;
}

type SearchField = 'from' | 'to' | 'subject' | 'has' | 'since' | 'until';

const SEARCH_OPERATORS: Record<string, SearchField> = {
  von: 'from',
  from: 'from',
  an: 'to',
  to: 'to',
  betreff: 'subject',
  subject: 'subject',
  hat: 'has',
  has: 'has',
  seit: 'since',
  since: 'since',
  bis: 'until',
  until: 'until',
};
const SEARCH_OPERATOR_NAMES = {
  de: { from: 'von', to: 'an', subject: 'betreff', has: 'hat:anhang', since: 'seit', until: 'bis' },
  en: { from: 'from', to: 'to', subject: 'subject', has: 'has:attachment', since: 'since', until: 'until' },
} as const;

/** 2026-01-31 oder 31.1.2026 → 2026-01-31; ungültige Tage → null */
function parseSearchDate(value: string): string | null {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  const de = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value);
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]] : de ? [de[3], de[2], de[1]] : [];
  if (!y || !m || !d || Number(y) < 1000) return null;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (date.getUTCMonth() !== Number(m) - 1 || date.getUTCDate() !== Number(d)) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * Sucheingabe zerlegen: Wörter, "genaue Wortfolge" und Operatoren (von:, an:, betreff:,
 * hat:anhang, seit:, bis: – auch englisch). Unbekanntes wie „re:“ oder eine URL bleibt ein Suchwort.
 */
export function parseSearch(input: string): SearchQuery {
  const q: SearchQuery = { words: [], from: [], to: [], subject: [] };
  for (const m of input.matchAll(/(\p{L}+):"([^"]*)"|"([^"]*)"|\S+/gu)) {
    if (m[3] !== undefined) {
      if (m[3].trim()) q.words.push(m[3].trim());
      continue;
    }
    const colon = m[0].indexOf(':');
    const field = colon > 0 ? SEARCH_OPERATORS[m[0].slice(0, colon).toLowerCase()] : undefined;
    const value = (m[2] ?? (field ? m[0].slice(colon + 1) : m[0])).replace(/"/g, '').trim();
    const asWord = () => q.words.push(m[0].replace(/"/g, ''));
    if (!field) {
      if (m[0].replace(/"/g, '')) asWord();
      continue;
    }
    if (!value) continue; // Operator wird gerade erst getippt
    if (field === 'has') {
      if (/^(anhang|anhänge|attachments?)$/i.test(value)) q.attachment = true;
      else asWord();
    } else if (field === 'since' || field === 'until') {
      const day = parseSearchDate(value);
      if (day) q[field] = day;
      else asWord();
    } else q[field].push(value);
  }
  return q;
}

export function isEmptySearch(q: SearchQuery): boolean {
  return !q.words.length && !q.from.length && !q.to.length && !q.subject.length && !q.attachment && !q.since && !q.until;
}

/** Gegenstück zu parseSearch: Eingabetext aus den einzelnen Bedingungen */
export function formatSearch(q: SearchQuery, language: 'de' | 'en' = 'de'): string {
  const names = SEARCH_OPERATOR_NAMES[language];
  const quote = (v: string) => (/\s/.test(v) ? `"${v}"` : v);
  const clean = (list: string[]) => list.map((v) => v.replace(/"/g, '').trim()).filter(Boolean);
  // ein Suchwort, das wie ein Operator aussieht, bleibt nur in Anführungszeichen ein Suchwort
  const word = (v: string) => (parseSearch(v).words[0] === v ? quote(v) : `"${v}"`);
  return [
    ...clean(q.from).map((v) => `${names.from}:${quote(v)}`),
    ...clean(q.to).map((v) => `${names.to}:${quote(v)}`),
    ...clean(q.subject).map((v) => `${names.subject}:${quote(v)}`),
    ...(q.attachment ? [names.has] : []),
    ...(q.since ? [`${names.since}:${q.since}`] : []),
    ...(q.until ? [`${names.until}:${q.until}`] : []),
    ...clean(q.words).map(word),
  ].join(' ');
}

/** Beginn eines Kalendertags (Ortszeit) bzw. `days` Tage später */
export function searchDayStart(day: string, days = 0): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d + days);
}

/** Routen-Segmente der gemeinsamen Ansicht: /mail/all/inbox/:key */
export const ALL_ACCOUNTS = 'all';
export const UNIFIED_INBOX = 'inbox';
/** Höchstens so viele Treffer der ordnerübergreifenden Suche lassen sich durchblättern */
export const UNIFIED_MAX = 1000;

export interface UploadDTO {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

/** Datei oder Ordner in der Nextcloud (Dateiauswahl beim Verfassen) */
export interface NextcloudFileDTO {
  /** relativ zum Benutzerordner, z.B. "/Dokumente/a.pdf" */
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  contentType: string;
  /** ISO-Zeitpunkt der letzten Änderung (leer, falls unbekannt) */
  modified: string;
}

/** In der Nextcloud gespeicherte Anhänge (Namen können wegen vorhandener Dateien abweichen) */
export interface SavedAttachmentsDTO {
  folder: string;
  files: { name: string; path: string }[];
}

/* ------------------------------------------------------------------ */
/* Nextcloud: große Anhänge als Freigabelink                            */
/* ------------------------------------------------------------------ */

/** Voreinstellungen für Freigabelinks (pro Mail überschreibbar) */
export interface CloudShareSettings {
  /** 'edit': Empfänger dürfen die Datei überschreiben */
  permission: 'read' | 'edit';
  /** nur ansehen, kein Download */
  hideDownload: boolean;
  /** Link läuft nach X Tagen ab, null = nie */
  expireDays: number | null;
  /** 'generate': zufälliges Passwort pro Freigabe, steht in der Mail */
  password: 'none' | 'generate';
  /** Hinweis auf der Freigabeseite der Nextcloud */
  note: string;
}

export interface NextcloudSettings {
  /** Anhänge ab dieser Größe automatisch als Link versenden */
  thresholdMb: number;
  /** Zielordner in der Nextcloud */
  folder: string;
  /** selbstsigniertes TLS-Zertifikat akzeptieren */
  allowSelfSigned: boolean;
  share: CloudShareSettings;
  /** Kalender & Kontakte */
  pim: PimSettings;
}

export interface PimSettings {
  /** IDs ausgeblendeter Kalender */
  hiddenCalendars: string[];
  /** Kalender für neue Termine und angenommene Einladungen */
  defaultCalendar: string | null;
  /** Adressbuch für neue Kontakte */
  defaultAddressbook: string | null;
  /** Erinnerung für neue Termine (Minuten vorher), null = keine */
  defaultReminder: number | null;
}

export const DEFAULT_PIM_SETTINGS: PimSettings = {
  hiddenCalendars: [],
  defaultCalendar: null,
  defaultAddressbook: null,
  defaultReminder: 15,
};

export const DEFAULT_NEXTCLOUD_SETTINGS: NextcloudSettings = {
  thresholdMb: 10,
  folder: '/Postwerk-Anhänge',
  allowSelfSigned: false,
  share: { permission: 'read', hideDownload: false, expireDays: 14, password: 'none', note: '' },
  pim: DEFAULT_PIM_SETTINGS,
};

/** Vorgaben des Nextcloud-Servers für Freigabelinks */
export interface NextcloudPolicyDTO {
  passwordEnforced: boolean;
  expireEnforced: boolean;
  /** höchstens zulässige bzw. voreingestellte Ablaufzeit in Tagen */
  expireMaxDays: number | null;
}

export interface NextcloudStatusDTO {
  connected: boolean;
  serverUrl?: string;
  loginName?: string;
  settings: NextcloudSettings;
  /** null = nicht verbunden oder Server nicht erreichbar */
  policy: NextcloudPolicyDTO | null;
  /** Größenlimit für normale Anhänge (MB) */
  maxUploadMb: number;
  /** Größenlimit für Anhänge, die als Link versendet werden (MB) */
  maxCloudUploadMb: number;
}

export interface NextcloudLoginDTO {
  flowId: string;
  /** im Browser öffnen: dort meldet sich der Benutzer bei der Nextcloud an */
  loginUrl: string;
}

/* ------------------------------------------------------------------ */
/* Kalender & Kontakte (CalDAV/CardDAV der Nextcloud)                   */
/* ------------------------------------------------------------------ */

export interface CalendarDTO {
  id: string;
  name: string;
  /** #rrggbb */
  color: string;
  /** geteilter Kalender ohne Schreibrecht */
  readOnly: boolean;
  /** Herkunft (Nextcloud oder Name des CalDAV-Kontos) */
  source: string;
}

export type PartStat = 'NEEDS-ACTION' | 'ACCEPTED' | 'TENTATIVE' | 'DECLINED' | 'DELEGATED';
export type AttendeeRole = 'REQ-PARTICIPANT' | 'OPT-PARTICIPANT' | 'CHAIR' | 'NON-PARTICIPANT';

export interface AttendeeDTO {
  address: string;
  name?: string;
  partstat: PartStat;
  role: AttendeeRole;
}

export interface RecurrenceDTO {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  /** Wochentage bei WEEKLY: MO, TU, WE, TH, FR, SA, SU */
  byDay?: string[];
  /** letztes Datum (YYYY-MM-DD) */
  until?: string | null;
  count?: number | null;
}

/**
 * Zeitangaben: Termine mit Uhrzeit als ISO-Zeitpunkt (UTC), ganztägige als YYYY-MM-DD.
 * Bei ganztägigen Terminen ist `end` exklusiv (Tag nach dem letzten Tag), wie in iCalendar.
 */
export interface EventInstanceDTO {
  id: string;
  calendarId: string;
  uid: string;
  /** Kennung des Einzeltermins einer Serie (iCal-RECURRENCE-ID), sonst null */
  recurrenceId: string | null;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  color: string;
  recurring: boolean;
  readOnly: boolean;
  hasAttendees: boolean;
  /** eigene Teilnahme, falls eingeladen */
  myPartstat: PartStat | null;
}

export interface EventDTO {
  id: string;
  calendarId: string;
  etag: string;
  uid: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  /** IANA-Zeitzone des Termins (null = UTC/schwebend) */
  timezone: string | null;
  location: string;
  description: string;
  recurrence: RecurrenceDTO | null;
  /** Wiederholungsregel, die die Oberfläche nicht abbilden kann (bleibt beim Speichern erhalten) */
  recurrenceCustom: string | null;
  /** angezeigter Einzeltermin einer Serie */
  recurrenceId: string | null;
  reminderMinutes: number | null;
  organizer: AddressDTO | null;
  attendees: AttendeeDTO[];
  sequence: number;
  readOnly: boolean;
}

export interface AddressbookDTO {
  id: string;
  name: string;
  readOnly: boolean;
  /** Herkunft (Nextcloud oder Name des CardDAV-Kontos) */
  source: string;
}

/** Fremdes CalDAV-/CardDAV-Konto (zusätzlich zur Nextcloud) */
export interface DavAccountDTO {
  id: string;
  name: string;
  serverUrl: string;
  username: string;
  allowSelfSigned: boolean;
  /** CalDAV gefunden */
  hasCalendars: boolean;
  /** CardDAV gefunden */
  hasContacts: boolean;
}

/** Kalender & Kontakte: verfügbare Quellen und Einstellungen */
export interface PimStatusDTO {
  /** mindestens eine Quelle (Nextcloud oder DAV-Konto) vorhanden */
  available: boolean;
  /** mindestens eine Quelle mit Kalendern */
  calendars: boolean;
  /** mindestens eine Quelle mit Adressbüchern */
  contacts: boolean;
  nextcloud: boolean;
  accounts: DavAccountDTO[];
  settings: PimSettings;
}

export interface TypedValue {
  /** z.B. home, work, cell – frei */
  type: string;
  value: string;
}

export interface PostalAddressDTO {
  type: string;
  street: string;
  city: string;
  region: string;
  postcode: string;
  country: string;
}

export interface ContactNameDTO {
  given: string;
  family: string;
  additional: string;
  prefix: string;
  suffix: string;
}

export interface ContactDTO {
  id: string;
  addressbookId: string;
  etag: string;
  uid: string;
  /** Anzeigename */
  fn: string;
  name: ContactNameDTO;
  org: string;
  title: string;
  emails: TypedValue[];
  phones: TypedValue[];
  addresses: PostalAddressDTO[];
  /** YYYY-MM-DD bzw. --MM-DD ohne Jahr */
  birthday: string | null;
  url: string;
  note: string;
  /** Gruppen (CATEGORIES) */
  groups: string[];
  /** data:-URI oder URL (nur in der Einzelansicht) */
  photo: string | null;
  readOnly: boolean;
}

export interface ContactHitDTO {
  name?: string;
  address: string;
  contactId: string;
  addressbookId: string;
}

/** Vorschlag für den Ort eines Termins */
export interface PlaceDTO {
  /** wird ins Feld übernommen */
  label: string;
  /** Zusatz in der Liste, z.B. der Name des Kontakts */
  detail?: string;
}

export interface InvitationDTO {
  method: string;
  uid: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  description: string;
  recurring: boolean;
  organizer: AddressDTO | null;
  attendees: AttendeeDTO[];
  /** eigene Adresse unter den Teilnehmern (über die Identitäten des Kontos) */
  myAddress: string | null;
  myPartstat: PartStat | null;
  /** bei METHOD:REPLY: der antwortende Teilnehmer */
  replyFrom: AttendeeDTO | null;
  /** Termin liegt bereits im Kalender */
  existing: { calendarId: string; eventId: string; myPartstat: PartStat | null } | null;
  /** die Einladung ist älter als der gespeicherte Termin */
  outdated: boolean;
  conflicts: EventInstanceDTO[];
  /** Nextcloud verbunden (sonst nur Anzeige) */
  connected: boolean;
}

export interface AutoconfigResultDTO {
  jmap?: { sessionUrl: string } | null;
  imap?: Omit<ImapConfig, 'username'> | null;
  eas?: { serverUrl: string } | null;
  source: string[];
}

export interface PushConfigDTO {
  publicKey: string;
}

/* ------------------------------------------------------------------ */
/* Echtzeit-Events (Server → Browser via WebSocket)                     */
/* ------------------------------------------------------------------ */

export type RealtimeEvent =
  | { type: 'hello'; userId: string }
  | { type: 'mailbox.changed'; accountId: string; mailboxId?: string | null }
  | { type: 'message.new'; accountId: string; mailboxId: string; summary?: MessageSummaryDTO | null }
  | { type: 'account.status'; accountId: string; status: 'ok' | 'error' | 'connecting'; error?: string }
  | { type: 'accounts.changed' };

/* ------------------------------------------------------------------ */
/* Validierungsschemas (Requests)                                       */
/* ------------------------------------------------------------------ */

const security = z.enum(['tls', 'starttls', 'none']);

export const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});

export const setupSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z0-9._@-]+$/),
  displayName: z.string().trim().max(100).optional(),
  password: z.string().min(8).max(256),
});

export const createUserSchema = setupSchema.extend({
  isAdmin: z.boolean().optional(),
});

export const updateUserSchema = z.object({
  displayName: z.string().trim().max(100).optional(),
  password: z.string().min(8).max(256).optional(),
  isAdmin: z.boolean().optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(256),
});

export const imapConfigSchema = z.object({
  imapHost: z.string().trim().min(1),
  imapPort: z.coerce.number().int().min(1).max(65535),
  imapSecurity: security,
  smtpHost: z.string().trim().min(1),
  smtpPort: z.coerce.number().int().min(1).max(65535),
  smtpSecurity: security,
  username: z.string().trim().min(1),
  smtpUsername: z.string().trim().optional(),
  allowSelfSigned: z.boolean().optional(),
});

export const jmapConfigSchema = z.object({
  sessionUrl: z.string().trim().url(),
  username: z.string().trim().default(''),
  authType: z.enum(['basic', 'bearer']),
});

export const easConfigSchema = z.object({
  serverUrl: z.string().trim().min(1).max(500),
  username: z.string().trim().min(1).max(200),
  authType: z.enum(['basic', 'bearer']).default('basic'),
  deviceId: z
    .string()
    .regex(/^[A-Za-z0-9]{1,32}$/)
    .optional(),
  allowSelfSigned: z.boolean().optional(),
});

/** Palette für Postfach-Farben (automatische Vergabe und Auswahl im Editor) */
export const ACCOUNT_COLORS = ['#0F6E78', '#6D4AFF', '#C2410C', '#2F7D32', '#9F1D35', '#1D4ED8', '#A16207', '#475569'];
export const accountColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const accountInputSchema = z.discriminatedUnion('protocol', [
  z.object({
    protocol: z.literal('imap'),
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email(),
    color: accountColorSchema.optional(),
    config: imapConfigSchema,
    password: z.string().optional(),
    smtpPassword: z.string().optional(),
  }),
  z.object({
    protocol: z.literal('jmap'),
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email(),
    color: accountColorSchema.optional(),
    config: jmapConfigSchema,
    password: z.string().optional(),
  }),
  z.object({
    protocol: z.literal('eas'),
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email(),
    color: accountColorSchema.optional(),
    config: easConfigSchema,
    password: z.string().optional(),
  }),
]);
export type AccountInput = z.infer<typeof accountInputSchema>;

export const groupInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  memberIds: z.array(z.string()).max(1000).optional(),
});

export const groupMembersSchema = z.object({
  memberIds: z.array(z.string()).max(1000),
});

export const accountSharesSchema = z.object({
  shares: z
    .array(z.object({ groupId: z.string().min(1), permission: z.enum(['read', 'full']) }))
    .max(200),
});

const addressSchema = z.object({
  name: z.string().optional(),
  address: z.string().trim().email(),
});

export const identityInputSchema = z.object({
  name: z.string().trim().max(100),
  email: z.string().trim().email(),
  /** null = Standard des Postfachs, fehlt = unverändert */
  signatureId: z.string().min(1).max(100).nullable().optional(),
  isDefault: z.boolean().optional(),
  replyTo: z.array(addressSchema).max(10).default([]),
});

export const signatureInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  html: z.string().trim().min(1).max(500_000),
  /** fehlt = unverändert */
  isDefault: z.boolean().optional(),
});

const instant = z.iso.datetime({ offset: true }).nullable().default(null);

export const autoReplyInputSchema = z
  .object({
    enabled: z.boolean(),
    startsAt: instant,
    endsAt: instant,
    subject: z
      .string()
      .trim()
      .max(200)
      .regex(/^[^\r\n]*$/)
      .default(''),
    html: z.string().trim().max(1_000_000),
  })
  .refine((v) => !v.enabled || htmlHasContent(v.html), { path: ['html'], message: 'Für die Abwesenheitsnotiz fehlt der Text' })
  .refine((v) => !v.startsAt || !v.endsAt || Date.parse(v.endsAt) > Date.parse(v.startsAt), {
    path: ['endsAt'],
    message: 'Das Ende muss nach dem Beginn liegen',
  });
export type AutoReplyInput = z.input<typeof autoReplyInputSchema>;

/** Enthält das HTML sichtbaren Text oder ein Bild? (der Editor liefert leer „<p></p>“) */
export function htmlHasContent(html: string): boolean {
  return /<img\b/i.test(html) || !!html.replace(/<[^>]*>|&nbsp;/g, '').trim();
}

export const cloudShareSchema = z.object({
  permission: z.enum(['read', 'edit']),
  hideDownload: z.boolean(),
  expireDays: z.number().int().min(1).max(365).nullable(),
  password: z.enum(['none', 'generate']),
  note: z.string().max(1000),
});

export const nextcloudSettingsSchema = z.object({
  thresholdMb: z.number().min(0.1).max(100_000),
  folder: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((v) => !v.split('/').some((seg) => seg === '..'), 'Ungültiger Ordner'),
  allowSelfSigned: z.boolean(),
  share: cloudShareSchema,
  /** fehlt = bisherige Kalender-/Kontakt-Einstellungen behalten */
  pim: z.lazy(() => pimSettingsSchema).optional(),
});

export const pimSettingsSchema = z.object({
  hiddenCalendars: z.array(z.string().max(500)).max(200),
  defaultCalendar: z.string().max(500).nullable(),
  defaultAddressbook: z.string().max(500).nullable(),
  defaultReminder: z.number().int().min(0).max(40_320).nullable(),
});

export const davAccountInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  serverUrl: z.string().trim().url().max(500),
  username: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(500),
  allowSelfSigned: z.boolean().default(false),
});
export type DavAccountInput = z.input<typeof davAccountInputSchema>;

/** Ändern: Passwort leer/fehlend = bisheriges behalten */
export const davAccountUpdateSchema = davAccountInputSchema.extend({ password: z.string().max(500).optional() });
export type DavAccountUpdate = z.input<typeof davAccountUpdateSchema>;

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const localDateTimeRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

export const recurrenceSchema = z.object({
  freq: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']),
  interval: z.number().int().min(1).max(999),
  byDay: z.array(z.enum(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])).max(7).optional(),
  until: z.string().regex(dateRe).nullable().optional(),
  count: z.number().int().min(1).max(5000).nullable().optional(),
});

export const attendeeInputSchema = z.object({
  address: z.string().trim().email(),
  name: z.string().max(300).optional(),
  role: z.enum(['REQ-PARTICIPANT', 'OPT-PARTICIPANT', 'CHAIR', 'NON-PARTICIPANT']).optional(),
});

/**
 * Termin speichern. `start`/`end`: ganztägig YYYY-MM-DD (end exklusiv),
 * sonst lokale Uhrzeit YYYY-MM-DDTHH:mm in `timezone`.
 */
export const eventInputSchema = z
  .object({
    title: z.string().trim().max(500).default(''),
    allDay: z.boolean(),
    start: z.string(),
    end: z.string(),
    timezone: z.string().max(100).default('UTC'),
    location: z.string().max(1000).default(''),
    description: z.string().max(50_000).default(''),
    /** null = keine Wiederholung; fehlt = bisherige Regel behalten */
    recurrence: recurrenceSchema.nullable().optional(),
    reminderMinutes: z.number().int().min(0).max(40_320).nullable().default(null),
    attendees: z.array(attendeeInputSchema).max(200).default([]),
  })
  .refine((e) => (e.allDay ? dateRe.test(e.start) && dateRe.test(e.end) : localDateTimeRe.test(e.start) && localDateTimeRe.test(e.end)), 'Ungültige Zeitangabe')
  .refine((e) => e.end >= e.start, 'Das Ende liegt vor dem Beginn');
export type EventInput = z.infer<typeof eventInputSchema>;

export const eventSaveSchema = z.object({
  event: eventInputSchema,
  /** anderer Kalender = Termin verschieben */
  calendarId: z.string().max(500).optional(),
  /** bei Serien: nur diesen Einzeltermin oder alle */
  scope: z.enum(['all', 'this']).default('all'),
  recurrenceId: z.string().max(100).nullable().optional(),
  /** Einladungen an die Teilnehmer über dieses Konto senden */
  invite: z.object({ accountId: z.string(), identityId: z.string().optional() }).nullable().optional(),
});

/**
 * Nur Beginn/Ende eines Termins ändern (Ziehen im Kalender) – alles andere bleibt.
 * Bei Serien mit scope 'all' wird der Serienbeginn um dieselbe Differenz verschoben.
 */
export const eventTimeSchema = z
  .object({
    allDay: z.boolean(),
    start: z.string(),
    end: z.string(),
    timezone: z.string().max(100).default('UTC'),
    scope: z.enum(['all', 'this']).default('all'),
    recurrenceId: z.string().max(100).nullable().optional(),
    etag: z.string().optional(),
    /** Teilnehmer über die Änderung informieren (nur als Organisator) */
    notify: z.boolean().default(false),
  })
  .refine((e) => (e.allDay ? dateRe.test(e.start) && dateRe.test(e.end) : localDateTimeRe.test(e.start) && localDateTimeRe.test(e.end)), 'Ungültige Zeitangabe')
  .refine((e) => e.end >= e.start, 'Das Ende liegt vor dem Beginn');
export type EventTimeInput = z.input<typeof eventTimeSchema>;

export const contactInputSchema = z.object({
  fn: z.string().trim().max(500).default(''),
  name: z
    .object({
      given: z.string().max(200).default(''),
      family: z.string().max(200).default(''),
      additional: z.string().max(200).default(''),
      prefix: z.string().max(100).default(''),
      suffix: z.string().max(100).default(''),
    })
    .default({ given: '', family: '', additional: '', prefix: '', suffix: '' }),
  org: z.string().max(500).default(''),
  title: z.string().max(500).default(''),
  emails: z.array(z.object({ type: z.string().max(50).default(''), value: z.string().trim().email() })).max(50).default([]),
  phones: z.array(z.object({ type: z.string().max(50).default(''), value: z.string().trim().min(1).max(100) })).max(50).default([]),
  addresses: z
    .array(
      z.object({
        type: z.string().max(50).default(''),
        street: z.string().max(500).default(''),
        city: z.string().max(200).default(''),
        region: z.string().max(200).default(''),
        postcode: z.string().max(50).default(''),
        country: z.string().max(200).default(''),
      }),
    )
    .max(20)
    .default([]),
  birthday: z
    .string()
    .regex(/^(\d{4}|--)-?\d{2}-\d{2}$/)
    .nullable()
    .default(null),
  url: z.string().max(2000).default(''),
  note: z.string().max(50_000).default(''),
  groups: z.array(z.string().max(200)).max(50).default([]),
});
export type ContactInput = z.infer<typeof contactInputSchema>;

export const invitationRespondSchema = z.object({
  partstat: z.enum(['ACCEPTED', 'TENTATIVE', 'DECLINED']),
  calendarId: z.string().max(500).optional(),
  comment: z.string().max(2000).optional(),
});

export const nextcloudLoginSchema = z.object({
  serverUrl: z.string().trim().url().max(500),
  allowSelfSigned: z.boolean().optional(),
});

export const nextcloudImportSchema = z.object({ path: z.string().min(1).max(2000) });

/** Anhänge einer empfangenen Nachricht in einem Nextcloud-Ordner speichern */
export const saveAttachmentsSchema = z.object({
  attachmentIds: z.array(z.string().min(1)).min(1).max(100),
  /** Zielordner relativ zum Benutzerordner, "/" = oberste Ebene */
  folder: z.string().min(1).max(2000),
});

export const draftSchema = z.object({
  identityId: z.string().optional(),
  to: z.array(addressSchema).default([]),
  cc: z.array(addressSchema).default([]),
  bcc: z.array(addressSchema).default([]),
  /** Antworten an – fehlt das Feld, gilt der Wert der Identität; [] = kein Reply-To */
  replyTo: z.array(addressSchema).max(10).optional(),
  subject: z.string().max(1000).default(''),
  html: z
    .string()
    .max(10_000_000, { message: 'Der Text ist zu groß (über 10 MB, meist durch eingefügte Bilder) – große Bilder bitte als Anhang hinzufügen' })
    .default(''),
  text: z.string().max(10_000_000).optional(),
  inReplyTo: z.string().nullable().optional(),
  references: z.array(z.string()).optional(),
  /** IDs aus /api/uploads – als normaler Anhang */
  uploads: z.array(z.string()).default([]),
  /** IDs aus /api/uploads – beim Senden in die Nextcloud laden und als Link einfügen */
  cloudUploads: z.array(z.string()).default([]),
  /** Dateien, die schon in der Nextcloud liegen (Pfade) – beim Senden direkt freigeben */
  cloudFiles: z.array(z.string().min(1).max(2000)).max(50).default([]),
  /** Abweichende Freigabe-Optionen nur für diese Mail */
  cloudShare: cloudShareSchema.partial().optional(),
  /** Anhänge einer bestehenden Nachricht übernehmen (Weiterleiten) */
  forwardAttachments: z
    .object({ messageId: z.string(), attachmentIds: z.array(z.string()) })
    .nullable()
    .optional(),
  /** beim Antworten: Ursprungsnachricht als beantwortet markieren */
  replyToMessageId: z.string().nullable().optional(),
  /** bestehender Entwurf, der ersetzt/gelöscht werden soll */
  draftId: z.string().nullable().optional(),
  /** Lesebestätigung anfordern (Disposition-Notification-To) */
  requestReadReceipt: z.boolean().optional(),
  /** Empfangsbestätigung anfordern (SMTP-DSN) */
  requestDeliveryReceipt: z.boolean().optional(),
});
export type DraftInput = z.infer<typeof draftSchema>;

export const flagsSchema = z.object({
  ids: z.array(z.string()).min(1).max(1000),
  seen: z.boolean().optional(),
  flagged: z.boolean().optional(),
});

export const mdnSchema = z.object({
  action: z.enum(['send', 'ignore']),
  /** ohne Rückfrage gesendet (Einstellung „immer“) – nur bei unverdächtigen Anforderungen erlaubt */
  automatic: z.boolean().optional(),
});

export const moveSchema = z.object({
  ids: z.array(z.string()).min(1).max(1000),
  targetMailboxId: z.string().min(1),
});

export const deleteSchema = z.object({
  ids: z.array(z.string()).min(1).max(1000),
  permanent: z.boolean().optional(),
});

export const createMailboxSchema = z.object({
  name: z.string().trim().min(1).max(200),
  parentId: z.string().nullable().optional(),
});

export const pushSubscriptionSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
});

/** Textbaustein zum Einfügen beim Verfassen (HTML im Schema des Mail-Editors) */
export interface SnippetDTO {
  id: string;
  name: string;
  html: string;
  /** Wie oft der Baustein beim Verfassen eingefügt wurde */
  useCount: number;
  /** Zeitpunkt der letzten Verwendung (ISO) */
  lastUsedAt: string | null;
}

export const snippetSchema = z.object({
  name: z.string().trim().min(1).max(100),
  html: z.string().max(500_000),
});

export const prefsSchema = z
  .object({
    theme: z.enum(['light', 'dark', 'system']),
    accent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    readingPane: z.enum(['right', 'bottom', 'off']),
    density: z.enum(['compact', 'comfortable']),
    language: z.enum(['de', 'en']),
    ribbonCollapsed: z.boolean(),
    showNavPane: z.boolean(),
    loadRemoteImages: z.boolean(),
    navWidth: z.number().int().min(160).max(600),
    listWidth: z.number().int().min(240).max(900),
    agendaCollapsed: z.boolean(),
    requestReadReceipt: z.boolean(),
    requestDeliveryReceipt: z.boolean(),
    mdnResponse: z.enum(['ask', 'always', 'never']),
    accountOrder: z.array(z.string().max(100)).max(500),
  })
  .partial();

/** Postfächer umsortieren */
export const accountOrderSchema = z.object({ ids: z.array(z.string().max(100)).max(500) });

/* ------------------------------------------------------------------ */
/* Hilfsfunktionen                                                     */
/* ------------------------------------------------------------------ */

export function formatAddress(a: AddressDTO): string {
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

/** Parst "Name <a@b.de>, c@d.de" in Adressobjekte (tolerant). */
export function parseAddressList(input: string): AddressDTO[] {
  const out: AddressDTO[] = [];
  const parts = input.split(/[,;](?=(?:[^"]*"[^"]*")*[^"]*$)/);
  for (const raw of parts) {
    const p = raw.trim();
    if (!p) continue;
    const m = p.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
    if (m) out.push({ name: m[1].trim() || undefined, address: m[2].trim() });
    else out.push({ address: p });
  }
  return out;
}

/** Inhalt eines mailto:-Links; Empfänger als Adresslisten für parseAddressList */
export interface MailtoFields {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
}

/**
 * Zerlegt einen mailto:-Link (RFC 6068). Anders als in Formulardaten ist „+“ ein normales Zeichen.
 * Andere Felder (z. B. attach) werden bewusst ignoriert.
 */
export function parseMailto(url: string): MailtoFields {
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const rest = url.trim().replace(/^mailto:/i, '').replace(/#.*$/s, '');
  const q = rest.indexOf('?');
  const out: MailtoFields = { to: decode(q < 0 ? rest : rest.slice(0, q)), cc: '', bcc: '', subject: '', body: '' };
  if (q < 0) return out;
  for (const part of rest.slice(q + 1).split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = decode(part.slice(0, eq)).toLowerCase();
    const value = decode(part.slice(eq + 1));
    if (key === 'to' || key === 'cc' || key === 'bcc') out[key] = [out[key], value].filter(Boolean).join(', ');
    else if (key === 'subject') out.subject = value.replace(/[\r\n]+/g, ' ');
    else if (key === 'body') out.body = out.body ? `${out.body}\n${value}` : value;
  }
  return out;
}

export const APP_NAME = 'Postwerk';

export * from './cloudLinks';
