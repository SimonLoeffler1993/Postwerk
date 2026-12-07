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
}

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
  /** eigenes Postfach oder per Gruppe freigegeben */
  access: AccountAccess;
  /** Besitzer – nur bei freigegebenen Postfächern gesetzt */
  owner?: { id: string; displayName: string } | null;
  /** Freigaben – nur für Besitzer und Admins */
  shares?: AccountShareDTO[];
  capabilities: AccountCapabilities;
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
  signatureHtml: string;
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
}

export interface MessageListDTO {
  items: MessageSummaryDTO[];
  total: number;
  offset: number;
  hasMore: boolean;
}

export interface UploadDTO {
  id: string;
  filename: string;
  contentType: string;
  size: number;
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
}

export const DEFAULT_NEXTCLOUD_SETTINGS: NextcloudSettings = {
  thresholdMb: 10,
  folder: '/Postwerk-Anhänge',
  allowSelfSigned: false,
  share: { permission: 'read', hideDownload: false, expireDays: 14, password: 'none', note: '' },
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

export const accountInputSchema = z.discriminatedUnion('protocol', [
  z.object({
    protocol: z.literal('imap'),
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email(),
    color: z.string().max(20).optional(),
    config: imapConfigSchema,
    password: z.string().optional(),
    smtpPassword: z.string().optional(),
  }),
  z.object({
    protocol: z.literal('jmap'),
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email(),
    color: z.string().max(20).optional(),
    config: jmapConfigSchema,
    password: z.string().optional(),
  }),
  z.object({
    protocol: z.literal('eas'),
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email(),
    color: z.string().max(20).optional(),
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

export const identityInputSchema = z.object({
  name: z.string().trim().max(100),
  email: z.string().trim().email(),
  signatureHtml: z.string().max(50_000).default(''),
  isDefault: z.boolean().optional(),
});

const addressSchema = z.object({
  name: z.string().optional(),
  address: z.string().trim().email(),
});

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
});

export const nextcloudLoginSchema = z.object({
  serverUrl: z.string().trim().url().max(500),
  allowSelfSigned: z.boolean().optional(),
});

export const draftSchema = z.object({
  identityId: z.string().optional(),
  to: z.array(addressSchema).default([]),
  cc: z.array(addressSchema).default([]),
  bcc: z.array(addressSchema).default([]),
  subject: z.string().max(1000).default(''),
  html: z.string().max(10_000_000).default(''),
  text: z.string().max(10_000_000).optional(),
  inReplyTo: z.string().nullable().optional(),
  references: z.array(z.string()).optional(),
  /** IDs aus /api/uploads – als normaler Anhang */
  uploads: z.array(z.string()).default([]),
  /** IDs aus /api/uploads – beim Senden in die Nextcloud laden und als Link einfügen */
  cloudUploads: z.array(z.string()).default([]),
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
});
export type DraftInput = z.infer<typeof draftSchema>;

export const flagsSchema = z.object({
  ids: z.array(z.string()).min(1).max(1000),
  seen: z.boolean().optional(),
  flagged: z.boolean().optional(),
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
  })
  .partial();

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

export const APP_NAME = 'Postwerk';
