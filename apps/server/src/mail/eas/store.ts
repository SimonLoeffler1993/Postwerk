import { compareSummaries, DEFAULT_MESSAGE_SORT, parseSearch, searchDayStart, type AddressDTO, type MessageSort, type SearchQuery } from '@postwerk/shared';
import type { Db } from '../../db/index.js';
import type { EasItem as EasItemRow } from '../../generated/prisma/client';

export interface EasState {
  policyKey: string | null;
  folderSyncKey: string;
  protocolVersion: string | null;
}

export interface EasFolder {
  serverId: string;
  parentId: string | null;
  name: string;
  type: number;
  syncKey: string;
  complete: boolean;
}

export interface EasItem {
  folderId: string;
  serverId: string;
  date: string;
  subject: string;
  from: AddressDTO[];
  to: AddressDTO[];
  preview: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
  hasAttachments: boolean;
  size: number;
  /** angeforderte Lesebestätigung beantwortet – EAS kennt kein $MDNSent, daher nur lokal */
  mdnSent?: boolean;
}

export type EasItemInput = Omit<EasItem, 'draft'>;
export type EasFlags = { seen?: boolean; flagged?: boolean; answered?: boolean; mdnSent?: boolean };

export interface ItemQuery {
  offset: number;
  limit: number;
  search?: string;
  /** Treffer der Serversuche: passen auch dann, wenn `search` im Cache nichts findet */
  alsoIds?: string[];
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  /** Standard: Datum absteigend */
  sort?: MessageSort;
}

const DEFAULT_STATE: EasState = { policyKey: null, folderSyncKey: '0', protocolVersion: null };
const DRAFTS_TYPE = 3;

type Searchable = Pick<EasItem, 'from' | 'to' | 'subject' | 'preview' | 'date' | 'hasAttachments'>;

const inText = (value: string, needle: string) => value.toLowerCase().includes(needle.toLowerCase());
const inAddresses = (list: AddressDTO[], needle: string) => list.some((a) => inText(a.name ?? '', needle) || inText(a.address, needle));

/** Feldbedingungen einer Suche (ohne die freien Suchwörter) */
export function matchesFields(i: Searchable, q: SearchQuery): boolean {
  return (
    q.from.every((v) => inAddresses(i.from, v)) &&
    q.to.every((v) => inAddresses(i.to, v)) &&
    q.subject.every((v) => inText(i.subject, v)) &&
    (!q.attachment || i.hasAttachments) &&
    (!q.since || i.date >= searchDayStart(q.since).toISOString()) &&
    (!q.until || i.date < searchDayStart(q.until, 1).toISOString())
  );
}

function matchesSearch(i: Searchable, q: SearchQuery): boolean {
  return matchesFields(i, q) && q.words.every((v) => inText(i.subject, v) || inText(i.preview, v) || inAddresses(i.from, v) || inAddresses(i.to, v));
}

/** Schreibweisen eines Suchworts: SQLite gleicht bei LIKE nur A–Z an, nicht Ä/ä */
function spellings(v: string): string[] {
  if (!/[^\x00-\x7f]/.test(v)) return [v];
  const lower = v.toLowerCase();
  return [...new Set([v, lower, v.toUpperCase(), lower.charAt(0).toUpperCase() + lower.slice(1)])];
}

/** Suche als Prisma-Bedingungen (alle müssen zutreffen) */
function searchWhere(q: SearchQuery) {
  const any = (fields: ('subject' | 'fromJson' | 'toJson' | 'preview')[], v: string) => ({
    OR: fields.flatMap((f) => spellings(v).map((s) => ({ [f]: { contains: s } }))),
  });
  return [
    ...q.words.map((v) => any(['subject', 'fromJson', 'toJson', 'preview'], v)),
    ...q.from.map((v) => any(['fromJson'], v)),
    ...q.to.map((v) => any(['toJson'], v)),
    ...q.subject.map((v) => any(['subject'], v)),
    ...(q.attachment ? [{ hasAttachments: true }] : []),
    ...(q.since ? [{ date: { gte: searchDayStart(q.since).toISOString() } }] : []),
    ...(q.until ? [{ date: { lt: searchDayStart(q.until, 1).toISOString() } }] : []),
  ];
}

/** Synchronisationszustand und Nachrichten-Cache eines EAS-Postfachs */
export interface EasStore {
  readonly accountId: string;

  state(): Promise<EasState>;
  setState(patch: Partial<EasState>): Promise<void>;
  /** Ordnerhierarchie verwerfen (z.B. ungültiger FolderSync-SyncKey) */
  resetHierarchy(): Promise<void>;

  folders(): Promise<EasFolder[]>;
  folder(serverId: string): Promise<EasFolder | undefined>;
  folderByType(type: number): Promise<EasFolder | undefined>;
  upsertFolder(f: Pick<EasFolder, 'serverId' | 'parentId' | 'name' | 'type'>): Promise<void>;
  deleteFolder(serverId: string): Promise<void>;
  setFolderSync(serverId: string, syncKey: string, complete?: boolean): Promise<void>;
  /** Ordner-Cache leeren und neu synchronisieren lassen */
  resetFolder(serverId: string): Promise<void>;
  counts(): Promise<Map<string, { total: number; unread: number }>>;

  item(serverId: string): Promise<EasItem | undefined>;
  upsertItem(i: EasItemInput): Promise<void>;
  updateFlags(serverId: string, f: EasFlags): Promise<void>;
  deleteItem(serverId: string): Promise<void>;
  /** Nachricht nach dem Verschieben unter neuer ID im Zielordner ablegen */
  moveItem(serverId: string, folderId: string, newServerId: string): Promise<void>;
  /** Nachrichten eines Ordners bzw. mehrerer Ordner (Suche im ganzen Postfach) */
  listItems(folderIds: string | string[], q: ItemQuery): Promise<{ items: EasItem[]; total: number }>;
  /** Nachrichten eines Ordners mit genau diesen Empfangszeiten */
  itemsByDate(folderId: string, dates: string[]): Promise<EasItem[]>;
}

/* ------------------------------------------------------------------ */
/*                     Dauerhaft: Postwerk-Datenbank                    */
/* ------------------------------------------------------------------ */

const toItem = (r: EasItemRow, draftFolder: string | null): EasItem => ({
  folderId: r.folderId,
  serverId: r.serverId,
  date: r.date,
  subject: r.subject,
  from: JSON.parse(r.fromJson),
  to: JSON.parse(r.toJson),
  preview: r.preview,
  seen: r.seen,
  flagged: r.flagged,
  answered: r.answered,
  draft: r.folderId === draftFolder,
  hasAttachments: r.hasAttachments,
  size: r.size,
  mdnSent: r.mdnSent,
});

const itemData = (i: EasItemInput) => ({
  folderId: i.folderId,
  date: i.date,
  subject: i.subject,
  fromJson: JSON.stringify(i.from),
  toJson: JSON.stringify(i.to),
  preview: i.preview,
  seen: i.seen,
  flagged: i.flagged,
  answered: i.answered,
  hasAttachments: i.hasAttachments,
  size: i.size,
  // fehlt beim Sync → bleibt beim Upsert erhalten
  mdnSent: i.mdnSent,
});

export class PrismaEasStore implements EasStore {
  constructor(
    private db: Db,
    readonly accountId: string,
  ) {}

  private key(serverId: string) {
    return { accountId_serverId: { accountId: this.accountId, serverId } };
  }

  /* ---------- Zustand ---------- */

  async state(): Promise<EasState> {
    const r = await this.db.easState.findUnique({ where: { accountId: this.accountId } });
    return r ? { policyKey: r.policyKey, folderSyncKey: r.folderSyncKey, protocolVersion: r.protocolVersion } : { ...DEFAULT_STATE };
  }

  async setState(patch: Partial<EasState>) {
    const s = { ...(await this.state()), ...patch };
    await this.db.easState.upsert({
      where: { accountId: this.accountId },
      create: { accountId: this.accountId, ...s },
      update: s,
    });
  }

  async resetHierarchy() {
    await this.db.easItem.deleteMany({ where: { accountId: this.accountId } });
    await this.db.easFolder.deleteMany({ where: { accountId: this.accountId } });
    await this.setState({ folderSyncKey: '0' });
  }

  /* ---------- Ordner ---------- */

  async folders(): Promise<EasFolder[]> {
    const rows = await this.db.easFolder.findMany({ where: { accountId: this.accountId } });
    return rows.map((r) => ({ serverId: r.serverId, parentId: r.parentId, name: r.name, type: r.type, syncKey: r.syncKey, complete: r.complete }));
  }

  async folder(serverId: string) {
    return (await this.folders()).find((f) => f.serverId === serverId);
  }

  async folderByType(type: number) {
    return (await this.folders()).find((f) => f.type === type);
  }

  async upsertFolder(f: Pick<EasFolder, 'serverId' | 'parentId' | 'name' | 'type'>) {
    const data = { parentId: f.parentId, name: f.name, type: f.type };
    await this.db.easFolder.upsert({
      where: this.key(f.serverId),
      create: { accountId: this.accountId, serverId: f.serverId, ...data },
      update: data,
    });
  }

  async deleteFolder(serverId: string) {
    await this.db.easItem.deleteMany({ where: { accountId: this.accountId, folderId: serverId } });
    await this.db.easFolder.deleteMany({ where: { accountId: this.accountId, serverId } });
  }

  async setFolderSync(serverId: string, syncKey: string, complete?: boolean) {
    await this.db.easFolder.updateMany({ where: { accountId: this.accountId, serverId }, data: { syncKey, complete } });
  }

  async resetFolder(serverId: string) {
    await this.db.easItem.deleteMany({ where: { accountId: this.accountId, folderId: serverId } });
    await this.setFolderSync(serverId, '0', false);
  }

  async counts() {
    const [total, unread] = await Promise.all([
      this.db.easItem.groupBy({ by: ['folderId'], where: { accountId: this.accountId }, _count: { _all: true } }),
      this.db.easItem.groupBy({ by: ['folderId'], where: { accountId: this.accountId, seen: false }, _count: { _all: true } }),
    ]);
    const unreadBy = new Map(unread.map((r) => [r.folderId, r._count._all]));
    return new Map(total.map((r) => [r.folderId, { total: r._count._all, unread: unreadBy.get(r.folderId) ?? 0 }]));
  }

  /* ---------- Nachrichten ---------- */

  private async draftFolder() {
    return (await this.folderByType(DRAFTS_TYPE))?.serverId ?? null;
  }

  async item(serverId: string) {
    const r = await this.db.easItem.findUnique({ where: this.key(serverId) });
    return r ? toItem(r, await this.draftFolder()) : undefined;
  }

  async upsertItem(i: EasItemInput) {
    const data = itemData(i);
    await this.db.easItem.upsert({
      where: this.key(i.serverId),
      create: { accountId: this.accountId, serverId: i.serverId, ...data },
      update: data,
    });
  }

  async updateFlags(serverId: string, f: EasFlags) {
    if (f.seen === undefined && f.flagged === undefined && f.answered === undefined && f.mdnSent === undefined) return;
    await this.db.easItem.updateMany({
      where: { accountId: this.accountId, serverId },
      data: { seen: f.seen, flagged: f.flagged, answered: f.answered, mdnSent: f.mdnSent },
    });
  }

  async deleteItem(serverId: string) {
    await this.db.easItem.deleteMany({ where: { accountId: this.accountId, serverId } });
  }

  async moveItem(serverId: string, folderId: string, newServerId: string) {
    const it = await this.item(serverId);
    await this.deleteItem(serverId);
    if (it) await this.upsertItem({ ...it, folderId, serverId: newServerId });
  }

  async itemsByDate(folderId: string, dates: string[]) {
    if (!dates.length) return [];
    const [rows, draft] = await Promise.all([
      this.db.easItem.findMany({ where: { accountId: this.accountId, folderId, date: { in: dates } } }),
      this.draftFolder(),
    ]);
    return rows.map((r) => toItem(r, draft));
  }

  async listItems(folderIds: string | string[], q: ItemQuery) {
    const search = q.search ? searchWhere(parseSearch(q.search)) : [];
    const where = {
      accountId: this.accountId,
      folderId: typeof folderIds === 'string' ? folderIds : { in: folderIds },
      ...(q.unreadOnly ? { seen: false } : {}),
      ...(q.flaggedOnly ? { flagged: true } : {}),
      ...(search.length ? (q.alsoIds?.length ? { OR: [{ AND: search }, { serverId: { in: q.alsoIds } }] } : { AND: search }) : {}),
    };
    const sort = q.sort ?? DEFAULT_MESSAGE_SORT;
    if (sort.field === 'from' || sort.field === 'subject') {
      // SQLite sortiert Text binär (Groß vor Klein, Umlaute hinten) – daher die Reihenfolge
      // aus den schlanken Spalten in JS bestimmen und nur die Seite vollständig laden
      const keys = await this.db.easItem.findMany({
        where,
        select: { serverId: true, subject: true, fromJson: true, date: true, size: true },
      });
      const ordered = keys
        .map((k) => ({ serverId: k.serverId, subject: k.subject, from: JSON.parse(k.fromJson) as AddressDTO[], date: k.date, size: k.size }))
        .sort((a, b) => compareSummaries(a, b, sort));
      const ids = ordered.slice(q.offset, q.offset + q.limit).map((k) => k.serverId);
      const [rows, draft] = await Promise.all([
        ids.length ? this.db.easItem.findMany({ where: { accountId: this.accountId, serverId: { in: ids } } }) : [],
        this.draftFolder(),
      ]);
      const pos = new Map(ids.map((id, i) => [id, i]));
      rows.sort((a, b) => pos.get(a.serverId)! - pos.get(b.serverId)!);
      return { items: rows.map((r) => toItem(r, draft)), total: keys.length };
    }
    const dir = sort.dir;
    const orderBy = sort.field === 'size' ? [{ size: dir }, { date: 'desc' as const }, { serverId: 'desc' as const }] : [{ date: dir }, { serverId: dir }];
    const [total, rows, draft] = await Promise.all([
      this.db.easItem.count({ where }),
      this.db.easItem.findMany({ where, orderBy, skip: q.offset, take: q.limit }),
      this.draftFolder(),
    ]);
    return { items: rows.map((r) => toItem(r, draft)), total };
  }
}

/* ------------------------------------------------------------------ */
/*            Flüchtig: Verbindungstest und Tests (nur im RAM)           */
/* ------------------------------------------------------------------ */

class MemoryEasStore implements EasStore {
  private st: EasState = { ...DEFAULT_STATE };
  private fld = new Map<string, EasFolder>();
  private items = new Map<string, EasItemInput>();

  constructor(readonly accountId: string) {}

  async state() {
    return { ...this.st };
  }
  async setState(patch: Partial<EasState>) {
    this.st = { ...this.st, ...patch };
  }
  async resetHierarchy() {
    this.items.clear();
    this.fld.clear();
    this.st.folderSyncKey = '0';
  }

  async folders() {
    return [...this.fld.values()].map((f) => ({ ...f }));
  }
  async folder(serverId: string) {
    const f = this.fld.get(serverId);
    return f && { ...f };
  }
  async folderByType(type: number) {
    return (await this.folders()).find((f) => f.type === type);
  }
  async upsertFolder(f: Pick<EasFolder, 'serverId' | 'parentId' | 'name' | 'type'>) {
    const cur = this.fld.get(f.serverId);
    this.fld.set(f.serverId, { syncKey: '0', complete: false, ...cur, ...f });
  }
  async deleteFolder(serverId: string) {
    for (const [k, i] of this.items) if (i.folderId === serverId) this.items.delete(k);
    this.fld.delete(serverId);
  }
  async setFolderSync(serverId: string, syncKey: string, complete?: boolean) {
    const f = this.fld.get(serverId);
    if (!f) return;
    f.syncKey = syncKey;
    if (complete !== undefined) f.complete = complete;
  }
  async resetFolder(serverId: string) {
    for (const [k, i] of this.items) if (i.folderId === serverId) this.items.delete(k);
    await this.setFolderSync(serverId, '0', false);
  }
  async counts() {
    const out = new Map<string, { total: number; unread: number }>();
    for (const i of this.items.values()) {
      const c = out.get(i.folderId) ?? { total: 0, unread: 0 };
      c.total++;
      if (!i.seen) c.unread++;
      out.set(i.folderId, c);
    }
    return out;
  }

  private draftFolder() {
    return [...this.fld.values()].find((f) => f.type === DRAFTS_TYPE)?.serverId ?? null;
  }
  private out(i: EasItemInput): EasItem {
    return { ...i, from: [...i.from], to: [...i.to], draft: i.folderId === this.draftFolder() };
  }

  async item(serverId: string) {
    const i = this.items.get(serverId);
    return i && this.out(i);
  }
  async upsertItem(i: EasItemInput) {
    const { draft: _ignored, ...rest } = i as EasItem;
    this.items.set(i.serverId, { mdnSent: this.items.get(i.serverId)?.mdnSent, ...rest });
  }
  async updateFlags(serverId: string, f: EasFlags) {
    const i = this.items.get(serverId);
    if (!i) return;
    for (const k of ['seen', 'flagged', 'answered', 'mdnSent'] as const) if (f[k] !== undefined) i[k] = f[k]!;
  }
  async deleteItem(serverId: string) {
    this.items.delete(serverId);
  }
  async moveItem(serverId: string, folderId: string, newServerId: string) {
    const i = this.items.get(serverId);
    this.items.delete(serverId);
    if (i) this.items.set(newServerId, { ...i, folderId, serverId: newServerId });
  }
  async itemsByDate(folderId: string, dates: string[]) {
    return [...this.items.values()].filter((i) => i.folderId === folderId && dates.includes(i.date)).map((i) => this.out(i));
  }
  async listItems(folderIds: string | string[], q: ItemQuery) {
    const folders = [folderIds].flat();
    const search = q.search ? parseSearch(q.search) : null;
    const hit = (i: EasItemInput) => !search || matchesSearch(i, search) || !!q.alsoIds?.includes(i.serverId);
    const all = [...this.items.values()]
      .filter((i) => folders.includes(i.folderId) && (!q.unreadOnly || !i.seen) && (!q.flaggedOnly || i.flagged) && hit(i))
      .sort((a, b) => {
        if (q.sort && (q.sort.field !== 'date' || q.sort.dir !== 'desc')) {
          const r = compareSummaries(a, b, q.sort);
          if (r) return r;
        }
        const [x, y] = a.date === b.date ? [a.serverId, b.serverId] : [a.date, b.date];
        return x < y ? 1 : x > y ? -1 : 0;
      });
    return { items: all.slice(q.offset, q.offset + q.limit).map((i) => this.out(i)), total: all.length };
  }
}

/** Flüchtiger Speicher (Verbindungstest, Tests) – nichts landet in der Postwerk-Datenbank */
export function memoryStore(accountId = 'ephemeral'): EasStore {
  return new MemoryEasStore(accountId);
}
