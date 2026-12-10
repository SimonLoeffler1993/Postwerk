import { randomBytes } from 'node:crypto';
import addressparser from 'nodemailer/lib/addressparser/index.js';
import type { FastifyBaseLogger } from 'fastify';
import type { AddressDTO, EasConfig, MailboxDTO, MailboxRole, MessageListDTO, MessageSummaryDTO } from '@postwerk/shared';
import { HttpError, badRequest, notFound } from '../../lib/errors.js';
import { LruCache } from '../../lib/lru.js';
import { buildRaw, htmlToText, makePreview, parseRaw } from '../mime.js';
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
  statusReporter,
} from '../provider.js';
import { EasClient, EasError } from './client.js';
import type { EasItem, EasStore } from './store.js';
import { child, children, el, num, text, type WNode } from './wbxml.js';

/** Ordnertypen mit E-Mails (MS-ASCMD 2.2.3.186.3) */
const MAIL_TYPES = new Set([1, 2, 3, 4, 5, 6, 12]);
const ROLE_BY_TYPE: Record<number, MailboxRole> = { 2: 'inbox', 3: 'drafts', 4: 'trash', 5: 'sent' };
const WINDOW = 100;
const PREVIEW_LEN = 255;
const HEARTBEAT_S = 480;

/* ---------- Sperren: Sync-Schlüssel dürfen nie parallel benutzt werden ---------- */

const locks = new Map<string, Promise<unknown>>();
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

/* ---------- IDs ---------- */

/** Nachrichten-ID = Ordner + Server-ID, URL-sicher kodiert */
export function encodeItemId(folderId: string, serverId: string): string {
  return Buffer.from(`${folderId}\u0000${serverId}`, 'utf8').toString('base64url');
}

export function decodeItemId(id: string): { folderId: string; serverId: string } {
  const s = Buffer.from(id, 'base64url').toString('utf8');
  const i = s.indexOf('\u0000');
  if (i < 0) throw notFound('Nachricht nicht gefunden');
  return { folderId: s.slice(0, i), serverId: s.slice(i + 1) };
}

/* ---------- Umwandlungen ---------- */

export function parseAddresses(s: string | undefined): AddressDTO[] {
  if (!s) return [];
  const out: AddressDTO[] = [];
  const walk = (list: addressparser.AddressOrGroup[]) => {
    for (const a of list) {
      if ('group' in a) walk(a.group ?? []);
      else if (a.address) out.push({ name: a.name || undefined, address: a.address });
    }
  };
  walk(addressparser(s));
  return out;
}

function formatAddresses(list: AddressDTO[]): string {
  return list.map((a) => (a.name ? `"${a.name.replace(/["\\]/g, '')}" <${a.address}>` : a.address)).join(', ');
}

/** ApplicationData eines Sync-Add in einen Cache-Eintrag übersetzen */
export function itemFromAppData(folderId: string, serverId: string, d: WNode | undefined): Omit<EasItem, 'draft'> {
  const body = child(d, 'AirSyncBase:Body');
  const bodyType = num(body, 'AirSyncBase:Type');
  const data = text(body, 'AirSyncBase:Data') ?? '';
  const previewSrc = text(d, 'AirSyncBase:Preview') || (bodyType === 2 ? htmlToText(data) : data);
  const atts = children(child(d, 'AirSyncBase:Attachments'), 'AirSyncBase:Attachment').concat(
    children(child(d, 'Email:Attachments'), 'Email:Attachment'),
  );
  const verb = num(d, 'Email2:LastVerbExecuted');
  const date = text(d, 'Email:DateReceived');
  return {
    folderId,
    serverId,
    date: date && !Number.isNaN(Date.parse(date)) ? new Date(date).toISOString() : new Date().toISOString(),
    subject: text(d, 'Email:Subject') ?? '',
    from: parseAddresses(text(d, 'Email:From')),
    to: parseAddresses(text(d, 'Email:To')),
    preview: makePreview(previewSrc, 200),
    seen: text(d, 'Email:Read') === '1',
    flagged: text(d, 'Email:Flag', 'Email:FlagStatus') === '2',
    answered: verb === 1 || verb === 2,
    hasAttachments: atts.some((a) => text(a, 'AirSyncBase:IsInline') !== '1'),
    size: num(body, 'AirSyncBase:EstimatedDataSize') ?? num(d, 'Email:BodySize') ?? 0,
  };
}

function toSummary(i: EasItem): MessageSummaryDTO {
  return {
    id: encodeItemId(i.folderId, i.serverId),
    mailboxId: i.folderId,
    threadId: null,
    from: i.from,
    to: i.to,
    subject: i.subject,
    preview: i.preview,
    date: i.date,
    seen: i.seen,
    flagged: i.flagged,
    answered: i.answered,
    draft: i.draft,
    hasAttachments: i.hasAttachments,
    size: i.size,
    mdnSent: !!i.mdnSent,
  };
}

function groupByFolder(ids: string[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const id of ids) {
    const { folderId, serverId } = decodeItemId(id);
    const list = m.get(folderId) ?? [];
    list.push(serverId);
    m.set(folderId, list);
  }
  return m;
}

const clientId = () => randomBytes(8).toString('hex');

interface SyncResult {
  added: EasItem[];
  changed: boolean;
  /** Antworten auf eigene Befehle (Responses-Element der ersten Runde) */
  responses?: WNode;
}

export class EasProvider implements MailProvider {
  readonly protocol = 'eas' as const;
  private client: EasClient;
  private cfg: EasConfig;
  private raws = new LruCache<string, Buffer>(16);
  private hierarchyFresh = 0;

  constructor(
    private account: AccountRecord,
    secrets: AccountSecrets,
    private store: EasStore,
    private log: FastifyBaseLogger,
  ) {
    this.cfg = account.config as EasConfig;
    this.client = new EasClient(this.cfg, secrets.password, store, log);
  }

  get version() {
    return this.client.version;
  }

  private lockKey(scope: string) {
    return `${this.account.id}:${scope}`;
  }

  async verify(): Promise<void> {
    await this.client.negotiate();
    await this.folderSync();
  }

  /* ------------------------------ Ordner ------------------------------ */

  private folderSync(force = true): Promise<boolean> {
    return withLock(this.lockKey('hierarchy'), async () => {
      if (!force && Date.now() - this.hierarchyFresh < 60_000 && (await this.store.folders()).length) return false;
      let changed = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await this.client.command('FolderSync', el('FolderHierarchy:FolderSync', el('FolderHierarchy:SyncKey', (await this.store.state()).folderSyncKey)));
        const status = num(res ?? undefined, 'FolderHierarchy:Status');
        if (status === 9 && attempt === 0) {
          await this.store.resetHierarchy();
          continue;
        }
        if (status !== 1) throw new EasError(`Ordnerabgleich fehlgeschlagen (Status ${status ?? '–'})`, status);
        const changes = child(res!, 'FolderHierarchy:Changes');
        for (const c of changes?.children ?? []) {
          const serverId = text(c, 'FolderHierarchy:ServerId');
          if (!serverId) continue;
          changed = true;
          if (c.tag === 'FolderHierarchy:Delete') await this.store.deleteFolder(serverId);
          else if (c.tag === 'FolderHierarchy:Add' || c.tag === 'FolderHierarchy:Update') {
            const parent = text(c, 'FolderHierarchy:ParentId');
            await this.store.upsertFolder({
              serverId,
              parentId: parent && parent !== '0' ? parent : null,
              name: text(c, 'FolderHierarchy:DisplayName') ?? serverId,
              type: num(c, 'FolderHierarchy:Type') ?? 1,
            });
          }
        }
        const key = text(res!, 'FolderHierarchy:SyncKey');
        if (key) await this.store.setState({ folderSyncKey: key });
        break;
      }
      this.hierarchyFresh = Date.now();
      return changed;
    });
  }

  private async ensureFolders() {
    if (!(await this.store.folders()).length) await this.folderSync();
  }

  private async mailFolders() {
    return (await this.store.folders()).filter((f) => MAIL_TYPES.has(f.type));
  }

  private async folderOrThrow(id: string) {
    const f = await this.store.folder(id);
    if (!f || !MAIL_TYPES.has(f.type)) throw notFound('Ordner nicht gefunden');
    return f;
  }

  async listMailboxes(): Promise<MailboxDTO[]> {
    await this.folderSync(false);
    const folders = await this.mailFolders();
    const ids = new Set(folders.map((f) => f.serverId));
    const counts = await this.store.counts();
    return sortMailboxes(
      folders.map((f) => {
        const parentId = f.parentId && ids.has(f.parentId) ? f.parentId : null;
        let role: MailboxRole = ROLE_BY_TYPE[f.type] ?? null;
        if (!role && !parentId && f.type === 12) {
          if (/^(junk|spam|junk[- ]?e-?mail)$/i.test(f.name)) role = 'junk';
          else if (/^archiv(e)?$/i.test(f.name)) role = 'archive';
        }
        const c = counts.get(f.serverId);
        return { id: f.serverId, name: f.name, parentId, role, unread: c?.unread ?? 0, total: c?.total ?? 0, sortOrder: 0, delimiter: null };
      }),
    );
  }

  private folderCommand(cmd: 'FolderCreate' | 'FolderUpdate' | 'FolderDelete', build: (syncKey: string) => WNode): Promise<WNode> {
    return withLock(this.lockKey('hierarchy'), async () => {
      for (let attempt = 0; ; attempt++) {
        const res = await this.client.command(cmd, build((await this.store.state()).folderSyncKey));
        const status = num(res ?? undefined, 'FolderHierarchy:Status');
        if (status === 9 && attempt === 0) {
          // Schlüssel veraltet: Hierarchie neu holen (ohne Sperre, wir halten sie bereits)
          this.hierarchyFresh = 0;
          await this.folderSyncUnlocked();
          continue;
        }
        if (status === 2) throw new HttpError(409, 'Ein Ordner mit diesem Namen existiert bereits', 'conflict');
        if (status !== 1) throw new EasError(`Ordneroperation fehlgeschlagen (Status ${status ?? '–'})`, status);
        const key = text(res!, 'FolderHierarchy:SyncKey');
        if (key) await this.store.setState({ folderSyncKey: key });
        return res!;
      }
    });
  }

  /** FolderSync ohne Sperre – nur aus folderCommand heraus */
  private async folderSyncUnlocked() {
    const res = await this.client.command('FolderSync', el('FolderHierarchy:FolderSync', el('FolderHierarchy:SyncKey', '0')));
    if (num(res ?? undefined, 'FolderHierarchy:Status') !== 1) throw new EasError('Ordnerabgleich fehlgeschlagen');
    const known = new Set<string>();
    for (const c of children(child(res!, 'FolderHierarchy:Changes'), 'FolderHierarchy:Add')) {
      const serverId = text(c, 'FolderHierarchy:ServerId')!;
      const parent = text(c, 'FolderHierarchy:ParentId');
      known.add(serverId);
      await this.store.upsertFolder({ serverId, parentId: parent && parent !== '0' ? parent : null, name: text(c, 'FolderHierarchy:DisplayName') ?? serverId, type: num(c, 'FolderHierarchy:Type') ?? 1 });
    }
    for (const f of await this.store.folders()) if (!known.has(f.serverId)) await this.store.deleteFolder(f.serverId);
    await this.store.setState({ folderSyncKey: text(res!, 'FolderHierarchy:SyncKey') ?? '0' });
  }

  async createMailbox(name: string, parentId?: string | null): Promise<void> {
    await this.ensureFolders();
    if (parentId) await this.folderOrThrow(parentId);
    const res = await this.folderCommand('FolderCreate', (key) =>
      el(
        'FolderHierarchy:FolderCreate',
        el('FolderHierarchy:SyncKey', key),
        el('FolderHierarchy:ParentId', parentId || '0'),
        el('FolderHierarchy:DisplayName', name),
        el('FolderHierarchy:Type', 12),
      ),
    );
    const serverId = text(res, 'FolderHierarchy:ServerId');
    if (serverId) await this.store.upsertFolder({ serverId, parentId: parentId || null, name, type: 12 });
  }

  async renameMailbox(id: string, newName: string): Promise<void> {
    await this.ensureFolders();
    const f = await this.folderOrThrow(id);
    if (ROLE_BY_TYPE[f.type]) throw badRequest('Spezialordner können nicht umbenannt werden');
    await this.folderCommand('FolderUpdate', (key) =>
      el(
        'FolderHierarchy:FolderUpdate',
        el('FolderHierarchy:SyncKey', key),
        el('FolderHierarchy:ServerId', id),
        el('FolderHierarchy:ParentId', f.parentId ?? '0'),
        el('FolderHierarchy:DisplayName', newName),
      ),
    );
    await this.store.upsertFolder({ ...f, name: newName });
  }

  async deleteMailbox(id: string): Promise<void> {
    await this.ensureFolders();
    const f = await this.folderOrThrow(id);
    if (ROLE_BY_TYPE[f.type]) throw badRequest('Spezialordner können nicht gelöscht werden');
    await this.folderCommand('FolderDelete', (key) => el('FolderHierarchy:FolderDelete', el('FolderHierarchy:SyncKey', key), el('FolderHierarchy:ServerId', id)));
    await this.store.deleteFolder(id);
  }

  /* ------------------------------ Sync ------------------------------ */

  /**
   * Ordner inkrementell mit dem Cache abgleichen. Eigene Befehle (Change/Delete/Add)
   * werden in der ersten Runde mitgeschickt.
   */
  private syncFolder(folderId: string, opts: { commands?: WNode[]; maxRounds?: number; deletesAsMoves?: boolean } = {}): Promise<SyncResult> {
    return withLock(this.lockKey(`f:${folderId}`), async () => {
      const result: SyncResult = { added: [], changed: false };
      let commands = opts.commands?.length ? opts.commands : undefined;
      const maxRounds = opts.maxRounds ?? 10;
      let resets = 0;

      for (let round = 0; round < maxRounds + 1; round++) {
        const folder = await this.store.folder(folderId);
        if (!folder) throw notFound('Ordner nicht gefunden');

        if (folder.syncKey === '0') {
          const res = await this.client.command(
            'Sync',
            el('AirSync:Sync', el('AirSync:Collections', el('AirSync:Collection', el('AirSync:SyncKey', '0'), el('AirSync:CollectionId', folderId)))),
          );
          const coll = child(res ?? undefined, 'AirSync:Collections', 'AirSync:Collection');
          const st = num(coll, 'AirSync:Status') ?? num(res ?? undefined, 'AirSync:Status');
          const key = text(coll, 'AirSync:SyncKey');
          if (st === 12 || st === 8) {
            await this.folderSync();
            throw notFound('Ordner nicht gefunden');
          }
          if (st !== 1 || !key) throw new EasError(`Synchronisation fehlgeschlagen (Status ${st ?? '–'})`, st);
          await this.store.setFolderSync(folderId, key, false);
          continue;
        }

        const body = el(
          'AirSync:Sync',
          el(
            'AirSync:Collections',
            el(
              'AirSync:Collection',
              el('AirSync:SyncKey', folder.syncKey),
              el('AirSync:CollectionId', folderId),
              el('AirSync:DeletesAsMoves', opts.deletesAsMoves === false ? 0 : 1),
              el('AirSync:GetChanges', 1),
              el('AirSync:WindowSize', WINDOW),
              el(
                'AirSync:Options',
                el('AirSync:FilterType', 0),
                el('AirSyncBase:BodyPreference', el('AirSyncBase:Type', 1), el('AirSyncBase:TruncationSize', PREVIEW_LEN)),
              ),
              commands && el('AirSync:Commands', commands),
            ),
          ),
        );
        const res = await this.client.command('Sync', body);
        if (!res) {
          // leere Antwort = keine Änderungen
          await this.store.setFolderSync(folderId, folder.syncKey, true);
          break;
        }
        const top = num(res, 'AirSync:Status');
        const coll = child(res, 'AirSync:Collections', 'AirSync:Collection');
        const st = num(coll, 'AirSync:Status') ?? top;
        if (st === 3 && resets++ < 1) {
          // ungültiger SyncKey → Ordner neu aufbauen
          this.log.warn({ folderId }, 'ActiveSync: SyncKey ungültig, Ordner wird neu synchronisiert');
          await this.store.resetFolder(folderId);
          if (commands) throw new HttpError(409, 'Der Ordner wurde neu synchronisiert – bitte erneut versuchen', 'eas_resync');
          continue;
        }
        if (st === 12) {
          await this.folderSync();
          throw new HttpError(409, 'Die Ordnerstruktur hat sich geändert – bitte erneut versuchen', 'eas_hierarchy');
        }
        if (st !== 1) throw new EasError(`Synchronisation fehlgeschlagen (Status ${st ?? '–'})`, st);

        if (commands) result.responses = child(coll, 'AirSync:Responses');
        commands = undefined;

        for (const c of child(coll, 'AirSync:Commands')?.children ?? []) {
          const serverId = text(c, 'AirSync:ServerId');
          if (!serverId) continue;
          result.changed = true;
          const data = child(c, 'AirSync:ApplicationData');
          if (c.tag === 'AirSync:Add') {
            const item = itemFromAppData(folderId, serverId, data);
            await this.store.upsertItem(item);
            result.added.push({ ...item, draft: folder.type === 3 });
          } else if (c.tag === 'AirSync:Change') {
            const f: { seen?: boolean; flagged?: boolean; answered?: boolean } = {};
            if (child(data, 'Email:Read')) f.seen = text(data, 'Email:Read') === '1';
            if (child(data, 'Email:Flag')) f.flagged = text(data, 'Email:Flag', 'Email:FlagStatus') === '2';
            const verb = num(data, 'Email2:LastVerbExecuted');
            if (verb !== undefined) f.answered = verb === 1 || verb === 2;
            await this.store.updateFlags(serverId, f);
          } else if (c.tag === 'AirSync:Delete' || c.tag === 'AirSync:SoftDelete') {
            await this.store.deleteItem(serverId);
          }
        }

        const key = text(coll, 'AirSync:SyncKey') ?? folder.syncKey;
        const more = !!child(coll, 'AirSync:MoreAvailable');
        await this.store.setFolderSync(folderId, key, !more);
        if (!more || round + 1 >= maxRounds) break;
      }
      return result;
    });
  }

  /* ------------------------------ Lesen ------------------------------ */

  async listMessages(mailboxId: string, opts: ListOptions): Promise<MessageListDTO> {
    await this.ensureFolders();
    const folder = await this.folderOrThrow(mailboxId);
    // Beim Blättern über den Cache hinaus weitere Fenster holen
    const needed = opts.offset + opts.limit;
    const cached = (await this.store.counts()).get(mailboxId)?.total ?? 0;
    const rounds = folder.complete || needed <= cached ? 3 : Math.min(20, Math.ceil((needed - cached) / WINDOW) + 2);
    await this.syncFolder(mailboxId, { maxRounds: rounds });
    const complete = (await this.store.folder(mailboxId))?.complete ?? true;
    const { items, total } = await this.store.listItems(mailboxId, opts);
    return {
      items: items.map(toSummary),
      total,
      offset: opts.offset,
      hasMore: opts.offset + items.length < total || !complete,
    };
  }

  private async fetchMime(folderId: string, serverId: string): Promise<{ raw: Buffer; props?: WNode }> {
    const res = await this.client.command(
      'ItemOperations',
      el(
        'ItemOperations:ItemOperations',
        el(
          'ItemOperations:Fetch',
          el('ItemOperations:Store', 'Mailbox'),
          el('AirSync:CollectionId', folderId),
          el('AirSync:ServerId', serverId),
          el('ItemOperations:Options', el('AirSync:MIMESupport', 2), el('AirSyncBase:BodyPreference', el('AirSyncBase:Type', 4))),
        ),
      ),
      { timeoutMs: 120_000 },
    );
    const top = num(res ?? undefined, 'ItemOperations:Status');
    if (top !== 1) throw new EasError(`Abruf fehlgeschlagen (Status ${top ?? '–'})`, top);
    const fetch = child(res!, 'ItemOperations:Response', 'ItemOperations:Fetch');
    const st = num(fetch, 'ItemOperations:Status');
    if (st === 6 || st === 8) {
      await this.store.deleteItem(serverId);
      throw notFound('Nachricht nicht gefunden');
    }
    if (st !== 1) throw new EasError(`Abruf fehlgeschlagen (Status ${st ?? '–'})`, st);
    const props = child(fetch, 'ItemOperations:Properties');
    const data = child(props, 'AirSyncBase:Body', 'AirSyncBase:Data') ?? child(props, 'Email:MIMEData');
    if (!data?.value) throw new EasError('Der Server lieferte keine MIME-Daten');
    return { raw: data.value, props };
  }

  private async raw(id: string): Promise<{ raw: Buffer; props?: WNode }> {
    const hit = this.raws.get(id);
    if (hit) return { raw: hit };
    const { folderId, serverId } = decodeItemId(id);
    const r = await this.fetchMime(folderId, serverId);
    this.raws.set(id, r.raw);
    return r;
  }

  async getMessage(id: string): Promise<MessageWithFlags> {
    const { folderId, serverId } = decodeItemId(id);
    const { raw, props } = await this.raw(id);
    const parsed = await parseRaw(raw);
    const cached = await this.store.item(serverId);
    const summary: MessageSummaryDTO = cached
      ? toSummary(cached)
      : {
          id,
          mailboxId: folderId,
          threadId: null,
          from: parsed.from,
          to: parsed.to,
          subject: parsed.subject,
          preview: makePreview(parsed.text ?? '', 200),
          date: parsed.date,
          seen: text(props, 'Email:Read') === '1',
          flagged: text(props, 'Email:Flag', 'Email:FlagStatus') === '2',
          answered: false,
          draft: (await this.store.folder(folderId))?.type === 3,
          hasAttachments: parsed.attachments.some((a) => !a.inline),
          size: raw.length,
        };
    return { summary, parsed };
  }

  async getAttachment(messageId: string, attachmentId: string): Promise<AttachmentContent> {
    const { raw } = await this.raw(messageId);
    const parsed = await parseRaw(raw);
    const a = parsed.attachments.find((x) => x.id === attachmentId);
    if (!a) throw notFound('Anhang nicht gefunden');
    return { filename: a.filename, contentType: a.contentType, content: a.content };
  }

  /* ------------------------------ Ändern ------------------------------ */

  private checkResponses(responses: WNode | undefined, what: string) {
    for (const r of responses?.children ?? []) {
      const st = num(r, 'AirSync:Status');
      if (st !== undefined && st !== 1) {
        this.log.warn({ what, status: st, serverId: text(r, 'AirSync:ServerId') }, 'ActiveSync: Befehl abgelehnt');
        if (st === 8) continue; // Objekt existiert nicht mehr – egal
        throw new EasError(`${what} fehlgeschlagen (Status ${st})`, st);
      }
    }
  }

  async setFlags(ids: string[], flags: { seen?: boolean; flagged?: boolean }): Promise<void> {
    if (flags.seen === undefined && flags.flagged === undefined) return;
    await this.ensureFolders();
    for (const [folderId, serverIds] of groupByFolder(ids)) {
      const data = [
        flags.seen !== undefined && el('Email:Read', flags.seen ? 1 : 0),
        flags.flagged !== undefined &&
          (flags.flagged ? el('Email:Flag', el('Email:FlagStatus', 2), el('Email:FlagType', 'Follow up')) : el('Email:Flag')),
      ];
      const commands = serverIds.map((sid) => el('AirSync:Change', el('AirSync:ServerId', sid), el('AirSync:ApplicationData', data)));
      const r = await this.syncFolder(folderId, { commands, maxRounds: 1 });
      this.checkResponses(r.responses, 'Markieren');
      for (const sid of serverIds) await this.store.updateFlags(sid, flags);
    }
  }

  async move(ids: string[], targetMailboxId: string): Promise<void> {
    await this.ensureFolders();
    await this.folderOrThrow(targetMailboxId);
    const moves: { folderId: string; serverId: string }[] = [];
    for (const [folderId, sids] of groupByFolder(ids)) {
      if (folderId === targetMailboxId) continue;
      for (const serverId of sids) moves.push({ folderId, serverId });
    }
    if (!moves.length) return;
    const res = await this.client.command(
      'MoveItems',
      el(
        'Move:MoveItems',
        moves.map((m) => el('Move:Move', el('Move:SrcMsgId', m.serverId), el('Move:SrcFldId', m.folderId), el('Move:DstFldId', targetMailboxId))),
      ),
    );
    let failed = 0;
    for (const r of children(res ?? undefined, 'Move:Response')) {
      const src = text(r, 'Move:SrcMsgId')!;
      const st = num(r, 'Move:Status');
      if (st === 3) {
        const dst = text(r, 'Move:DstMsgId') || src;
        await this.store.moveItem(src, targetMailboxId, dst);
      } else {
        failed++;
        this.log.warn({ src, status: st }, 'ActiveSync: Verschieben fehlgeschlagen');
      }
    }
    if (failed) throw new EasError(`${failed} Nachricht(en) konnten nicht verschoben werden`);
  }

  async delete(ids: string[], permanent = false): Promise<void> {
    await this.ensureFolders();
    const trash = (await this.store.folderByType(4))?.serverId;
    for (const [folderId, serverIds] of groupByFolder(ids)) {
      const hard = permanent || !trash || folderId === trash;
      const commands = serverIds.map((sid) => el('AirSync:Delete', el('AirSync:ServerId', sid)));
      const r = await this.syncFolder(folderId, { commands, maxRounds: 1, deletesAsMoves: !hard });
      this.checkResponses(r.responses, 'Löschen');
      for (const sid of serverIds) await this.store.deleteItem(sid);
      for (const sid of serverIds) this.raws.delete(encodeItemId(folderId, sid));
    }
  }

  /* ------------------------------ Senden ------------------------------ */

  async send(msg: OutgoingMessage, opts: SendOptions = {}): Promise<void> {
    // Bcc bleibt im MIME – der Server entfernt es beim Versand
    const mime = await buildRaw(msg, { keepBcc: true });
    let sent = false;

    if (opts.replyToMessageId) {
      // SmartReply mit ReplaceMime: unsere MIME geht unverändert raus, der Server markiert das Original als beantwortet
      try {
        const { folderId, serverId } = decodeItemId(opts.replyToMessageId);
        await this.compose('SmartReply', mime, el('ComposeMail:Source', el('ComposeMail:FolderId', folderId), el('ComposeMail:ItemId', serverId)));
        await this.store.updateFlags(serverId, { answered: true });
        sent = true;
      } catch (e) {
        if (e instanceof EasError && e.httpStatus === 401) throw e;
        this.log.info({ err: e }, 'ActiveSync: SmartReply nicht möglich, sende normal');
      }
    }
    if (!sent) await this.compose('SendMail', mime, null);

    if (opts.draftId) {
      try {
        await this.delete([opts.draftId], true);
      } catch (e) {
        this.log.warn({ err: e }, 'ActiveSync: Entwurf nach dem Senden nicht entfernt');
      }
    }
  }

  async sendMdn(raw: Buffer, _from?: string, _to?: string): Promise<void> {
    // Empfänger stehen im MIME; die Bestätigung nicht in „Gesendet“ ablegen
    await this.compose('SendMail', raw, null, false);
  }

  async markMdnSent(id: string): Promise<void> {
    const { serverId } = decodeItemId(id);
    await this.store.updateFlags(serverId, { mdnSent: true });
  }

  private async compose(cmd: 'SendMail' | 'SmartReply', mime: Buffer, source: WNode | null, saveInSent = true) {
    const tag = `ComposeMail:${cmd}`;
    const body = el(tag, el('ComposeMail:ClientId', clientId()), source, saveInSent && el('ComposeMail:SaveInSentItems'), source && el('ComposeMail:ReplaceMime'), el('ComposeMail:Mime', mime));
    const res = await this.client.command(cmd, body, { timeoutMs: 120_000 });
    const st = num(res ?? undefined, 'ComposeMail:Status');
    if (res && st !== undefined && st !== 1) throw new EasError(`Senden fehlgeschlagen (Status ${st})`, st);
  }

  async saveDraft(msg: OutgoingMessage, replaceId?: string | null): Promise<string | null> {
    await this.client.ensureVersion();
    if (this.client.versionNumber < 16) throw badRequest('Entwürfe benötigen ActiveSync 16 oder neuer');
    await this.ensureFolders();
    const drafts = await this.store.folderByType(3);
    if (!drafts) throw notFound('Kein Entwürfe-Ordner vorhanden');
    const cid = clientId();
    const attachments = msg.attachments.length
      ? el(
          'AirSyncBase:Attachments',
          msg.attachments.map((a, i) =>
            el(
              'AirSyncBase:Add',
              el('AirSyncBase:ClientId', `${cid}-${i}`),
              el('AirSyncBase:Content', a.content),
              el('AirSyncBase:Method', 1),
              el('AirSyncBase:DisplayName', a.filename),
              el('AirSyncBase:ContentType', a.contentType),
              a.cid && el('AirSyncBase:ContentId', a.cid),
              a.inline && el('AirSyncBase:IsInline', 1),
            ),
          ),
        )
      : null;
    const add = el(
      'AirSync:Add',
      el('AirSync:ClientId', cid),
      el(
        'AirSync:ApplicationData',
        msg.to.length && el('Email:To', formatAddresses(msg.to)),
        msg.cc.length && el('Email:Cc', formatAddresses(msg.cc)),
        el('Email:Subject', msg.subject),
        el('Email:Importance', 1),
        el('Email:Read', 1),
        msg.bcc.length && el('Email2:Bcc', formatAddresses(msg.bcc)),
        el('AirSyncBase:Body', el('AirSyncBase:Type', 2), el('AirSyncBase:Data', msg.html || ' ')),
        attachments,
      ),
    );
    const r = await this.syncFolder(drafts.serverId, { commands: [add], maxRounds: 1 });
    const resp = children(r.responses, 'AirSync:Add').find((x) => text(x, 'AirSync:ClientId') === cid);
    const st = num(resp, 'AirSync:Status');
    const serverId = text(resp, 'AirSync:ServerId');
    if (st !== 1 || !serverId) throw new EasError(`Entwurf konnte nicht gespeichert werden (Status ${st ?? '–'})`, st);

    await this.store.upsertItem({
      folderId: drafts.serverId,
      serverId,
      date: new Date().toISOString(),
      subject: msg.subject,
      from: [msg.from],
      to: msg.to,
      preview: makePreview(msg.text ?? htmlToText(msg.html), 200),
      seen: true,
      flagged: false,
      answered: false,
      hasAttachments: msg.attachments.some((a) => !a.inline),
      size: msg.html.length,
    });
    if (replaceId) {
      try {
        await this.delete([replaceId], true);
      } catch (e) {
        this.log.warn({ err: e }, 'ActiveSync: alter Entwurf nicht entfernt');
      }
    }
    return encodeItemId(drafts.serverId, serverId);
  }

  /* ------------------------------ Push ------------------------------ */

  watch(listener: (ev: ProviderEvent) => void): () => void {
    const ctrl = new AbortController();
    let heartbeat = HEARTBEAT_S;
    let maxFolders = 50;
    let backoff = 5_000;

    const report = statusReporter(listener);
    const loop = async () => {
      report('connecting');
      while (!ctrl.signal.aborted) {
        try {
          await this.ensureFolders();
          const inbox = await this.store.folderByType(2);
          // Posteingang muss einen SyncKey haben, bevor Ping ihn überwachen kann
          if (inbox && inbox.syncKey === '0') await this.syncFolder(inbox.serverId, { maxRounds: 1 });
          const watched = (await this.mailFolders())
            .filter((f) => f.syncKey !== '0')
            .sort((a, b) => (a.type === 2 ? -1 : b.type === 2 ? 1 : 0))
            .slice(0, maxFolders);
          if (!watched.length) throw new EasError('Keine Ordner zum Überwachen');
          // Ordner kommen aus dem lokalen Speicher: „ok“ erst nach einer echten Anfrage an den Server melden
          if (report.state !== 'ok') {
            await this.folderSync();
            report('ok');
          }

          const res = await this.client.command(
            'Ping',
            el(
              'Ping:Ping',
              el('Ping:HeartbeatInterval', heartbeat),
              el('Ping:Folders', watched.map((f) => el('Ping:Folder', el('Ping:Id', f.serverId), el('Ping:Class', 'Email')))),
            ),
            { timeoutMs: (heartbeat + 60) * 1000, signal: ctrl.signal },
          );
          if (ctrl.signal.aborted) return;
          backoff = 5_000;
          const st = num(res ?? undefined, 'Ping:Status') ?? 1;
          if (st === 1) continue;
          if (st === 2) {
            const ids = children(child(res!, 'Ping:Folders'), 'Ping:Folder').map((f) => text(f) ?? '').filter(Boolean);
            for (const id of ids) await this.emitFolderChanges(id, inbox?.serverId, listener);
            continue;
          }
          if (st === 5) {
            heartbeat = num(res!, 'Ping:HeartbeatInterval') ?? 300;
            continue;
          }
          if (st === 6) {
            maxFolders = Math.max(1, num(res!, 'Ping:MaxFolders') ?? 10);
            continue;
          }
          if (st === 7) {
            await this.folderSync();
            listener({ type: 'changed', mailboxId: null });
            continue;
          }
          throw new EasError(`Ping fehlgeschlagen (Status ${st})`, st);
        } catch (e) {
          if (ctrl.signal.aborted) return;
          const msg = e instanceof Error ? e.message : String(e);
          this.log.warn({ err: msg, account: this.account.id }, 'ActiveSync: Überwachung unterbrochen');
          report('error', e);
          await new Promise<void>((r) => {
            const t = setTimeout(r, backoff);
            ctrl.signal.addEventListener('abort', () => {
              clearTimeout(t);
              r();
            });
          });
          backoff = Math.min(backoff * 2, 5 * 60_000);
        }
      }
    };
    void loop();
    return () => ctrl.abort();
  }

  private async emitFolderChanges(folderId: string, inboxId: string | undefined, listener: (ev: ProviderEvent) => void) {
    const r = await this.syncFolder(folderId, { maxRounds: 5 });
    if (folderId === inboxId && r.added.length && r.added.length <= 10) {
      for (const it of r.added) listener({ type: 'new', mailboxId: folderId, summary: toSummary(it) });
    } else if (r.changed) {
      listener({ type: 'changed', mailboxId: folderId });
    }
  }

  async close(): Promise<void> {
    // keine dauerhafte Verbindung
  }
}
