import type { FastifyBaseLogger } from 'fastify';
import type { AddressDTO, JmapConfig, MailboxDTO, MailboxRole, MessageListDTO, MessageSummaryDTO } from '@postwerk/shared';
import {
  sortMailboxes,
  type AccountRecord,
  type AccountSecrets,
  type AttachmentContent,
  type ListOptions,
  type MailProvider,
  type MessageWithFlags,
  type OutgoingMessage,
  type ProviderEvent,
  type SendOptions,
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
}

const ROLES = new Set(['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive']);

function addr(list?: { name?: string | null; email: string }[] | null): AddressDTO[] {
  return (list ?? []).map((a) => ({ name: a.name || undefined, address: a.email }));
}

function toJmapAddr(a: AddressDTO) {
  return { name: a.name ?? null, email: a.address };
}

function toSummary(e: JmapEmail, mailboxId?: string): MessageSummaryDTO {
  const kw = e.keywords ?? {};
  return {
    id: e.id,
    mailboxId: mailboxId ?? Object.keys(e.mailboxIds ?? {})[0] ?? '',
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
    hasAttachments: !!e.hasAttachment,
    size: e.size ?? 0,
  };
}

export class JmapProvider implements MailProvider {
  readonly protocol = 'jmap' as const;
  readonly client: JmapClient;
  private roles = new Map<MailboxRole, string>();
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
        const accountId = await this.aid();
        const r = await this.client.call([['Mailbox/get', { accountId, ids: null }, 'm']]);
        const list = (r.get('m')!.list as JmapMailbox[]) ?? [];
        this.roles.clear();
        const out = list.map((m) => {
          const role = m.role && ROLES.has(m.role) ? (m.role as MailboxRole) : null;
          if (role && !this.roles.has(role)) this.roles.set(role, m.id);
          return {
            id: m.id,
            name: role === 'inbox' ? 'INBOX' : m.name,
            parentId: m.parentId,
            role,
            unread: m.unreadEmails ?? 0,
            total: m.totalEmails ?? 0,
            sortOrder: m.sortOrder ?? 0,
            delimiter: null,
          } satisfies MailboxDTO;
        });
        return sortMailboxes(out);
      })(),
    );
  }

  private async roleId(role: MailboxRole): Promise<string | null> {
    if (!this.roles.size) await this.listMailboxes();
    return this.roles.get(role) ?? null;
  }

  private async setCheck(method: string, args: Record<string, unknown>) {
    const accountId = await this.aid();
    const r = await this.client.call([[method, { accountId, ...args }, 's']]);
    const res = r.get('s')!;
    const errs = { ...(res.notCreated ?? {}), ...(res.notUpdated ?? {}), ...(res.notDestroyed ?? {}) };
    const first = Object.values(errs)[0] as { type?: string; description?: string } | undefined;
    if (first) throw new HttpError(502, `JMAP: ${first.type}${first.description ? ` – ${first.description}` : ''}`);
    return res;
  }

  async createMailbox(name: string, parentId?: string | null): Promise<void> {
    await this.wrap(this.setCheck('Mailbox/set', { create: { n: { name, parentId: parentId ?? null } } }));
  }

  async renameMailbox(id: string, newName: string): Promise<void> {
    await this.wrap(this.setCheck('Mailbox/set', { update: { [id]: { name: newName } } }));
  }

  async deleteMailbox(id: string): Promise<void> {
    await this.wrap(this.setCheck('Mailbox/set', { destroy: [id], onDestroyRemoveEmails: false }));
  }

  async listMessages(mailboxId: string, opts: ListOptions): Promise<MessageListDTO> {
    return this.wrap(
      (async () => {
        const accountId = await this.aid();
        const conditions: Record<string, unknown>[] = [{ inMailbox: mailboxId }];
        if (opts.search) conditions.push({ text: opts.search });
        if (opts.unreadOnly) conditions.push({ notKeyword: '$seen' });
        if (opts.flaggedOnly) conditions.push({ hasKeyword: '$flagged' });
        const filter = conditions.length === 1 ? conditions[0] : { operator: 'AND', conditions };
        const r = await this.client.call([
          [
            'Email/query',
            {
              accountId,
              filter,
              sort: [{ property: 'receivedAt', isAscending: false }],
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
        const total = (q.total as number) ?? list.length;
        return {
          items: list.map((e) => toSummary(e, mailboxId)),
          total,
          offset: opts.offset,
          hasMore: opts.offset + list.length < total,
        };
      })(),
    );
  }

  private async getEmails(ids: string[], properties = SUMMARY_PROPS): Promise<JmapEmail[]> {
    const accountId = await this.aid();
    const r = await this.client.call([['Email/get', { accountId, ids, properties }, 'g']]);
    return (r.get('g')!.list as JmapEmail[]) ?? [];
  }

  async getMessage(id: string): Promise<MessageWithFlags> {
    return this.wrap(
      (async () => {
        const [e] = await this.getEmails([id]);
        if (!e) throw new HttpError(404, 'Nachricht nicht gefunden');
        const raw = await this.client.download(e.blobId, 'message.eml', 'message/rfc822');
        const parsed = await parseRaw(raw);
        this.cache.set(id, parsed);
        const summary = toSummary(e);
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
    await this.wrap(this.setCheck('Email/set', { update: Object.fromEntries(ids.map((id) => [id, patch])) }));
  }

  async move(ids: string[], target: string): Promise<void> {
    await this.wrap(
      this.setCheck('Email/set', { update: Object.fromEntries(ids.map((id) => [id, { mailboxIds: { [target]: true } }])) }),
    );
  }

  async delete(ids: string[], permanent = false): Promise<void> {
    await this.wrap(
      (async () => {
        const trash = await this.roleId('trash');
        if (permanent || !trash) {
          await this.setCheck('Email/set', { destroy: ids });
          return;
        }
        const emails = await this.getEmails(ids, ['id', 'mailboxIds']);
        const destroy = emails.filter((e) => e.mailboxIds?.[trash]).map((e) => e.id);
        const moveIds = emails.filter((e) => !e.mailboxIds?.[trash]).map((e) => e.id);
        await this.setCheck('Email/set', {
          ...(destroy.length ? { destroy } : {}),
          ...(moveIds.length
            ? { update: Object.fromEntries(moveIds.map((id) => [id, { mailboxIds: { [trash]: true } }])) }
            : {}),
        });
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
    if (res.notCreated?.e) {
      throw new HttpError(502, `JMAP Import: ${res.notCreated.e.type} ${res.notCreated.e.description ?? ''}`);
    }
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
        const envelope = {
          mailFrom: { email: msg.from.address },
          rcptTo: [...msg.to, ...msg.cc, ...msg.bcc].map((a) => ({ email: a.address })),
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
        const updates: Record<string, Record<string, unknown>> = {};
        if (opts.replyToMessageId) updates[opts.replyToMessageId] = { 'keywords/$answered': true };
        if (Object.keys(updates).length) await this.setCheck('Email/set', { update: updates }).catch(() => undefined);
        if (opts.draftId) await this.setCheck('Email/set', { destroy: [opts.draftId] }).catch(() => undefined);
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

  /** JMAP Push via EventSource; neue Mails über Email/changes ermitteln */
  watch(listener: (ev: ProviderEvent) => void): () => void {
    let stopped = false;
    let retry = 0;
    let controller = new AbortController();
    let emailState: string | null = null;
    let timer: NodeJS.Timeout | null = null;

    const handleEmailChange = async () => {
      const accountId = await this.aid();
      if (!emailState) return;
      const r = await this.client.call([
        ['Email/changes', { accountId, sinceState: emailState, maxChanges: 200 }, 'c'],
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
      emailState = changes.newState as string;
      const created = (r.get('g')!.list as JmapEmail[]) ?? [];
      const inbox = await this.roleId('inbox');
      let notified = false;
      for (const e of created) {
        if (inbox && e.mailboxIds?.[inbox] && !e.keywords?.$seen) {
          listener({ type: 'new', mailboxId: inbox, summary: toSummary(e, inbox) });
          notified = true;
        }
      }
      if (!notified || (changes.updated as string[])?.length || (changes.destroyed as string[])?.length) {
        listener({ type: 'changed', mailboxId: null });
      }
    };

    const run = async () => {
      if (stopped) return;
      listener({ type: 'status', status: 'connecting' });
      controller = new AbortController();
      try {
        const accountId = await this.aid();
        const r = await this.client.call([['Email/get', { accountId, ids: [], properties: ['id'] }, 'g']]);
        emailState = r.get('g')!.state as string;
        listener({ type: 'status', status: 'ok' });
        retry = 0;
        await this.client.subscribe(
          ['Email', 'Mailbox'],
          (changed) => {
            const forAccount = changed[accountId];
            if (!forAccount) return;
            if (forAccount.Email && forAccount.Email !== emailState) {
              handleEmailChange().catch((err) => {
                this.log.debug({ err }, 'Email/changes fehlgeschlagen');
                emailState = null;
                listener({ type: 'changed', mailboxId: null });
              });
            } else if (forAccount.Mailbox) {
              listener({ type: 'changed', mailboxId: null });
            }
          },
          controller.signal,
        );
      } catch (err) {
        if (stopped) return;
        listener({ type: 'status', status: 'error', error: (err as Error).message });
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
