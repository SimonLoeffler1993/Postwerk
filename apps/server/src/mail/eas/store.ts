import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { AddressDTO } from '@postwerk/shared';

/** Minimale SQL-Schnittstelle (passt auf `Db` und auf eine reine In-Memory-DB) */
export interface SqlLike {
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined;
  all<T>(sql: string, ...params: SQLInputValue[]): T[];
  run(sql: string, ...params: SQLInputValue[]): unknown;
}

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
}

export interface ItemQuery {
  offset: number;
  limit: number;
  search?: string;
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
}

interface ItemRow {
  folder_id: string;
  server_id: string;
  date: string;
  subject: string;
  from_json: string;
  to_json: string;
  preview: string;
  seen: number;
  flagged: number;
  answered: number;
  has_attachments: number;
  size: number;
}

const toItem = (r: ItemRow, draftFolder: string | null): EasItem => ({
  folderId: r.folder_id,
  serverId: r.server_id,
  date: r.date,
  subject: r.subject,
  from: JSON.parse(r.from_json),
  to: JSON.parse(r.to_json),
  preview: r.preview,
  seen: !!r.seen,
  flagged: !!r.flagged,
  answered: !!r.answered,
  draft: r.folder_id === draftFolder,
  hasAttachments: !!r.has_attachments,
  size: r.size,
});

/** Synchronisationszustand und Nachrichten-Cache eines EAS-Postfachs */
export class EasStore {
  constructor(
    private db: SqlLike,
    readonly accountId: string,
  ) {}

  /* ---------- Zustand ---------- */

  state(): EasState {
    const r = this.db.get<{ policy_key: string | null; folder_sync_key: string; protocol_version: string | null }>(
      'SELECT policy_key, folder_sync_key, protocol_version FROM eas_state WHERE account_id = ?',
      this.accountId,
    );
    return { policyKey: r?.policy_key ?? null, folderSyncKey: r?.folder_sync_key ?? '0', protocolVersion: r?.protocol_version ?? null };
  }

  setState(patch: Partial<EasState>) {
    const s = { ...this.state(), ...patch };
    this.db.run(
      `INSERT INTO eas_state (account_id, policy_key, folder_sync_key, protocol_version) VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET policy_key = excluded.policy_key,
         folder_sync_key = excluded.folder_sync_key, protocol_version = excluded.protocol_version`,
      this.accountId,
      s.policyKey,
      s.folderSyncKey,
      s.protocolVersion,
    );
  }

  /** Ordnerhierarchie verwerfen (z.B. ungültiger FolderSync-SyncKey) */
  resetHierarchy() {
    this.db.run('DELETE FROM eas_items WHERE account_id = ?', this.accountId);
    this.db.run('DELETE FROM eas_folders WHERE account_id = ?', this.accountId);
    this.setState({ folderSyncKey: '0' });
  }

  /* ---------- Ordner ---------- */

  folders(): EasFolder[] {
    return this.db
      .all<{ server_id: string; parent_id: string | null; name: string; type: number; sync_key: string; complete: number }>(
        'SELECT server_id, parent_id, name, type, sync_key, complete FROM eas_folders WHERE account_id = ?',
        this.accountId,
      )
      .map((r) => ({ serverId: r.server_id, parentId: r.parent_id, name: r.name, type: r.type, syncKey: r.sync_key, complete: !!r.complete }));
  }

  folder(serverId: string): EasFolder | undefined {
    return this.folders().find((f) => f.serverId === serverId);
  }

  folderByType(type: number): EasFolder | undefined {
    return this.folders().find((f) => f.type === type);
  }

  upsertFolder(f: Pick<EasFolder, 'serverId' | 'parentId' | 'name' | 'type'>) {
    this.db.run(
      `INSERT INTO eas_folders (account_id, server_id, parent_id, name, type) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id, server_id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name, type = excluded.type`,
      this.accountId,
      f.serverId,
      f.parentId,
      f.name,
      f.type,
    );
  }

  deleteFolder(serverId: string) {
    this.db.run('DELETE FROM eas_items WHERE account_id = ? AND folder_id = ?', this.accountId, serverId);
    this.db.run('DELETE FROM eas_folders WHERE account_id = ? AND server_id = ?', this.accountId, serverId);
  }

  setFolderSync(serverId: string, syncKey: string, complete?: boolean) {
    if (complete === undefined) {
      this.db.run('UPDATE eas_folders SET sync_key = ? WHERE account_id = ? AND server_id = ?', syncKey, this.accountId, serverId);
    } else {
      this.db.run(
        'UPDATE eas_folders SET sync_key = ?, complete = ? WHERE account_id = ? AND server_id = ?',
        syncKey,
        complete ? 1 : 0,
        this.accountId,
        serverId,
      );
    }
  }

  /** Ordner-Cache leeren und neu synchronisieren lassen */
  resetFolder(serverId: string) {
    this.db.run('DELETE FROM eas_items WHERE account_id = ? AND folder_id = ?', this.accountId, serverId);
    this.setFolderSync(serverId, '0', false);
  }

  counts(): Map<string, { total: number; unread: number }> {
    const rows = this.db.all<{ folder_id: string; total: number; unread: number }>(
      `SELECT folder_id, COUNT(*) AS total, SUM(CASE WHEN seen = 0 THEN 1 ELSE 0 END) AS unread
       FROM eas_items WHERE account_id = ? GROUP BY folder_id`,
      this.accountId,
    );
    return new Map(rows.map((r) => [r.folder_id, { total: r.total, unread: r.unread ?? 0 }]));
  }

  /* ---------- Nachrichten ---------- */

  private draftFolder() {
    return this.folderByType(3)?.serverId ?? null;
  }

  item(serverId: string): EasItem | undefined {
    const r = this.db.get<ItemRow>('SELECT * FROM eas_items WHERE account_id = ? AND server_id = ?', this.accountId, serverId);
    return r ? toItem(r, this.draftFolder()) : undefined;
  }

  upsertItem(i: Omit<EasItem, 'draft'>) {
    this.db.run(
      `INSERT INTO eas_items (account_id, folder_id, server_id, date, subject, from_json, to_json, preview, seen, flagged, answered, has_attachments, size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, server_id) DO UPDATE SET folder_id = excluded.folder_id, date = excluded.date,
         subject = excluded.subject, from_json = excluded.from_json, to_json = excluded.to_json, preview = excluded.preview,
         seen = excluded.seen, flagged = excluded.flagged, answered = excluded.answered,
         has_attachments = excluded.has_attachments, size = excluded.size`,
      this.accountId,
      i.folderId,
      i.serverId,
      i.date,
      i.subject,
      JSON.stringify(i.from),
      JSON.stringify(i.to),
      i.preview,
      i.seen ? 1 : 0,
      i.flagged ? 1 : 0,
      i.answered ? 1 : 0,
      i.hasAttachments ? 1 : 0,
      i.size,
    );
  }

  updateFlags(serverId: string, f: { seen?: boolean; flagged?: boolean; answered?: boolean }) {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    for (const k of ['seen', 'flagged', 'answered'] as const) {
      if (f[k] === undefined) continue;
      sets.push(`${k} = ?`);
      params.push(f[k] ? 1 : 0);
    }
    if (!sets.length) return;
    this.db.run(`UPDATE eas_items SET ${sets.join(', ')} WHERE account_id = ? AND server_id = ?`, ...params, this.accountId, serverId);
  }

  deleteItem(serverId: string) {
    this.db.run('DELETE FROM eas_items WHERE account_id = ? AND server_id = ?', this.accountId, serverId);
  }

  /** Nachricht nach dem Verschieben unter neuer ID im Zielordner ablegen */
  moveItem(serverId: string, folderId: string, newServerId: string) {
    const it = this.item(serverId);
    this.deleteItem(serverId);
    if (it) this.upsertItem({ ...it, folderId, serverId: newServerId });
  }

  listItems(folderId: string, q: ItemQuery): { items: EasItem[]; total: number } {
    const where = ['account_id = ?', 'folder_id = ?'];
    const params: SQLInputValue[] = [this.accountId, folderId];
    if (q.unreadOnly) where.push('seen = 0');
    if (q.flaggedOnly) where.push('flagged = 1');
    if (q.search?.trim()) {
      const like = `%${q.search.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(`(subject LIKE ? ESCAPE '\\' OR from_json LIKE ? ESCAPE '\\' OR to_json LIKE ? ESCAPE '\\' OR preview LIKE ? ESCAPE '\\')`);
      params.push(like, like, like, like);
    }
    const w = where.join(' AND ');
    const total = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM eas_items WHERE ${w}`, ...params)?.n ?? 0;
    const draft = this.draftFolder();
    const items = this.db
      .all<ItemRow>(`SELECT * FROM eas_items WHERE ${w} ORDER BY date DESC, server_id DESC LIMIT ? OFFSET ?`, ...params, q.limit, q.offset)
      .map((r) => toItem(r, draft));
    return { items, total };
  }
}

const SCHEMA = `
  CREATE TABLE eas_state (account_id TEXT PRIMARY KEY, policy_key TEXT, folder_sync_key TEXT NOT NULL DEFAULT '0', protocol_version TEXT);
  CREATE TABLE eas_folders (account_id TEXT NOT NULL, server_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL, type INTEGER NOT NULL,
    sync_key TEXT NOT NULL DEFAULT '0', complete INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, server_id));
  CREATE TABLE eas_items (account_id TEXT NOT NULL, folder_id TEXT NOT NULL, server_id TEXT NOT NULL, date TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '', from_json TEXT NOT NULL DEFAULT '[]', to_json TEXT NOT NULL DEFAULT '[]', preview TEXT NOT NULL DEFAULT '',
    seen INTEGER NOT NULL DEFAULT 0, flagged INTEGER NOT NULL DEFAULT 0, answered INTEGER NOT NULL DEFAULT 0,
    has_attachments INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, server_id));
`;

/** Flüchtiger Speicher (Verbindungstest, Tests) – nichts landet in der Postwerk-Datenbank */
export function memoryStore(accountId = 'ephemeral'): EasStore {
  const raw = new DatabaseSync(':memory:');
  raw.exec(SCHEMA);
  const db: SqlLike = {
    get: (sql, ...p) => raw.prepare(sql).get(...p) as never,
    all: (sql, ...p) => raw.prepare(sql).all(...p) as never,
    run: (sql, ...p) => raw.prepare(sql).run(...p),
  };
  return new EasStore(db, accountId);
}
