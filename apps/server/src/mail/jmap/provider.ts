import type { FastifyBaseLogger } from 'fastify';
import {
  compareSummaries,
  DEFAULT_MESSAGE_SORT,
  parseSearch,
  searchDayStart,
  type AddressDTO,
  type JmapConfig,
  type MailboxDTO,
  type MailboxRole,
  type MessageListDTO,
  type MessageSort,
  type MessageSortField,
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
} from '../provider.js';
import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, JmapClient, JmapError } from './client.js';
import { buildRaw, makePreview, parseRaw, type ParsedMessage } from '../mime.js';
import { LruCache } from '../../lib/lru.js';
import { HttpError } from '../../lib/errors.js';

const SUMMARY_PROPS = [
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'from',
  'to',
  'subject',
  'preview',
  'receivedAt',
  'sentAt',
  'hasAttachment',
  'size',
];

interface JmapEmail {
  id: string;
  blobId: string;
  threadId?: string;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  from?: { name?: string | null; email: string }[] | null;
  to?: { name?: string | null; email: string }[] | null;
  subject?: string | null;
  preview?: string;
  receivedAt: string;
  sentAt?: string | null;
  hasAttachment?: boolean;
  size?: number;
}

interface JmapMailbox {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number;
  totalEmails: number;
  unreadEmails: number;
  myRights?: { mayAddItems?: boolean; mayRemoveItems?: boolean; maySetSeen?: boolean; maySetKeywords?: boolean };
}

/*
 * IDs freigegebener JMAP-Konten (RFC 8620 §1.6.2, z.B. Ordner anderer Benutzer)
 * werden nach außen mit dem Konto präfixiert: "~<accountId>~<id>".
 * IDs des eigenen Kontos bleiben unverändert (abwärtskompatibel).
 */
const ID_RE = /^~([^~]+)~([\s\S]*)$/;

export function joinId(primary: string, accountId: string, id: string): string {
  return accountId === primary ? id : `~${accountId}~${id}`;
}

export function splitId(primary: string, id: string): { accountId: string; id: string } {
  const m = ID_RE.exec(id);
  return m ? { accountId: m[1], id: m[2] } : { accountId: primary, id };
}

/** IDs nach Konto gruppieren */
export function groupIds(primary: string, ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const raw of ids) {
    const { accountId, id } = splitId(primary, raw);
    if (!out.has(accountId)) out.set(accountId, []);
    out.get(accountId)!.push(id);
  }
  return out;
}

const ROLES = new Set(['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive']);

function addr(list?: { name?: string | null; email: string }[] | null): AddressDTO[] {
  return (list ?? []).map((a) => ({ name: a.name || undefined, address: a.email }));
}

function toJmapAddr(a: AddressDTO) {
  return { name: a.name ?? null, email: a.address };
}

function toSummary(e: JmapEmail, mailboxId?: string, ext: (id: string) => string = (id) => id): MessageSummaryDTO {
  const kw = e.keywords ?? {};
  return {
    id: ext(e.id),
    mailboxId: mailboxId ?? ext(Object.keys(e.mailboxIds ?? {})[0] ?? ''),
    threadId: e.threadId ?? null,
    from: addr(e.from),
    to: addr(e.to),
    subject: e.subject ?? '',
    preview: e.preview ?? '',
    date: e.sentAt ?? e.receivedAt,
    seen: !!kw.$seen,
    flagged: !!kw.$flagged,
    answered: !!kw.$answered,
    draft: !!kw.$draft,
    mdnSent: !!kw.$mdnsent,
    hasAttachments: !!e.hasAttachment,
    size: e.size ?? 0,
  };
}

/** Filter für Email/query: Ordner-Bedingung, Sucheingabe und Schnellfilter mit UND verknüpft */
export function jmapFilter(base: Record<string, unknown> | null, opts: Pick<ListOptions, 'search' | 'unreadOnly' | 'flaggedOnly'>): Record<string, unknown> {
  const conditions: Record<string, unknown>[] = base ? [base] : [];
  if (opts.search) {
    const q = parseSearch(opts.search);
    const phrase = (v: string) => (/\s/.test(v) ? `"${v}"` : v);
    conditions.push(
      ...q.words.map((v) => ({ text: phrase(v) })),
      ...q.from.map((v) => ({ from: phrase(v) })),
      ...q.to.map((v) => ({ operator: 'OR', conditions: [{ to: phrase(v) }, { cc: phrase(v) }] })),
      ...q.subject.map((v) => ({ subject: phrase(v) })),
    );
    if (q.attachment) conditions.push({ hasAttachment: true });
    // UTCDate ohne Sekundenbruchteile (RFC 8620 §1.4)
    const utc = (d: Date) => d.toISOString().replace(/\.\d+Z$/, 'Z');
    if (q.since) conditions.push({ after: utc(searchDayStart(q.since)) });
    if (q.until) conditions.push({ before: utc(searchDayStart(q.until, 1)) });
  }
  if (opts.unreadOnly) conditions.push({ notKeyword: '$seen' });
  if (opts.flaggedOnly) conditions.push({ hasKeyword: '$flagged' });
  return conditions.length === 1 ? conditions[0] : { operator: 'AND', conditions };
}

export class JmapProvider implements MailProvider {
  readonly protocol = 'jmap' as const;
  readonly client: JmapClient;
  /** Spezialordner je JMAP-Konto (eigenes Konto + freigegebene) */
  private rolesByAccount = new Map<string, Map<MailboxRole, string>>();
  private cache = new LruCache<string, ParsedMessage>(30);
  private cfg: JmapConfig;

  constructor(
    private account: AccountRecord,
    secrets: AccountSecrets,
    private log: FastifyBaseLogger,
    fetchImpl?: typeof fetch,
  ) {
    this.cfg = account.config as JmapConfig;
    this.client = new JmapClient(
      this.cfg.sessionUrl,
      this.cfg.authType === 'bearer'
        ? { type: 'bearer', token: secrets.password }
        : { type: 'basic', username: this.cfg.username || account.email, password: secrets.password },
      fetchImpl,
    );
  }

  private async aid() {
    return this.client.accountId();
  }

  /** Externe ID → { accountId, id } */
  private async split(id: string) {
    return splitId(await this.aid(), id);
  }

  /** Funktion, die IDs eines Kontos nach außen übersetzt */
  private async extFor(accountId: string) {
    const primary = await this.aid();
    return (id: string) => joinId(primary, accountId, id);
  }

  private wrap<T>(p: Promise<T>): Promise<T> {
    return p.catch((err) => {
      if (err instanceof JmapError) {
        if (err.type === 'unauthorized') throw new HttpError(502, err.message, 'mail_auth');
        throw new HttpError(502, err.message, 'mail_error');
      }
      throw err;
    });
  }

  async verify(): Promise<void> {
    await this.wrap(this.client.getSession(true));
  }

  async listMailboxes(): Promise<MailboxDTO[]> {
    return this.wrap(
      (async () => {
        const primary = await this.aid();
        const accounts = await this.client.mailAccounts();
        // ein Request für alle Konten (Server begrenzen die Aufrufe je Request)
        const r = await this.client.call(accounts.slice(0, 16).map((a, i) => ['Mailbox/get', { accountId: a.id, ids: null }, `m${i}`]));
        this.rolesByAccount.clear();
        const out: MailboxDTO[] = [];
        accounts.slice(0, 16).forEach((acc, i) => {
          const list = (r.get(`m${i}`)?.list as JmapMailbox[]) ?? [];
          const roles = new Map<MailboxRole, string>();
          this.rolesByAccount.set(acc.id, roles);
          const ext = (id: string) => joinId(primary, acc.id, id);
          const rootId = acc.primary ? null : `~${acc.id}~`;
          if (rootId) {
            // Wurzelknoten für das freigegebene Konto
            out.push({
              id: rootId,
              name: acc.name,
              parentId: null,
              role: null,
              unread: 0,
              total: 0,
              sortOrder: 0,
              delimiter: null,
              shared: { kind: 'account', label: acc.name, owner: acc.name },
              noSelect: true,
              readOnly: acc.readOnly || undefined,
            });
          }
          for (const m of list) {
            const role = m.role && ROLES.has(m.role) ? (m.role as MailboxRole) : null;
            if (role && !roles.has(role)) roles.set(role, m.id);
            const rights = m.myRights;
            const readOnly = acc.readOnly || (rights ? rights.mayAddItems === false && rights.mayRemoveItems === false : false);
            out.push({
              id: ext(m.id),
              // Rollen nur im eigenen Konto als Spezialordner anzeigen
              name: role === 'inbox' && acc.primary ? 'INBOX' : m.name,
              parentId: m.parentId ? ext(m.parentId) : rootId,
              role: acc.primary ? role : null,
              unread: m.unreadEmails ?? 0,
              total: m.totalEmails ?? 0,
              sortOrder: m.sortOrder ?? 0,
              delimiter: null,
              ...(acc.primary ? {} : { shared: { kind: 'account' as const, label: acc.name, owner: acc.name } }),
              ...(readOnly ? { readOnly: true } : {}),
            });
          }
        });
        return sortMailboxes(out);
      })(),
    );
  }

  /** Spezialordner (rohe ID) eines Kontos – Standard: eigenes Konto */
  private async roleId(role: MailboxRole, accountId?: string): Promise<string | null> {
    const acc = accountId ?? (await this.aid());
    if (!this.rolesByAccount.size) await this.listMailboxes();
    return this.rolesByAccount.get(acc)?.get(role) ?? null;
  }

  private async setCheck(method: string, args: Record<string, unknown>, accountId?: string) {
    const acc = accountId ?? (await this.aid());
    const r = await this.client.call([[method, { accountId: acc, ...args }, 's']]);
    const res = r.get('s')!;
    const errs = { ...(res.notCreated ?? {}), ...(res.notUpdated ?? {}), ...(res.notDestroyed ?? {}) };
    const first = Object.values(errs)[0] as { type?: string; description?: string } | undefined;
    if (first) throw new HttpError(502, `JMAP: ${first.type}${first.description ? ` – ${first.description}` : ''}`);
    return res;
  }

  async createMailbox(name: string, parentId?: string | null): Promise<void> {
    const parent = parentId ? await this.split(parentId) : null;
    const accountId = parent?.accountId;
    // Wurzelknoten eines freigegebenen Kontos ("~acc~") = oberste Ebene dort
    const rawParent = parent && parent.id ? parent.id : null;
    await this.wrap(this.setCheck('Mailbox/set', { create: { n: { name, parentId: rawParent } } }, accountId));
  }

  async renameMailbox(id: string, newName: string): Promise<void> {
    const m = await this.split(id);
    await this.wrap(this.setCheck('Mailbox/set', { update: { [m.id]: { name: newName } } }, m.accountId));
  }

  async deleteMailbox(id: string): Promise<void> {
    const m = await this.split(id);
    await this.wrap(this.setCheck('Mailbox/set', { destroy: [m.id], onDestroyRemoveEmails: false }, m.accountId));
  }

  async listMessages(mailboxId: string, opts: ListOptions): Promise<MessageListDTO> {
    return this.wrap(
      (async () => {
        const mb = await this.split(mailboxId);
        const accountId = mb.accountId;
        const ext = await this.extFor(accountId);
        const filter = jmapFilter({ inMailbox: mb.id }, opts);
        const { list, total } = await this.query(accountId, filter, opts);
        return {
          items: list.map((e) => toSummary(e, mailboxId, ext)),
          total,
          offset: opts.offset,
          hasMore: opts.offset + list.length < total,
        };
      })(),
    );
  }

  /** Email/query samt Zusammenfassungen in Trefferreihenfolge */
  private async query(accountId: string, filter: Record<string, unknown>, opts: ListOptions): Promise<{ list: JmapEmail[]; total: number }> {
    const r = await this.client.call([
      [
        'Email/query',
        {
          accountId,
          filter,
          sort: jmapSort(opts.sort),
          position: opts.offset,
          limit: opts.limit,
          calculateTotal: true,
        },
        'q',
      ],
      [
        'Email/get',
        {
          accountId,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: SUMMARY_PROPS,
        },
        'g',
      ],
    ]);
    const q = r.get('q')!;
    const list = (r.get('g')!.list as JmapEmail[]) ?? [];
    const order = new Map((q.ids as string[]).map((id, i) => [id, i]));
    list.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return { list, total: (q.total as number) ?? list.length };
  }

  async searchMessages(opts: SearchOptions): Promise<MessageListDTO> {
    return this.wrap(
      (async () => {
        const boxes = await this.listMailboxes();
        const allowed = new Set(searchableMailboxes(boxes, opts.includeTrash).map((m) => m.id));
        const accounts = (await this.client.mailAccounts()).slice(0, 16);
        const primary = await this.aid();
        const single = accounts.length === 1;
        // Mehrere Konten (Freigaben): jedes ab 0 laden und zusammenführen
        const results = await Promise.allSettled(
          accounts.map(async ({ id: accountId }) => {
            const ext = (id: string) => joinId(primary, accountId, id);
            const excluded = [
              ...new Set(boxes.filter((m) => !m.noSelect && !allowed.has(m.id)).map((m) => splitId(primary, m.id)).filter((m) => m.accountId === accountId).map((m) => m.id)),
            ];
            const filter = jmapFilter(excluded.length ? { inMailboxOtherThan: excluded } : null, opts);
            const { list, total } = await this.query(accountId, filter, single ? opts : { ...opts, offset: 0, limit: opts.offset + opts.limit });
            const items = list.map((e) => {
              const ids = Object.keys(e.mailboxIds ?? {}).map(ext);
              return toSummary(e, ids.find((id) => allowed.has(id)) ?? ids[0], ext);
            });
            return { items, total };
          }),
        );
        const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
        const failed = results.find((r) => r.status === 'rejected');
        if (failed && !ok.length) throw failed.reason;
        if (failed) this.log.debug({ err: failed.reason }, 'Suche: freigegebenes Konto nicht durchsuchbar');
        const total = ok.reduce((n, r) => n + r.total, 0);
        const items = single
          ? ok[0].items
          : ok.flatMap((r) => r.items).sort((a, b) => compareSummaries(a, b, opts.sort)).slice(opts.offset, opts.offset + opts.limit);
        return { items, total, offset: opts.offset, hasMore: opts.offset + items.length < total, ...(failed ? { incomplete: true } : {}) };
      })(),
    );
  }

  /** Rohe IDs eines Kontos laden */
  private async getEmails(ids: string[], properties = SUMMARY_PROPS, accountId?: string): Promise<JmapEmail[]> {
    const acc = accountId ?? (await this.aid());
    const r = await this.client.call([['Email/get', { accountId: acc, ids, properties }, 'g']]);
    return (r.get('g')!.list as JmapEmail[]) ?? [];
  }

  async getMessage(id: string): Promise<MessageWithFlags> {
    return this.wrap(
      (async () => {
        const ref = await this.split(id);
        const [e] = await this.getEmails([ref.id], SUMMARY_PROPS, ref.accountId);
        if (!e) throw new HttpError(404, 'Nachricht nicht gefunden');
        const raw = await this.client.download(e.blobId, 'message.eml', 'message/rfc822', ref.accountId);
        const parsed = await parseRaw(raw);
        this.cache.set(id, parsed);
        const summary = toSummary(e, undefined, await this.extFor(ref.accountId));
        if (!summary.preview) summary.preview = makePreview(parsed.text ?? '');
        return { summary, parsed };
      })(),
    );
  }

  async getAttachment(messageId: string, attachmentId: string): Promise<AttachmentContent> {
    const parsed = this.cache.get(messageId) ?? (await this.getMessage(messageId)).parsed;
    const att = parsed.attachments.find((a) => a.id === attachmentId);
    if (!att) throw new HttpError(404, 'Anhang nicht gefunden');
    return { filename: att.filename, contentType: att.contentType, content: att.content };
  }

  async setFlags(ids: string[], flags: { seen?: boolean; flagged?: boolean }): Promise<void> {
    const patch: Record<string, boolean | null> = {};
    if (flags.seen !== undefined) patch['keywords/$seen'] = flags.seen ? true : null;
    if (flags.flagged !== undefined) patch['keywords/$flagged'] = flags.flagged ? true : null;
    if (!Object.keys(patch).length) return;
    await this.wrap(
      (async () => {
        for (const [acc, raw] of groupIds(await this.aid(), ids)) {
          await this.setCheck('Email/set', { update: Object.fromEntries(raw.map((id) => [id, patch])) }, acc);
        }
      })(),
    );
  }

  async move(ids: string[], target: string): Promise<void> {
    await this.wrap(
      (async () => {
        const primary = await this.aid();
        const dest = splitId(primary, target);
        for (const [acc, raw] of groupIds(primary, ids)) {
          if (acc === dest.accountId) {
            await this.setCheck('Email/set', { update: Object.fromEntries(raw.map((id) => [id, { mailboxIds: { [dest.id]: true } }])) }, acc);
            continue;
          }
          // zwischen Konten: kopieren und Original entfernen (RFC 8621 §4.7)
          const r = await this.client.call([
            [
              'Email/copy',
              {
                fromAccountId: acc,
                accountId: dest.accountId,
                create: Object.fromEntries(raw.map((id, i) => [`c${i}`, { id, mailboxIds: { [dest.id]: true } }])),
                onSuccessDestroyOriginal: true,
              },
              'cp',
            ],
          ]);
          const res = r.get('cp')!;
          const first = Object.values(res.notCreated ?? {})[0] as { type?: string; description?: string } | undefined;
          if (first) throw new HttpError(502, `JMAP: ${first.type}${first.description ? ` – ${first.description}` : ''}`);
        }
      })(),
    );
  }

  async delete(ids: string[], permanent = false): Promise<void> {
    await this.wrap(
      (async () => {
        for (const [acc, raw] of groupIds(await this.aid(), ids)) {
          const trash = await this.roleId('trash', acc);
          if (permanent || !trash) {
            await this.setCheck('Email/set', { destroy: raw }, acc);
            continue;
          }
          const emails = await this.getEmails(raw, ['id', 'mailboxIds'], acc);
          const destroy = emails.filter((e) => e.mailboxIds?.[trash]).map((e) => e.id);
          const moveIds = emails.filter((e) => !e.mailboxIds?.[trash]).map((e) => e.id);
          await this.setCheck(
            'Email/set',
            {
              ...(destroy.length ? { destroy } : {}),
              ...(moveIds.length
                ? { update: Object.fromEntries(moveIds.map((id) => [id, { mailboxIds: { [trash]: true } }])) }
                : {}),
            },
            acc,
          );
        }
      })(),
    );
  }

  private async importRaw(raw: Buffer, mailboxId: string, keywords: Record<string, boolean>): Promise<string> {
    const accountId = await this.aid();
    const { blobId } = await this.client.upload(raw, 'message/rfc822');
    const r = await this.client.call([
      ['Email/import', { accountId, emails: { e: { blobId, mailboxIds: { [mailboxId]: true }, keywords } } }, 'i'],
    ]);
    const res = r.get('i')!;
    if (res.notCreated?.e) throw jmapImportError(res.notCreated.e as { type?: string; description?: string });
    return res.created.e.id as string;
  }

  private async identityId(email: string): Promise<string> {
    const accountId = await this.aid();
    const r = await this.client.call(
      [['Identity/get', { accountId, ids: null }, 'id']],
      [CAP_CORE, CAP_MAIL, CAP_SUBMISSION],
    );
    const list = (r.get('id')!.list as { id: string; email: string }[]) ?? [];
    const match =
      list.find((i) => i.email.toLowerCase() === email.toLowerCase()) ??
      list.find((i) => i.email.startsWith('*@') && email.toLowerCase().endsWith(i.email.slice(1).toLowerCase())) ??
      list[0];
    if (!match) throw new HttpError(400, 'Keine JMAP-Identität für den Versand gefunden');
    return match.id;
  }

  async send(msg: OutgoingMessage, opts: SendOptions = {}): Promise<void> {
    await this.wrap(
      (async () => {
        if (!(await this.client.hasSubmission())) throw new HttpError(400, 'JMAP-Server unterstützt keinen Versand');
        const accountId = await this.aid();
        const drafts = await this.roleId('drafts');
        const sent = await this.roleId('sent');
        const holding = drafts ?? sent;
        if (!holding) throw new HttpError(400, 'Weder Entwurfs- noch Gesendet-Ordner gefunden');
        const raw = await buildRaw(msg, { keepBcc: true });
        const emailId = await this.importRaw(raw, holding, { $seen: true, $draft: true });
        const identityId = await this.identityId(msg.from.address);
        // Empfangsbestätigung als DSN-Parameter, sofern der Server DSN unterstützt
        const dsn = msg.dsn && (await this.client.submissionExtensions(accountId)).includes('DSN');
        const envelope = {
          mailFrom: dsn ? { email: msg.from.address, parameters: { RET: 'HDRS' } } : { email: msg.from.address },
          rcptTo: [...msg.to, ...msg.cc, ...msg.bcc].map((a) =>
            dsn ? { email: a.address, parameters: { NOTIFY: 'SUCCESS,FAILURE,DELAY' } } : { email: a.address },
          ),
        };
        const onSuccess: Record<string, unknown> = { 'keywords/$draft': null };
        if (sent && holding !== sent) {
          onSuccess[`mailboxIds/${holding}`] = null;
          onSuccess[`mailboxIds/${sent}`] = true;
        }
        const r = await this.client.call(
          [
            [
              'EmailSubmission/set',
              {
                accountId,
                create: { s: { identityId, emailId, envelope } },
                onSuccessUpdateEmail: { '#s': onSuccess },
              },
              'sub',
            ],
          ],
          [CAP_CORE, CAP_MAIL, CAP_SUBMISSION],
        );
        const res = r.get('sub')!;
        if (res.notCreated?.s) {
          // Import wieder entfernen, damit kein verwaister Entwurf bleibt
          await this.setCheck('Email/set', { destroy: [emailId] }).catch(() => undefined);
          throw new HttpError(502, `Versand fehlgeschlagen: ${res.notCreated.s.type} ${res.notCreated.s.description ?? ''}`);
        }
        if (opts.replyToMessageId) {
          const orig = await this.split(opts.replyToMessageId);
          await this.setCheck('Email/set', { update: { [orig.id]: { 'keywords/$answered': true } } }, orig.accountId).catch(() => undefined);
        }
        if (opts.draftId) await this.setCheck('Email/set', { destroy: [opts.draftId] }).catch(() => undefined);
      })(),
    );
  }

  async sendRaw(raw: Buffer, from: string, to: string): Promise<void> {
    await this.wrap(
      (async () => {
        if (!(await this.client.hasSubmission())) throw new HttpError(400, 'JMAP-Server unterstützt keinen Versand');
        const accountId = await this.aid();
        const holding = (await this.roleId('drafts')) ?? (await this.roleId('sent'));
        if (!holding) throw new HttpError(400, 'Weder Entwurfs- noch Gesendet-Ordner gefunden');
        const emailId = await this.importRaw(raw, holding, { $seen: true, $draft: true });
        const identityId = await this.identityId(from);
        const r = await this.client.call(
          [
            [
              'EmailSubmission/set',
              {
                accountId,
                create: { s: { identityId, emailId, envelope: { mailFrom: { email: from }, rcptTo: [{ email: to }] } } },
                // die Nachricht soll nirgends liegen bleiben
                onSuccessDestroyEmail: ['#s'],
              },
              'sub',
            ],
          ],
          [CAP_CORE, CAP_MAIL, CAP_SUBMISSION],
        );
        const res = r.get('sub')!;
        if (res.notCreated?.s) {
          await this.setCheck('Email/set', { destroy: [emailId] }).catch(() => undefined);
          throw new HttpError(502, `Versand fehlgeschlagen: ${res.notCreated.s.type} ${res.notCreated.s.description ?? ''}`);
        }
      })(),
    );
  }

  async markMdnSent(id: string): Promise<void> {
    await this.wrap(
      (async () => {
        const { id: raw, accountId } = await this.split(id);
        await this.setCheck('Email/set', { update: { [raw]: { 'keywords/$mdnsent': true } } }, accountId);
      })(),
    );
  }

  async saveDraft(msg: OutgoingMessage, replaceId?: string | null): Promise<string | null> {
    return this.wrap(
      (async () => {
        const drafts = await this.roleId('drafts');
        if (!drafts) throw new HttpError(400, 'Kein Entwurfsordner gefunden');
        const raw = await buildRaw(msg, { keepBcc: true });
        const id = await this.importRaw(raw, drafts, { $seen: true, $draft: true });
        if (replaceId) await this.setCheck('Email/set', { destroy: [replaceId] }).catch(() => undefined);
        return id;
      })(),
    );
  }

  /**
   * JMAP Push via EventSource; neue Mails über Email/changes ermitteln.
   * Beobachtet das eigene Konto und alle freigegebenen Mail-Konten.
   */
  watch(listener: (ev: ProviderEvent) => void): () => void {
    let stopped = false;
    let retry = 0;
    let controller = new AbortController();
    /** letzter bekannter Email-State je Konto */
    const emailStates = new Map<string, string | null>();
    let timer: NodeJS.Timeout | null = null;

    const handleEmailChange = async (accountId: string, primary: boolean) => {
      const sinceState = emailStates.get(accountId);
      if (!sinceState) return;
      const r = await this.client.call([
        ['Email/changes', { accountId, sinceState, maxChanges: 200 }, 'c'],
        [
          'Email/get',
          {
            accountId,
            '#ids': { resultOf: 'c', name: 'Email/changes', path: '/created' },
            properties: SUMMARY_PROPS,
          },
          'g',
        ],
      ]);
      const changes = r.get('c')!;
      emailStates.set(accountId, changes.newState as string);
      const created = (r.get('g')!.list as JmapEmail[]) ?? [];
      // Benachrichtigungen nur für den eigenen Posteingang – freigegebene Ordner nur aktualisieren
      const inbox = primary ? await this.roleId('inbox') : null;
      let notified = false;
      for (const e of created) {
        if (inbox && e.mailboxIds?.[inbox] && !e.keywords?.$seen) {
          listener({ type: 'new', mailboxId: inbox, summary: toSummary(e, inbox) });
          notified = true;
        }
      }
      if (!notified || (changes.updated as string[])?.length || (changes.destroyed as string[])?.length || created.length) {
        listener({ type: 'changed', mailboxId: null });
      }
    };

    const report = statusReporter(listener);
    // aufeinanderfolgende Abbrüche des Streams (zurückgesetzt, wenn ein Stream länger lief)
    let breaks = 0;
    let connectedAt = 0;
    const run = async () => {
      if (stopped) return;
      report('connecting');
      controller = new AbortController();
      let connected = false;
      try {
        const accounts = (await this.client.mailAccounts()).slice(0, 16);
        const r = await this.client.call(accounts.map((a, i) => ['Email/get', { accountId: a.id, ids: [], properties: ['id'] }, `g${i}`]));
        accounts.forEach((a, i) => emailStates.set(a.id, (r.get(`g${i}`)?.state as string) ?? null));
        const isPrimary = new Map(accounts.map((a) => [a.id, a.primary]));
        report('ok');
        retry = 0;
        connected = true;
        connectedAt = Date.now();
        await this.client.subscribe(
          ['Email', 'Mailbox'],
          (changed) => {
            for (const [accountId, types] of Object.entries(changed)) {
              if (!isPrimary.has(accountId)) continue;
              if (types.Email && types.Email !== emailStates.get(accountId)) {
                handleEmailChange(accountId, isPrimary.get(accountId)!).catch((err) => {
                  this.log.debug({ err }, 'Email/changes fehlgeschlagen');
                  emailStates.set(accountId, null);
                  listener({ type: 'changed', mailboxId: null });
                });
              } else if (types.Mailbox) {
                listener({ type: 'changed', mailboxId: null });
              }
            }
          },
          controller.signal,
        );
      } catch (err) {
        if (stopped) return;
        if (connected && Date.now() - connectedAt > 60_000) breaks = 0;
        // Ein einzelner Abbruch eines laufenden Streams ist noch kein Fehler: sofort still neu verbinden.
        // Bricht er gleich wieder ab, wird das gemeldet (sonst endlose Neuverbindungen ohne Anzeige).
        if (connected && breaks++ === 0) {
          this.log.debug({ err, account: this.account.id }, 'JMAP-EventSource unterbrochen, verbinde neu');
          timer = setTimeout(run, 1_000);
          return;
        }
        report('error', err);
      }
      if (stopped) return;
      const delay = Math.min(5 * 60_000, 2_000 * 2 ** retry++);
      timer = setTimeout(run, delay);
    };
    void run();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller.abort();
    };
  }

  async close(): Promise<void> {
    /* zustandslos (HTTP) */
  }
}

const JMAP_SORT_PROPERTY: Record<MessageSortField, string> = {
  date: 'receivedAt',
  from: 'from',
  subject: 'subject',
  size: 'size',
};

/** Sortierung für Email/query; bei Gleichstand neueste zuerst */
export function jmapSort(sort: MessageSort = DEFAULT_MESSAGE_SORT) {
  const out = [{ property: JMAP_SORT_PROPERTY[sort.field], isAscending: sort.dir === 'asc' }];
  if (sort.field !== 'date') out.push({ property: 'receivedAt', isAscending: false });
  return out;
}

/** Email/import notCreated (RFC 8621) in eine verständliche Meldung übersetzen */
export function jmapImportError(e: { type?: string; description?: string }): HttpError {
  const detail = [e.type, e.description].filter(Boolean).join(': ');
  const known: Record<string, [number, string, string]> = {
    overQuota: [507, 'Das Postfach ist voll (Speicherkontingent erreicht).', 'mail_quota'],
    tooLarge: [413, 'Die Nachricht ist für den Mailserver zu groß.', 'mail_too_large'],
    invalidEmail: [502, 'Der Mailserver hat die Nachricht als ungültig abgelehnt.', 'mail_error'],
    forbidden: [403, 'Keine Berechtigung für diesen Ordner auf dem Mailserver.', 'mail_perm'],
  };
  const k = e.type ? known[e.type] : undefined;
  return k ? new HttpError(k[0], `${k[1]} (Server: ${detail})`, k[2]) : new HttpError(502, `Mailserver-Fehler beim Speichern: ${detail || 'unbekannt'}`, 'mail_error');
}
