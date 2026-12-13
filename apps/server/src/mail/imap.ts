import { ImapFlow, type FetchMessageObject, type MessageStructureObject, type SearchObject } from 'imapflow';
import nodemailer from 'nodemailer';
import type { FastifyBaseLogger } from 'fastify';
import {
  compareSummaries,
  DEFAULT_MESSAGE_SORT,
  parseSearch,
  UNIFIED_MAX,
  type AddressDTO,
  type ImapConfig,
  type MailboxDTO,
  type MailboxRole,
  type MessageListDTO,
  type MessageSort,
  type MessageSummaryDTO,
} from '@postwerk/shared';
import {
  searchableMailboxes,
  sortMailboxes,
  type AccountRecord,
  type AccountSecrets,
  type AttachmentContent,
  type ListOptions,
  type MailProvider,
  type MessageWithFlags,
  type OutgoingMessage,
  type ProviderEvent,
  type SearchOptions,
  type SendOptions,
  statusReporter,
} from './provider.js';
import { buildRaw, decodePart, htmlToText, makePreview, newMessageId, parseRaw, type ParsedMessage } from './mime.js';
import { LruCache } from '../lib/lru.js';
import { HttpError } from '../lib/errors.js';

/* ------------------------- ID-Kodierung ------------------------- */

export function encodeMsgId(path: string, uid: number): string {
  return Buffer.from(`${uid}\n${path}`, 'utf8').toString('base64url');
}

export function decodeMsgId(id: string): { path: string; uid: number } {
  const raw = Buffer.from(id, 'base64url').toString('utf8');
  const nl = raw.indexOf('\n');
  const uid = Number(raw.slice(0, nl));
  if (nl < 1 || !Number.isInteger(uid)) throw new HttpError(400, 'Ungültige Nachrichten-ID');
  return { uid, path: raw.slice(nl + 1) };
}

function groupByPath(ids: string[]): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const id of ids) {
    const { path, uid } = decodeMsgId(id);
    if (!map.has(path)) map.set(path, []);
    map.get(path)!.push(uid);
  }
  return map;
}

const SPECIAL_USE: Record<string, MailboxRole> = {
  '\\Inbox': 'inbox',
  '\\Sent': 'sent',
  '\\Drafts': 'drafts',
  '\\Trash': 'trash',
  '\\Junk': 'junk',
  '\\Archive': 'archive',
};

/* --------------------- Freigegebene Namespaces --------------------- */

/** Nicht-persönlicher IMAP-Namespace (RFC 2342): andere Benutzer oder öffentliche Ordner */
export interface SharedNamespace {
  kind: 'other' | 'public';
  /** z.B. "Other Users/" oder "#shared." – immer mit Trennzeichen am Ende */
  prefix: string;
  delimiter: string;
}

type NamespaceList = { prefix?: string | null; delimiter?: string | null }[] | false | undefined;

export function sharedNamespaces(ns?: { other?: NamespaceList; shared?: NamespaceList } | null): SharedNamespace[] {
  const out: SharedNamespace[] = [];
  const add = (list: NamespaceList, kind: SharedNamespace['kind']) => {
    for (const n of list || []) {
      const delimiter = n.delimiter || '/';
      let prefix = n.prefix ?? '';
      if (!prefix) continue; // leerer Präfix wäre der persönliche Bereich
      if (!prefix.endsWith(delimiter)) prefix += delimiter;
      out.push({ kind, prefix, delimiter });
    }
  };
  add(ns?.other, 'other');
  add(ns?.shared, 'public');
  return out;
}

/** Zu welchem freigegebenen Bereich gehört ein Pfad? (null = persönlich) */
export function classifySharedPath(
  path: string,
  namespaces: SharedNamespace[],
): { ns: SharedNamespace; owner?: string; rootPath: string } | null {
  const ns = namespaces.find((n) => path.startsWith(n.prefix) || path === n.prefix.slice(0, -n.delimiter.length));
  if (!ns) return null;
  if (ns.kind === 'public') return { ns, rootPath: ns.prefix.slice(0, -ns.delimiter.length) };
  const owner = path.slice(ns.prefix.length).split(ns.delimiter)[0];
  return { ns, owner: owner || undefined, rootPath: owner ? ns.prefix + owner : ns.prefix.slice(0, -ns.delimiter.length) };
}

/** Rechte-String aus MYRIGHTS (RFC 4314) → schreibgeschützt? */
export function rightsReadOnly(rights: string | null): boolean {
  if (rights === null) return false;
  // i = einfügen (verschieben hinein), t = löschen markieren, e = expunge
  return !/[ite]/.test(rights);
}

/* ------------------------ Hilfsfunktionen ------------------------ */

function addr(list?: { name?: string; address?: string }[]): AddressDTO[] {
  return (list ?? [])
    .filter((a) => a.address)
    .map((a) => ({ name: a.name || undefined, address: a.address! }));
}

function hasAttachments(node?: MessageStructureObject): boolean {
  if (!node) return false;
  if (node.childNodes?.length) return node.childNodes.some(hasAttachments);
  const type = (node.type || '').toLowerCase();
  if (node.disposition?.toLowerCase() === 'attachment') return true;
  if (type.startsWith('text/') || type.startsWith('multipart/')) return false;
  // Inline-Bilder mit Content-ID gelten nicht als Anhang
  if (node.id || node.disposition?.toLowerCase() === 'inline') return false;
  return true;
}

/** Ersten lesbaren Textteil für die Vorschau finden */
function findPreviewPart(node?: MessageStructureObject): MessageStructureObject | null {
  if (!node) return null;
  const stack: MessageStructureObject[] = [node];
  let html: MessageStructureObject | null = null;
  while (stack.length) {
    const n = stack.shift()!;
    if (n.childNodes?.length) {
      stack.unshift(...n.childNodes);
      continue;
    }
    if (n.disposition?.toLowerCase() === 'attachment') continue;
    const t = (n.type || '').toLowerCase();
    if (t === 'text/plain') return n;
    if (t === 'text/html' && !html) html = n;
  }
  return html;
}

function toSummary(msg: FetchMessageObject, path: string): MessageSummaryDTO {
  const flags = msg.flags ?? new Set<string>();
  const env = msg.envelope;
  const date = env?.date ? new Date(env.date) : msg.internalDate ? new Date(msg.internalDate) : new Date(0);
  return {
    id: encodeMsgId(path, msg.uid),
    mailboxId: path,
    threadId: msg.threadId ?? null,
    from: addr(env?.from),
    to: addr(env?.to),
    subject: env?.subject ?? '',
    preview: '',
    date: (isNaN(date.getTime()) ? new Date(0) : date).toISOString(),
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    answered: flags.has('\\Answered'),
    draft: flags.has('\\Draft'),
    mdnSent: [...flags].some((f) => f.toLowerCase() === '$mdnsent'),
    hasAttachments: hasAttachments(msg.bodyStructure),
    size: msg.size ?? 0,
  };
}

const SUMMARY_QUERY = {
  uid: true,
  flags: true,
  envelope: true,
  bodyStructure: true,
  internalDate: true,
  size: true,
  threadId: true,
} as const;

/* ----------------------------- Suche ----------------------------- */

/** UND-Verknüpfung: imapflow erlaubt je Objekt nur ein `or`, daher als NOT (OR (NOT a) (NOT b)) */
function allOf(conditions: SearchObject[]): SearchObject {
  return conditions.length === 1 ? conditions[0] : { not: { or: conditions.map((c) => ({ not: c })) } };
}

/** IMAP-Suchanfrage; `hat:anhang` kennt IMAP nicht, das filtert der Provider selbst */
export function imapSearchQuery(opts: Pick<ListOptions, 'search' | 'unreadOnly' | 'flaggedOnly'>): SearchObject {
  const query: SearchObject = {};
  if (opts.unreadOnly) query.seen = false;
  if (opts.flaggedOnly) query.flagged = true;
  if (opts.search) {
    const q = parseSearch(opts.search);
    // SENT…: Datum der Nachricht, wie in der Liste angezeigt (Mitternacht UTC = genau dieser Kalendertag)
    if (q.since) query.sentSince = new Date(q.since);
    if (q.until) query.sentBefore = new Date(Date.parse(q.until) + 86_400_000);
    const conditions: SearchObject[] = [
      ...q.from.map((v) => ({ from: v })),
      ...q.to.map((v) => ({ or: [{ to: v }, { cc: v }] })),
      ...q.subject.map((v) => ({ subject: v })),
      ...q.words.map((v) => ({ or: [{ subject: v }, { from: v }, { to: v }, { cc: v }, { body: v }] })),
    ];
    if (conditions.length) Object.assign(query, allOf(conditions));
  }
  return Object.keys(query).length ? query : { all: true };
}

/** Treffer der ordnerübergreifenden Suche – nur was zum Sortieren nötig ist */
interface SearchHit {
  path: string;
  uid: number;
  messageId?: string;
  from: AddressDTO[];
  subject: string;
  date: string;
  size: number;
}

const SEARCH_CACHE_MS = 60_000;

/* --------------------------- Sortierung --------------------------- */

const SORT_KEYS = { from: 'FROM', subject: 'SUBJECT', size: 'SIZE', date: 'ARRIVAL' } as const;

type ExecClient = {
  exec(
    command: string,
    attributes: unknown[],
    options?: { untagged?: Record<string, (u: { attributes?: { value?: unknown }[] }) => Promise<void>> },
  ): Promise<{ next(): void }>;
};

/**
 * UID SORT (RFC 5256) mit einfachen Filtern. imapflow kennt SORT nicht, daher über das
 * (interne) exec – der Aufrufer fällt bei jedem Fehler auf die eigene Sortierung zurück.
 */
export async function imapSort(
  c: ImapFlow,
  sort: MessageSort,
  filter: { unreadOnly?: boolean; flaggedOnly?: boolean },
): Promise<number[]> {
  const atom = (value: string) => ({ type: 'ATOM', value });
  const keys = [...(sort.dir === 'desc' ? [atom('REVERSE')] : []), atom(SORT_KEYS[sort.field])];
  const criteria = [...(filter.unreadOnly ? [atom('UNSEEN')] : []), ...(filter.flaggedOnly ? [atom('FLAGGED')] : [])];
  const uids: number[] = [];
  const res = await (c as unknown as ExecClient).exec('UID SORT', [keys, atom('UTF-8'), ...(criteria.length ? criteria : [atom('ALL')])], {
    untagged: {
      SORT: async (u) => {
        for (const a of u?.attributes ?? []) {
          const n = Number(a?.value);
          if (Number.isInteger(n) && n > 0) uids.push(n);
        }
      },
    },
  });
  res.next();
  return uids;
}

/** Eigene Sortierung, wenn der Server kein SORT kann oder mit Volltextsuche gesucht wird */
export function sortUidsLocally(
  entries: { uid: number; from: AddressDTO[]; subject: string; date: string; size: number }[],
  sort: MessageSort,
): number[] {
  return [...entries].sort((a, b) => compareSummaries(a, b, sort) || b.uid - a.uid).map((e) => e.uid);
}

/* --------------------------- Provider --------------------------- */

export class ImapSmtpProvider implements MailProvider {
  readonly protocol = 'imap' as const;
  private client: ImapFlow | null = null;
  private connecting: Promise<ImapFlow> | null = null;
  private roles = new Map<MailboxRole, string>();
  private delimiter = '/';
  private cache = new LruCache<string, ParsedMessage>(30);
  /** Sortierte UID-Listen für das Blättern (kurzlebig) */
  private sortCache = new LruCache<string, { at: number; uids: number[] }>(8);
  /** Treffer der ordnerübergreifenden Suche, damit das Blättern nicht neu sucht */
  private hitCache = new LruCache<string, { at: number; hits: SearchHit[]; total: number; incomplete: boolean }>(4);
  /** Gmail „Alle Nachrichten“ (\\All): enthält alles aus den anderen Ordnern noch einmal */
  private allMailPath: string | null = null;
  private cfg: ImapConfig;

  constructor(
    private account: AccountRecord,
    private secrets: AccountSecrets,
    private log: FastifyBaseLogger,
  ) {
    this.cfg = account.config as ImapConfig;
  }

  private newClient(): ImapFlow {
    const c = this.cfg;
    return new ImapFlow({
      host: c.imapHost,
      port: c.imapPort,
      secure: c.imapSecurity === 'tls',
      doSTARTTLS: c.imapSecurity === 'starttls' ? true : c.imapSecurity === 'none' ? false : undefined,
      auth: { user: c.username, pass: this.secrets.password },
      tls: { rejectUnauthorized: !c.allowSelfSigned },
      logger: false,
      clientInfo: { name: 'Postwerk' },
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 5 * 60_000,
      maxIdleTime: 4 * 60_000,
      missingIdleCommand: 'NOOP',
    });
  }

  private async imap(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const client = this.newClient();
      client.on('error', (err: Error & { code?: string }) => {
        // Ohne geöffneten Ordner hält imapflow die Verbindung nicht per IDLE wach und schließt sie nach
        // socketTimeout. Das ist normal (nur Ordnerliste geladen); der nächste Zugriff verbindet neu.
        const idle = err.code === 'ETIMEOUT' && !client.mailbox;
        this.log[idle ? 'debug' : 'warn']({ err, account: this.account.id }, idle ? 'IMAP-Verbindung wegen Inaktivität geschlossen' : 'IMAP-Fehler');
      });
      client.on('close', () => {
        if (this.client === client) this.client = null;
      });
      await client.connect();
      this.client = client;
      return client;
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private async withMailbox<T>(path: string, fn: (c: ImapFlow) => Promise<T>, readOnly = false): Promise<T> {
    const c = await this.imap();
    const lock = await c.getMailboxLock(path, { readOnly });
    try {
      return await fn(c);
    } finally {
      lock.release();
    }
  }

  async verify(): Promise<void> {
    const c = this.newClient();
    try {
      await c.connect();
    } finally {
      await c.logout().catch(() => c.close());
    }
    const transport = this.smtp();
    try {
      await transport.verify();
    } finally {
      transport.close();
    }
  }

  async listMailboxes(): Promise<MailboxDTO[]> {
    const c = await this.imap();
    const statusQuery = { messages: true, unseen: true };
    const list = await c.list({ statusQuery });

    // Freigegebene Bereiche (andere Benutzer / öffentliche Ordner) zusätzlich listen –
    // manche Server liefern sie bei LIST "" "*" nicht mit
    const namespaces = sharedNamespaces(c.namespaces);
    const byPath = new Map(list.map((m) => [m.path, m]));
    for (const ns of namespaces) {
      try {
        // ImapFlow.list() kennt keinen Referenz-Präfix – intern ist es run('LIST', ref, pattern)
        const runner = c as unknown as { run: (cmd: string, ...args: unknown[]) => Promise<typeof list | false> };
        const extra = await runner.run('LIST', ns.prefix, '*', { statusQuery, listOnly: true });
        for (const m of extra || []) if (!byPath.has(m.path)) byPath.set(m.path, m);
      } catch (err) {
        this.log.debug({ err, prefix: ns.prefix }, 'Freigegebener Namespace nicht lesbar');
      }
    }

    this.roles.clear();
    const out = new Map<string, MailboxDTO>();
    const hasAcl = c.capabilities.has('ACL');
    for (const mb of byPath.values()) {
      if (mb.flags.has('\\NonExistent')) continue;
      const shared = classifySharedPath(mb.path, namespaces);
      const noSelect = mb.flags.has('\\Noselect') || mb.flags.has('\\NoSelect');
      if (!shared) {
        this.delimiter = mb.delimiter || this.delimiter;
        if (mb.specialUse === '\\All') this.allMailPath = mb.path;
        let role = mb.specialUse ? (SPECIAL_USE[mb.specialUse] ?? null) : null;
        if (mb.path.toUpperCase() === 'INBOX') role = 'inbox';
        if (role && !this.roles.has(role)) this.roles.set(role, mb.path);
        out.set(mb.path, {
          id: mb.path,
          name: role === 'inbox' ? 'INBOX' : mb.name,
          parentId: mb.parentPath || null,
          role,
          unread: mb.status?.unseen ?? 0,
          total: mb.status?.messages ?? 0,
          sortOrder: 0,
          delimiter: mb.delimiter,
          noSelect: noSelect || undefined,
        });
        continue;
      }
      // Bereichswurzel ("Other Users") selbst nicht anzeigen – Wurzeln sind die Besitzer
      if (mb.path === shared.ns.prefix.slice(0, -shared.ns.delimiter.length) && shared.ns.kind === 'other') continue;
      const isRoot = mb.path === shared.rootPath;
      out.set(mb.path, {
        id: mb.path,
        name: isRoot ? (shared.owner ?? mb.name) : mb.name,
        parentId: isRoot ? null : mb.parentPath || null,
        role: null,
        unread: mb.status?.unseen ?? 0,
        total: mb.status?.messages ?? 0,
        sortOrder: 0,
        delimiter: mb.delimiter,
        shared: { kind: shared.ns.kind, owner: shared.owner },
        noSelect: noSelect || undefined,
        readOnly: !noSelect && hasAcl ? rightsReadOnly(await this.myRights(c, mb.path)) : undefined,
      });
    }
    // fehlende Zwischenebenen freigegebener Bäume ergänzen (nicht auswählbar)
    for (const mb of [...out.values()]) {
      if (!mb.shared) continue;
      let parent = mb.parentId;
      while (parent && !out.has(parent)) {
        const info = classifySharedPath(parent, namespaces);
        if (!info) break;
        const isRoot = parent === info.rootPath;
        const d = info.ns.delimiter;
        const node: MailboxDTO = {
          id: parent,
          name: isRoot ? (info.owner ?? parent) : parent.split(d).pop()!,
          parentId: isRoot ? null : parent.slice(0, parent.lastIndexOf(d)) || null,
          role: null,
          unread: 0,
          total: 0,
          sortOrder: 0,
          delimiter: d,
          shared: { kind: info.ns.kind, owner: info.owner },
          noSelect: true,
        };
        out.set(parent, node);
        parent = node.parentId;
      }
    }
    return sortMailboxes([...out.values()]);
  }

  /** Eigene Rechte an einem Ordner (RFC 4314 MYRIGHTS) oder null, wenn unbekannt */
  private async myRights(c: ImapFlow, path: string): Promise<string | null> {
    let rights: string | null = null;
    try {
      const conn = c as unknown as {
        exec: (cmd: string, attrs: unknown[], opts: unknown) => Promise<{ next: () => void }>;
      };
      const res = await conn.exec('MYRIGHTS', [{ type: 'STRING', value: path }], {
        untagged: {
          MYRIGHTS: async (u: { attributes?: { value?: string }[] }) => {
            rights = u.attributes?.[1]?.value ?? null;
          },
        },
      });
      res.next();
    } catch {
      return null;
    }
    return rights;
  }

  private async rolePath(role: MailboxRole): Promise<string | null> {
    if (!this.roles.size) await this.listMailboxes();
    return this.roles.get(role) ?? null;
  }

  async createMailbox(name: string, parentId?: string | null): Promise<void> {
    const c = await this.imap();
    if (!this.roles.size) await this.listMailboxes();
    await c.mailboxCreate(parentId ? `${parentId}${this.delimiter}${name}` : name);
  }

  async renameMailbox(id: string, newName: string): Promise<void> {
    const c = await this.imap();
    if (!this.roles.size) await this.listMailboxes();
    const idx = id.lastIndexOf(this.delimiter);
    const target = idx >= 0 ? `${id.slice(0, idx)}${this.delimiter}${newName}` : newName;
    await c.mailboxRename(id, target);
  }

  async deleteMailbox(id: string): Promise<void> {
    const c = await this.imap();
    await c.mailboxDelete(id);
  }

  async listMessages(path: string, opts: ListOptions): Promise<MessageListDTO> {
    const sort = opts.sort ?? DEFAULT_MESSAGE_SORT;
    return this.withMailbox(
      path,
      async (c) => {
        const exists = c.mailbox ? c.mailbox.exists : 0;
        const items: MessageSummaryDTO[] = [];
        const structures = new Map<number, MessageStructureObject | undefined>();
        let total = exists;
        const filtered = !!(opts.search || opts.unreadOnly || opts.flaggedOnly);

        let uids: number[] | null = null;
        if (sort.field !== 'date') {
          uids = await this.sortedUids(c, path, opts, sort);
        } else if (filtered) {
          const found = await this.findUids(c, path, opts);
          uids = [...found].sort((a, b) => (sort.dir === 'asc' ? a - b : b - a));
        }

        if (uids) {
          total = uids.length;
          const page = uids.slice(opts.offset, opts.offset + opts.limit);
          if (page.length) {
            const pos = new Map(page.map((u, i) => [u, i]));
            const fetched: { uid: number; s: MessageSummaryDTO }[] = [];
            for await (const msg of c.fetch(page.join(','), SUMMARY_QUERY, { uid: true })) {
              fetched.push({ uid: msg.uid, s: toSummary(msg, path) });
              structures.set(msg.uid, msg.bodyStructure);
            }
            fetched.sort((a, b) => (pos.get(a.uid) ?? 0) - (pos.get(b.uid) ?? 0));
            items.push(...fetched.map((f) => f.s));
          }
        } else if (exists > 0) {
          // Datum = Eingangsreihenfolge (Sequenznummer)
          const asc = sort.dir === 'asc';
          const [start, end] = asc
            ? [opts.offset + 1, Math.min(exists, opts.offset + opts.limit)]
            : [Math.max(1, exists - opts.offset - opts.limit + 1), exists - opts.offset];
          if (end >= 1 && start <= end) {
            const fetched: { seq: number; s: MessageSummaryDTO }[] = [];
            for await (const msg of c.fetch(`${start}:${end}`, SUMMARY_QUERY)) {
              fetched.push({ seq: msg.seq, s: toSummary(msg, path) });
              structures.set(msg.uid, msg.bodyStructure);
            }
            fetched.sort((a, b) => (asc ? a.seq - b.seq : b.seq - a.seq));
            items.push(...fetched.map((f) => f.s));
          }
        }

        await this.addPreviews(c, items, structures).catch((err) => this.log.debug({ err }, 'Vorschau fehlgeschlagen'));
        return { items, total, offset: opts.offset, hasMore: opts.offset + items.length < total };
      },
      true,
    );
  }

  /** Passende UIDs im geöffneten Ordner (unsortiert) */
  private async findUids(c: ImapFlow, path: string, opts: Pick<ListOptions, 'search' | 'unreadOnly' | 'flaggedOnly'>): Promise<number[]> {
    const found = await c.search(imapSearchQuery(opts), { uid: true });
    if (!found) throw new HttpError(502, 'Der Mailserver hat die Suchanfrage abgelehnt', 'mail_error');
    if (!found.length || !opts.search || !parseSearch(opts.search).attachment) return found;

    const mb = c.mailbox || undefined;
    const key = ['attachment', path, mb?.uidValidity, mb?.uidNext, mb?.exists, opts.search, opts.unreadOnly ? 1 : 0, opts.flaggedOnly ? 1 : 0].join('\n');
    const hit = this.sortCache.get(key);
    if (hit && Date.now() - hit.at < 30_000) return hit.uids;
    const uids: number[] = [];
    for await (const msg of c.fetch(found.join(','), { uid: true, bodyStructure: true }, { uid: true })) {
      if (hasAttachments(msg.bodyStructure)) uids.push(msg.uid);
    }
    this.sortCache.set(key, { at: Date.now(), uids });
    return uids;
  }

  async searchMessages(opts: SearchOptions): Promise<MessageListDTO> {
    const sort = opts.sort ?? DEFAULT_MESSAGE_SORT;
    const key = [opts.search, opts.unreadOnly ? 1 : 0, opts.flaggedOnly ? 1 : 0, opts.includeTrash ? 1 : 0, sort.field, sort.dir].join('\n');
    let result = this.hitCache.get(key);
    if (!result || Date.now() - result.at > SEARCH_CACHE_MS) {
      result = { at: Date.now(), ...(await this.searchFolders(opts, sort)) };
      this.hitCache.set(key, result);
    }

    // Vollständige Daten und Vorschauen nur für die angezeigte Seite laden
    const page = result.hits.slice(opts.offset, opts.offset + opts.limit);
    const byPath = new Map<string, number[]>();
    for (const h of page) byPath.set(h.path, [...(byPath.get(h.path) ?? []), h.uid]);
    const loaded = new Map<string, MessageSummaryDTO>();
    for (const [path, uids] of byPath) {
      opts.signal?.throwIfAborted();
      await this.withMailbox(
        path,
        async (c) => {
          const items: MessageSummaryDTO[] = [];
          const structures = new Map<number, MessageStructureObject | undefined>();
          for await (const msg of c.fetch(uids.join(','), SUMMARY_QUERY, { uid: true })) {
            items.push(toSummary(msg, path));
            structures.set(msg.uid, msg.bodyStructure);
          }
          await this.addPreviews(c, items, structures).catch((err) => this.log.debug({ err }, 'Vorschau fehlgeschlagen'));
          for (const s of items) loaded.set(s.id, s);
        },
        true,
      );
    }
    const items = page.flatMap((h) => loaded.get(encodeMsgId(h.path, h.uid)) ?? []);
    return {
      items,
      total: result.total,
      offset: opts.offset,
      hasMore: opts.offset + page.length < result.hits.length,
      ...(result.incomplete ? { incomplete: true } : {}),
    };
  }

  /**
   * Ordner nacheinander durchsuchen. Die Sperre wird nach jedem Ordner frei,
   * damit sich währenddessen Nachrichten öffnen lassen.
   */
  private async searchFolders(opts: SearchOptions, sort: MessageSort) {
    const folders = searchableMailboxes(await this.listMailboxes(), opts.includeTrash).map((m) => m.id);
    // „Alle Nachrichten“ zuletzt, um bereits gefundene Nachrichten zu überspringen
    if (this.allMailPath) folders.sort((a, b) => Number(a === this.allMailPath) - Number(b === this.allMailPath));

    const hits: SearchHit[] = [];
    const messageIds = new Set<string>();
    let total = 0;
    let failed = 0;
    let error: unknown;
    for (const path of folders) {
      opts.signal?.throwIfAborted();
      try {
        await this.withMailbox(
          path,
          async (c) => {
            if (!c.mailbox || !c.mailbox.exists) return;
            let uids = await this.findUids(c, path, opts);
            if (!uids.length) return;
            let count = uids.length;
            // Nach Datum reichen die zuletzt eingegangenen – weiter lässt sich ohnehin nicht blättern
            if (sort.field === 'date' && uids.length > UNIFIED_MAX) {
              uids = [...uids].sort((a, b) => (sort.dir === 'asc' ? a - b : b - a)).slice(0, UNIFIED_MAX);
            }
            const found: SearchHit[] = [];
            for await (const msg of c.fetch(uids.join(','), { uid: true, envelope: true, size: true, internalDate: true }, { uid: true })) {
              const messageId = msg.envelope?.messageId;
              if (path === this.allMailPath && messageId && messageIds.has(messageId)) {
                count--;
                continue;
              }
              const s = toSummary(msg, path);
              found.push({ path, uid: msg.uid, messageId, from: s.from, subject: s.subject, date: s.date, size: s.size });
            }
            for (const h of found) if (h.messageId) messageIds.add(h.messageId);
            hits.push(...found);
            total += count;
          },
          true,
        );
      } catch (err) {
        this.log.debug({ err, path }, 'Suche: Ordner nicht durchsuchbar');
        failed++;
        error ??= err;
      }
    }
    if (failed && failed === folders.length) throw error;
    hits.sort((a, b) => compareSummaries(a, b, sort) || b.uid - a.uid);
    return { hits: hits.slice(0, UNIFIED_MAX), total, incomplete: failed > 0 };
  }

  /** Alle passenden UIDs in der gewünschten Reihenfolge (Absender, Betreff, Größe) */
  private async sortedUids(c: ImapFlow, path: string, opts: ListOptions, sort: MessageSort): Promise<number[]> {
    const mb = c.mailbox || undefined;
    const key = [path, mb?.uidValidity, mb?.uidNext, mb?.exists, opts.search ?? '', opts.unreadOnly ? 1 : 0, opts.flaggedOnly ? 1 : 0, sort.field, sort.dir].join('\n');
    const hit = this.sortCache.get(key);
    if (hit && Date.now() - hit.at < 30_000) return hit.uids;

    let uids: number[] | null = null;
    if (!opts.search && c.capabilities.has('SORT')) {
      uids = await imapSort(c, sort, opts).catch((err) => {
        this.log.debug({ err }, 'IMAP SORT fehlgeschlagen – sortiere selbst');
        return null;
      });
    }
    if (!uids) {
      const found = await this.findUids(c, path, opts);
      const entries: Parameters<typeof sortUidsLocally>[0] = [];
      if (found.length) {
        for await (const msg of c.fetch(found.join(','), { uid: true, envelope: true, size: true, internalDate: true }, { uid: true })) {
          const s = toSummary(msg, path);
          entries.push({ uid: msg.uid, from: s.from, subject: s.subject, date: s.date, size: s.size });
        }
      }
      uids = sortUidsLocally(entries, sort);
    }
    this.sortCache.set(key, { at: Date.now(), uids });
    return uids;
  }

  /** Lädt kurze Textvorschauen (nur kleine Teile, gruppiert nach Part-ID) */
  private async addPreviews(
    c: ImapFlow,
    items: MessageSummaryDTO[],
    structures: Map<number, MessageStructureObject | undefined>,
  ) {
    if (!items.length) return;
    const groups = new Map<string, { uid: number; node: MessageStructureObject }[]>();
    for (const [uid, bs] of structures) {
      const node = findPreviewPart(bs);
      if (!node || (node.size ?? 0) > 96_000) continue;
      const key = node.part || 'TEXT';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push({ uid, node });
    }
    const previews = new Map<number, string>();
    for (const [key, list] of groups) {
      const byUid = new Map(list.map((l) => [l.uid, l.node]));
      for await (const m of c.fetch(
        list.map((l) => l.uid).join(','),
        { uid: true, bodyParts: [key] },
        { uid: true },
      )) {
        const node = byUid.get(m.uid);
        const buf = m.bodyParts?.get(key) ?? m.bodyParts?.get(key.toLowerCase());
        if (!node || !buf) continue;
        let text = decodePart(buf, node.encoding, node.parameters?.charset);
        if ((node.type || '').toLowerCase() === 'text/html') text = htmlToText(text);
        previews.set(m.uid, makePreview(text));
      }
    }
    for (const item of items) {
      const p = previews.get(decodeMsgId(item.id).uid);
      if (p) item.preview = p;
    }
  }

  private async fetchParsed(id: string): Promise<MessageWithFlags> {
    const { path, uid } = decodeMsgId(id);
    return this.withMailbox(
      path,
      async (c) => {
        const msg = await c.fetchOne(String(uid), { ...SUMMARY_QUERY, source: true }, { uid: true });
        if (!msg || !msg.source) throw new HttpError(404, 'Nachricht nicht gefunden');
        const parsed = await parseRaw(msg.source);
        this.cache.set(id, parsed);
        const summary = toSummary(msg, path);
        summary.preview = makePreview(parsed.text ?? '');
        return { summary, parsed };
      },
      true,
    );
  }

  getMessage(id: string): Promise<MessageWithFlags> {
    return this.fetchParsed(id);
  }

  async getAttachment(messageId: string, attachmentId: string): Promise<AttachmentContent> {
    const parsed = this.cache.get(messageId) ?? (await this.fetchParsed(messageId)).parsed;
    const att = parsed.attachments.find((a) => a.id === attachmentId);
    if (!att) throw new HttpError(404, 'Anhang nicht gefunden');
    return { filename: att.filename, contentType: att.contentType, content: att.content };
  }

  async setFlags(ids: string[], flags: { seen?: boolean; flagged?: boolean }): Promise<void> {
    this.sortCache.clear();
    for (const [path, uids] of groupByPath(ids)) {
      await this.withMailbox(path, async (c) => {
        const range = uids.join(',');
        const store = async (flag: string, on: boolean | undefined) => {
          if (on === undefined) return;
          const ok = on ? await c.messageFlagsAdd(range, [flag], { uid: true }) : await c.messageFlagsRemove(range, [flag], { uid: true });
          // imapflow wirft bei einer Ablehnung nicht, sondern liefert false
          if (!ok) throw new HttpError(502, 'Der Mailserver hat die Änderung abgelehnt', 'mail_error');
        };
        await store('\\Seen', flags.seen);
        await store('\\Flagged', flags.flagged);
      });
    }
  }

  async move(ids: string[], target: string): Promise<void> {
    this.sortCache.clear();
    this.hitCache.clear();
    for (const [path, uids] of groupByPath(ids)) {
      if (path === target) continue;
      await this.withMailbox(path, (c) => c.messageMove(uids.join(','), target, { uid: true }));
    }
  }

  async delete(ids: string[], permanent = false): Promise<void> {
    this.sortCache.clear();
    this.hitCache.clear();
    const trash = await this.rolePath('trash');
    for (const [path, uids] of groupByPath(ids)) {
      const range = uids.join(',');
      if (permanent || !trash || path === trash) {
        await this.withMailbox(path, (c) => c.messageDelete(range, { uid: true }));
      } else {
        await this.withMailbox(path, (c) => c.messageMove(range, trash, { uid: true }));
      }
    }
  }

  private smtp() {
    const c = this.cfg;
    return nodemailer.createTransport({
      host: c.smtpHost,
      port: c.smtpPort,
      secure: c.smtpSecurity === 'tls',
      requireTLS: c.smtpSecurity === 'starttls',
      ignoreTLS: c.smtpSecurity === 'none',
      auth: {
        user: c.smtpUsername || c.username,
        pass: this.secrets.smtpPassword || this.secrets.password,
      },
      tls: { rejectUnauthorized: !c.allowSelfSigned },
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      name: 'postwerk',
    });
  }

  async send(msg: OutgoingMessage, opts: SendOptions = {}): Promise<void> {
    const messageId = newMessageId(msg.from.address);
    const date = new Date();
    const raw = await buildRaw(msg, { messageId, date });
    const recipients = [...msg.to, ...msg.cc, ...msg.bcc].map((a) => a.address);
    const transport = this.smtp();
    try {
      await transport.sendMail({
        envelope: { from: msg.from.address, to: recipients },
        raw,
        // nodemailer hängt die DSN-Parameter nur an, wenn der Server DSN anbietet
        dsn: msg.dsn ? { ret: 'HDRS', notify: ['success', 'failure', 'delay'], recipient: msg.from.address } : undefined,
      });
    } finally {
      transport.close();
    }

    // Kopie in "Gesendet" ablegen (Gmail macht das selbst)
    const isGmail = /(^|\.)gmail\.com$|googlemail\.com$/i.test(this.cfg.imapHost);
    const sent = await this.rolePath('sent').catch(() => null);
    if (sent && !isGmail) {
      try {
        const copy = await buildRaw(msg, { keepBcc: true, messageId, date });
        const c = await this.imap();
        await c.append(sent, copy, ['\\Seen'], date);
      } catch (err) {
        this.log.warn({ err }, 'Konnte Kopie nicht in „Gesendet“ ablegen');
      }
    }
    if (opts.replyToMessageId) {
      const { path, uid } = decodeMsgId(opts.replyToMessageId);
      await this.withMailbox(path, (c) => c.messageFlagsAdd(String(uid), ['\\Answered'], { uid: true })).catch(
        () => undefined,
      );
    }
    if (opts.draftId) await this.delete([opts.draftId], true).catch(() => undefined);
  }

  async sendRaw(raw: Buffer, from: string, to: string): Promise<void> {
    const transport = this.smtp();
    try {
      await transport.sendMail({ envelope: { from, to: [to] }, raw });
    } finally {
      transport.close();
    }
  }

  async markMdnSent(id: string): Promise<void> {
    const { path, uid } = decodeMsgId(id);
    this.sortCache.clear();
    await this.withMailbox(path, (c) => c.messageFlagsAdd(String(uid), ['$MDNSent'], { uid: true }));
  }

  async saveDraft(msg: OutgoingMessage, replaceId?: string | null): Promise<string | null> {
    const drafts = await this.rolePath('drafts');
    if (!drafts) {
      throw new HttpError(
        400,
        'Kein Entwurfsordner gefunden – lege auf dem Mailserver einen Ordner „Entwürfe“ bzw. „Drafts“ an.',
        'no_drafts_folder',
      );
    }
    const messageId = newMessageId(msg.from.address);
    const raw = await buildRaw(msg, { keepBcc: true, messageId });
    const c = await this.imap();
    const res = await c.append(drafts, raw, ['\\Draft', '\\Seen']);
    if (!res) throw new HttpError(502, `Der Mailserver hat den Entwurf nicht angenommen (Ordner „${drafts}“).`, 'mail_error');
    // Ohne UIDPLUS liefert APPEND keine UID – dann über die eben vergebene Message-ID suchen
    const uid = res.uid || (await this.findByMessageId(drafts, messageId).catch((err) => {
      this.log.warn({ err }, 'Entwurf: UID nicht ermittelbar');
      return null;
    }));
    if (replaceId) await this.delete([replaceId], true).catch(() => undefined);
    return uid ? encodeMsgId(drafts, uid) : null;
  }

  /** UID einer Nachricht anhand ihres Message-ID-Headers (neueste, falls mehrfach) */
  async findByMessageId(path: string, messageId: string): Promise<number | null> {
    return this.withMailbox(
      path,
      async (c) => {
        const found = (await c.search({ header: { 'message-id': messageId } }, { uid: true })) || [];
        return found.length ? Math.max(...found) : null;
      },
      true,
    );
  }

  /** Separate IDLE-Verbindung auf dem Posteingang */
  watch(listener: (ev: ProviderEvent) => void): () => void {
    let stopped = false;
    let client: ImapFlow | null = null;
    let lastUid = 0;
    let retry = 0;
    let timer: NodeJS.Timeout | null = null;

    const report = statusReporter(listener);
    const connect = async () => {
      if (stopped) return;
      report('connecting');
      const c = this.newClient();
      client = c;
      c.on('error', (err) => this.log.debug({ err, account: this.account.id }, 'IDLE-Fehler'));
      c.on('close', () => {
        if (stopped) return;
        const delay = Math.min(5 * 60_000, 2_000 * 2 ** retry++);
        timer = setTimeout(connect, delay);
      });
      try {
        await c.connect();
        const mb = await c.mailboxOpen('INBOX', { readOnly: true });
        lastUid = Number(mb.uidNext) - 1;
        retry = 0;
        report('ok');
        c.on('exists', async () => {
          try {
            const news: MessageSummaryDTO[] = [];
            for await (const m of c.fetch(`${lastUid + 1}:*`, SUMMARY_QUERY, { uid: true })) {
              if (m.uid <= lastUid) continue;
              news.push(toSummary(m, 'INBOX'));
              lastUid = Math.max(lastUid, m.uid);
            }
            if (!news.length) listener({ type: 'changed', mailboxId: 'INBOX' });
            for (const s of news) listener({ type: 'new', mailboxId: 'INBOX', summary: s });
          } catch (err) {
            this.log.debug({ err }, 'Neue Nachrichten konnten nicht geladen werden');
            listener({ type: 'changed', mailboxId: 'INBOX' });
          }
        });
        c.on('expunge', () => listener({ type: 'changed', mailboxId: 'INBOX' }));
        c.on('flags', () => listener({ type: 'changed', mailboxId: 'INBOX' }));
        await c.idle();
      } catch (err) {
        report('error', err);
        c.close();
      }
    };
    void connect();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      client?.logout().catch(() => client?.close());
    };
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    if (c) await c.logout().catch(() => c.close());
  }
}
