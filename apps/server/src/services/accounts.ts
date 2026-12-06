import type {
  AccountAccess,
  AccountCapabilities,
  AccountDTO,
  AccountInput,
  AccountShareDTO,
  EasConfig,
  IdentityDTO,
  ImapConfig,
  JmapConfig,
  Protocol,
  SharePermission,
} from '@postwerk/shared';
import type { Db } from '../db/index.js';
import type { SecretBox } from '../lib/crypto.js';
import { newId } from '../lib/crypto.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import type { AccountRecord, AccountSecrets } from '../mail/provider.js';

interface AccountRow {
  id: string;
  user_id: string;
  name: string;
  email: string;
  protocol: Protocol;
  config: string;
  secret: string;
  color: string;
  sort_order: number;
}

/** Konto + Zugriffsrecht des abfragenden Benutzers */
interface AccessRow extends AccountRow {
  access: AccountAccess;
  owner_name: string | null;
}

interface IdentityRow {
  id: string;
  account_id: string;
  name: string;
  email: string;
  signature_html: string;
  is_default: number;
}

function toRecord(r: AccountRow): AccountRecord {
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    email: r.email,
    protocol: r.protocol,
    config: JSON.parse(r.config) as ImapConfig | JmapConfig | EasConfig,
    color: r.color,
    sortOrder: r.sort_order,
  };
}

function toIdentity(r: IdentityRow): IdentityDTO {
  return {
    id: r.id,
    accountId: r.account_id,
    name: r.name,
    email: r.email,
    signatureHtml: r.signature_html,
    isDefault: !!r.is_default,
  };
}

export const ACCOUNT_COLORS = ['#0F6E78', '#6D4AFF', '#C2410C', '#2F7D32', '#9F1D35', '#1D4ED8', '#A16207', '#475569'];

const RANK: Record<AccountAccess, number> = { read: 1, full: 2, owner: 3 };

/** Erfüllt `have` das benötigte Recht `need`? */
export function hasAccess(have: AccountAccess, need: AccountAccess): boolean {
  return RANK[have] >= RANK[need];
}

/**
 * Alle Konten, auf die ein Benutzer zugreifen darf, mit dem jeweils besten Recht:
 * eigene (owner) sowie per Gruppe freigegebene (full/read).
 */
const ACCESS_SQL = `
  SELECT a.*, x.access, u.display_name AS owner_name FROM (
    SELECT id AS account_id, 'owner' AS access, 3 AS rank FROM accounts WHERE user_id = :uid
    UNION ALL
    SELECT s.account_id, s.permission, CASE s.permission WHEN 'full' THEN 2 ELSE 1 END
      FROM account_shares s JOIN group_members m ON m.group_id = s.group_id
      WHERE m.user_id = :uid
  ) x
  JOIN accounts a ON a.id = x.account_id
  JOIN users u ON u.id = a.user_id
  GROUP BY a.id
  HAVING x.rank = MAX(x.rank)
`;

export class AccountService {
  constructor(
    readonly db: Db,
    private box: SecretBox,
  ) {}

  private accessRows(userId: string): AccessRow[] {
    return this.db.all<AccessRow>(
      `${ACCESS_SQL} ORDER BY (x.access = 'owner') DESC, CASE WHEN x.access = 'owner' THEN a.sort_order END, a.name COLLATE NOCASE, a.created_at`.replace(
        /:uid/g,
        '?',
      ),
      userId,
      userId,
    );
  }

  private accessRow(userId: string, accountId: string): AccessRow | undefined {
    return this.db.get<AccessRow>(`SELECT * FROM (${ACCESS_SQL}) WHERE id = ?`.replace(/:uid/g, '?'), userId, userId, accountId);
  }

  /** Alle Konten, auf die der Benutzer zugreifen darf (eigene + freigegebene) */
  listRecords(userId: string): AccountRecord[] {
    return this.accessRows(userId).map(toRecord);
  }

  allRecords(): AccountRecord[] {
    return this.db.all<AccountRow>('SELECT * FROM accounts').map(toRecord);
  }

  list(userId: string): AccountDTO[] {
    const rows = this.accessRows(userId);
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const ph = ids.map(() => '?').join(',');
    const identities = this.db.all<IdentityRow>(
      `SELECT * FROM identities WHERE account_id IN (${ph}) ORDER BY is_default DESC, name`,
      ...ids,
    );
    const owned = rows.filter((r) => r.access === 'owner').map((r) => r.id);
    const shares = owned.length ? this.sharesFor(owned) : new Map<string, AccountShareDTO[]>();
    const easVersions = this.easVersions(rows.filter((r) => r.protocol === 'eas').map((r) => r.id));
    return rows.map((r) => ({
      ...toRecord(r),
      identities: identities.filter((i) => i.account_id === r.id).map(toIdentity),
      access: r.access,
      owner: r.access === 'owner' ? null : { id: r.user_id, displayName: r.owner_name ?? '' },
      shares: r.access === 'owner' ? (shares.get(r.id) ?? []) : undefined,
      capabilities: this.capabilities(r.protocol, easVersions.get(r.id)),
    }));
  }

  /** Was das Protokoll kann – ActiveSync speichert Entwürfe erst ab Version 16 */
  capabilities(protocol: Protocol, easVersion?: string | null): AccountCapabilities {
    if (protocol === 'eas') return { drafts: !!easVersion && parseFloat(easVersion) >= 16, folders: true };
    return { drafts: true, folders: true };
  }

  private easVersions(ids: string[]): Map<string, string | null> {
    const out = new Map<string, string | null>();
    if (!ids.length) return out;
    const rows = this.db.all<{ account_id: string; protocol_version: string | null }>(
      `SELECT account_id, protocol_version FROM eas_state WHERE account_id IN (${ids.map(() => '?').join(',')})`,
      ...ids,
    );
    for (const r of rows) out.set(r.account_id, r.protocol_version);
    return out;
  }

  /** Recht des Benutzers auf ein Konto oder null (kein Zugriff) */
  access(userId: string, accountId: string): AccountAccess | null {
    return this.accessRow(userId, accountId)?.access ?? null;
  }

  /**
   * Konto laden und Recht prüfen. Ohne jeden Zugriff → 404 (Existenz nicht verraten),
   * mit zu geringem Recht → 403.
   */
  getRecord(userId: string, accountId: string, need: AccountAccess = 'read'): AccountRecord {
    const row = this.accessRow(userId, accountId);
    if (!row) throw notFound('Postfach nicht gefunden');
    if (!hasAccess(row.access, need)) {
      throw forbidden(
        need === 'owner'
          ? 'Nur der Besitzer kann dieses Postfach verwalten.'
          : 'Für dieses Team-Postfach hast du nur Lesezugriff.',
      );
    }
    return toRecord(row);
  }

  getDTO(userId: string, accountId: string): AccountDTO {
    const dto = this.list(userId).find((a) => a.id === accountId);
    if (!dto) throw notFound('Postfach nicht gefunden');
    return dto;
  }

  /** Alle Benutzer mit Zugriff auf ein Konto (Besitzer + Gruppenmitglieder) */
  usersWithAccess(accountId: string): string[] {
    return this.db
      .all<{ user_id: string }>(
        `SELECT user_id FROM accounts WHERE id = ?
         UNION
         SELECT m.user_id FROM account_shares s JOIN group_members m ON m.group_id = s.group_id WHERE s.account_id = ?`,
        accountId,
        accountId,
      )
      .map((r) => r.user_id);
  }

  getSecrets(accountId: string): AccountSecrets {
    const row = this.db.get<{ secret: string }>('SELECT secret FROM accounts WHERE id = ?', accountId);
    if (!row) throw notFound('Postfach nicht gefunden');
    return this.box.decryptJson<AccountSecrets>(row.secret);
  }

  /** Neue Zugangsdaten mit bestehenden zusammenführen (leere Felder = unverändert) */
  mergeSecrets(accountId: string | null, input: AccountInput): AccountSecrets {
    const existing = accountId ? this.getSecrets(accountId) : { password: '' };
    return {
      password: input.password ? input.password : existing.password,
      smtpPassword:
        input.protocol === 'imap' && input.smtpPassword !== undefined
          ? input.smtpPassword || undefined
          : existing.smtpPassword,
    };
  }

  create(userId: string, input: AccountInput, secrets: AccountSecrets): AccountDTO {
    const id = newId();
    const count = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM accounts WHERE user_id = ?', userId)!.n;
    const color = input.color || ACCOUNT_COLORS[count % ACCOUNT_COLORS.length];
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO accounts (id, user_id, name, email, protocol, config, secret, color, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        userId,
        input.name,
        input.email,
        input.protocol,
        JSON.stringify(input.config),
        this.box.encryptJson(secrets),
        color,
        count,
      );
      this.db.run(
        'INSERT INTO identities (id, account_id, name, email, signature_html, is_default) VALUES (?, ?, ?, ?, ?, 1)',
        newId(),
        id,
        input.name,
        input.email,
        '',
      );
    });
    return this.getDTO(userId, id);
  }

  update(userId: string, accountId: string, input: AccountInput, secrets: AccountSecrets): AccountDTO {
    const before = this.getRecord(userId, accountId, 'owner');
    this.db.tx(() => {
      this.db.run(
        `UPDATE accounts SET name = ?, email = ?, protocol = ?, config = ?, secret = ?, color = COALESCE(?, color)
         WHERE id = ? AND user_id = ?`,
        input.name,
        input.email,
        input.protocol,
        JSON.stringify(input.config),
        this.box.encryptJson(secrets),
        input.color ?? null,
        accountId,
        userId,
      );
      // ActiveSync-Zustand verwerfen, wenn sich Server oder Benutzer geändert haben
      if (before.protocol === 'eas' || input.protocol === 'eas') {
        const a = before.config as EasConfig;
        const b = input.config as EasConfig;
        if (before.protocol !== input.protocol || a.serverUrl !== b.serverUrl || a.username !== b.username) {
          this.resetEasState(accountId);
        }
      }
    });
    return this.getDTO(userId, accountId);
  }

  resetEasState(accountId: string) {
    this.db.run('DELETE FROM eas_items WHERE account_id = ?', accountId);
    this.db.run('DELETE FROM eas_folders WHERE account_id = ?', accountId);
    this.db.run('DELETE FROM eas_state WHERE account_id = ?', accountId);
  }

  delete(userId: string, accountId: string) {
    this.getRecord(userId, accountId, 'owner');
    this.db.run('DELETE FROM accounts WHERE id = ? AND user_id = ?', accountId, userId);
  }

  /** Reihenfolge der eigenen Postfächer (freigegebene werden nach Name sortiert) */
  reorder(userId: string, ids: string[]) {
    this.db.tx(() => {
      ids.forEach((id, i) => this.db.run('UPDATE accounts SET sort_order = ? WHERE id = ? AND user_id = ?', i, id, userId));
    });
  }

  /* ----------------------------- Freigaben ----------------------------- */

  private sharesFor(accountIds: string[]): Map<string, AccountShareDTO[]> {
    const rows = this.db.all<{ account_id: string; group_id: string; name: string; permission: SharePermission }>(
      `SELECT s.account_id, s.group_id, g.name, s.permission FROM account_shares s JOIN groups g ON g.id = s.group_id
       WHERE s.account_id IN (${accountIds.map(() => '?').join(',')}) ORDER BY g.name COLLATE NOCASE`,
      ...accountIds,
    );
    const out = new Map<string, AccountShareDTO[]>();
    for (const r of rows) {
      if (!out.has(r.account_id)) out.set(r.account_id, []);
      out.get(r.account_id)!.push({ groupId: r.group_id, groupName: r.name, permission: r.permission });
    }
    return out;
  }

  getShares(userId: string, accountId: string): AccountShareDTO[] {
    this.getRecord(userId, accountId, 'owner');
    return this.sharesFor([accountId]).get(accountId) ?? [];
  }

  /**
   * Freigaben eines Kontos ersetzen. Gibt alle Benutzer zurück, deren Zugriff sich
   * dadurch geändert haben könnte (vorher ∪ nachher) – für Echtzeit-Benachrichtigung.
   */
  setShares(userId: string, accountId: string, shares: { groupId: string; permission: SharePermission }[]): string[] {
    this.getRecord(userId, accountId, 'owner');
    const before = this.usersWithAccess(accountId);
    this.db.tx(() => {
      this.db.run('DELETE FROM account_shares WHERE account_id = ?', accountId);
      const seen = new Set<string>();
      for (const s of shares) {
        if (seen.has(s.groupId)) continue;
        seen.add(s.groupId);
        if (!this.db.get('SELECT 1 FROM groups WHERE id = ?', s.groupId)) throw badRequest('Unbekannte Gruppe');
        this.db.run('INSERT INTO account_shares (account_id, group_id, permission) VALUES (?, ?, ?)', accountId, s.groupId, s.permission);
      }
    });
    return [...new Set([...before, ...this.usersWithAccess(accountId)])];
  }

  /* ---------------------------- Identitäten ---------------------------- */

  /** Identität laden – Absenden setzt mindestens Vollzugriff auf das Konto voraus */
  getIdentity(userId: string, identityId: string, need: AccountAccess = 'read'): IdentityDTO {
    const row = this.db.get<IdentityRow>('SELECT * FROM identities WHERE id = ?', identityId);
    if (!row) throw notFound('Identität nicht gefunden');
    this.getRecord(userId, row.account_id, need);
    return toIdentity(row);
  }

  defaultIdentity(accountId: string): IdentityDTO | null {
    const row = this.db.get<IdentityRow>(
      'SELECT * FROM identities WHERE account_id = ? ORDER BY is_default DESC LIMIT 1',
      accountId,
    );
    return row ? toIdentity(row) : null;
  }

  saveIdentity(
    userId: string,
    accountId: string,
    identityId: string | null,
    data: { name: string; email: string; signatureHtml: string; isDefault?: boolean },
  ): IdentityDTO {
    this.getRecord(userId, accountId, 'owner');
    const id = identityId ?? newId();
    this.db.tx(() => {
      if (data.isDefault) this.db.run('UPDATE identities SET is_default = 0 WHERE account_id = ?', accountId);
      if (identityId) {
        const r = this.db.run(
          `UPDATE identities SET name = ?, email = ?, signature_html = ?, is_default = COALESCE(?, is_default)
           WHERE id = ? AND account_id = ?`,
          data.name,
          data.email,
          data.signatureHtml,
          data.isDefault === undefined ? null : data.isDefault ? 1 : 0,
          id,
          accountId,
        );
        if (!r.changes) throw notFound('Identität nicht gefunden');
      } else {
        this.db.run(
          'INSERT INTO identities (id, account_id, name, email, signature_html, is_default) VALUES (?, ?, ?, ?, ?, ?)',
          id,
          accountId,
          data.name,
          data.email,
          data.signatureHtml,
          data.isDefault ? 1 : 0,
        );
      }
    });
    return this.getIdentity(userId, id);
  }

  deleteIdentity(userId: string, accountId: string, identityId: string) {
    this.getRecord(userId, accountId, 'owner');
    const n = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM identities WHERE account_id = ?', accountId)!.n;
    if (n <= 1) throw badRequest('Die letzte Identität kann nicht gelöscht werden');
    this.db.run('DELETE FROM identities WHERE id = ? AND account_id = ?', identityId, accountId);
  }
}
