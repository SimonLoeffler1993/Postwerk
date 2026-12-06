import type { AccountDTO, AccountInput, IdentityDTO, ImapConfig, JmapConfig } from '@postwerk/shared';
import type { Db } from '../db/index.js';
import type { SecretBox } from '../lib/crypto.js';
import { newId } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import type { AccountRecord, AccountSecrets } from '../mail/provider.js';

interface AccountRow {
  id: string;
  user_id: string;
  name: string;
  email: string;
  protocol: 'imap' | 'jmap';
  config: string;
  secret: string;
  color: string;
  sort_order: number;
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
    config: JSON.parse(r.config) as ImapConfig | JmapConfig,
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

export class AccountService {
  constructor(
    private db: Db,
    private box: SecretBox,
  ) {}

  listRecords(userId: string): AccountRecord[] {
    return this.db
      .all<AccountRow>('SELECT * FROM accounts WHERE user_id = ? ORDER BY sort_order, created_at', userId)
      .map(toRecord);
  }

  allRecords(): AccountRecord[] {
    return this.db.all<AccountRow>('SELECT * FROM accounts').map(toRecord);
  }

  list(userId: string): AccountDTO[] {
    const accounts = this.listRecords(userId);
    const identities = this.db.all<IdentityRow>(
      `SELECT i.* FROM identities i JOIN accounts a ON a.id = i.account_id WHERE a.user_id = ? ORDER BY i.is_default DESC, i.name`,
      userId,
    );
    return accounts.map((a) => ({
      ...a,
      identities: identities.filter((i) => i.account_id === a.id).map(toIdentity),
    }));
  }

  getRecord(userId: string, accountId: string): AccountRecord {
    const row = this.db.get<AccountRow>('SELECT * FROM accounts WHERE id = ? AND user_id = ?', accountId, userId);
    if (!row) throw notFound('Postfach nicht gefunden');
    return toRecord(row);
  }

  getDTO(userId: string, accountId: string): AccountDTO {
    const dto = this.list(userId).find((a) => a.id === accountId);
    if (!dto) throw notFound('Postfach nicht gefunden');
    return dto;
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
    this.getRecord(userId, accountId);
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
    return this.getDTO(userId, accountId);
  }

  delete(userId: string, accountId: string) {
    const r = this.db.run('DELETE FROM accounts WHERE id = ? AND user_id = ?', accountId, userId);
    if (!r.changes) throw notFound('Postfach nicht gefunden');
  }

  reorder(userId: string, ids: string[]) {
    this.db.tx(() => {
      ids.forEach((id, i) => this.db.run('UPDATE accounts SET sort_order = ? WHERE id = ? AND user_id = ?', i, id, userId));
    });
  }

  /* ---------------------------- Identitäten ---------------------------- */

  getIdentity(userId: string, identityId: string): IdentityDTO {
    const row = this.db.get<IdentityRow>(
      'SELECT i.* FROM identities i JOIN accounts a ON a.id = i.account_id WHERE i.id = ? AND a.user_id = ?',
      identityId,
      userId,
    );
    if (!row) throw notFound('Identität nicht gefunden');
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
    this.getRecord(userId, accountId);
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
    this.getRecord(userId, accountId);
    const n = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM identities WHERE account_id = ?', accountId)!.n;
    if (n <= 1) throw badRequest('Die letzte Identität kann nicht gelöscht werden');
    this.db.run('DELETE FROM identities WHERE id = ? AND account_id = ?', identityId, accountId);
  }
}
