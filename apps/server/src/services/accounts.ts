import type {
  AccountAccess,
  AddressDTO,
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
  SignatureDTO,
} from '@postwerk/shared';
import { ACCOUNT_COLORS } from '@postwerk/shared';
import type { Db, Tx } from '../db/index.js';
import type { Account, Identity, Signature } from '../generated/prisma/client';
import type { SecretBox } from '../lib/crypto.js';
import { newId } from '../lib/crypto.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import type { AccountRecord, AccountSecrets } from '../mail/provider.js';
import { isAutoReplyActive } from './auto-reply.js';

/** Konto + Zugriffsrecht des abfragenden Benutzers */
interface AccessRow {
  account: Account;
  access: AccountAccess;
  ownerName: string;
}

function toRecord(r: Account): AccountRecord {
  return {
    id: r.id,
    userId: r.userId,
    name: r.name,
    email: r.email,
    protocol: r.protocol as Protocol,
    config: JSON.parse(r.config) as ImapConfig | JmapConfig | EasConfig,
    color: r.color,
    sortOrder: r.sortOrder,
  };
}

function toIdentity(r: Identity): IdentityDTO {
  return {
    id: r.id,
    accountId: r.accountId,
    name: r.name,
    email: r.email,
    signatureId: r.signatureId,
    isDefault: r.isDefault,
    replyTo: parseReplyTo(r.replyTo),
  };
}

function toSignature(r: Signature): SignatureDTO {
  return { id: r.id, accountId: r.accountId, name: r.name, html: r.html, isDefault: r.isDefault };
}

function parseReplyTo(json: string): AddressDTO[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? (v as AddressDTO[]).filter((a) => typeof a?.address === 'string') : [];
  } catch {
    return [];
  }
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });


const RANK: Record<AccountAccess, number> = { read: 1, full: 2, owner: 3 };

/** Erfüllt `have` das benötigte Recht `need`? */
export function hasAccess(have: AccountAccess, need: AccountAccess): boolean {
  return RANK[have] >= RANK[need];
}

export class AccountService {
  constructor(
    readonly db: Db,
    private box: SecretBox,
  ) {}

  /**
   * Alle Konten, auf die ein Benutzer zugreifen darf, mit dem jeweils besten Recht:
   * eigene (owner) sowie per Gruppe freigegebene (full/read).
   * Sortierung: zuerst nach der Reihenfolge aus den Benutzer-Einstellungen (accountOrder),
   * übrige danach: eigene nach sort_order, dann freigegebene nach Name.
   */
  private async accessRows(userId: string, accountId?: string): Promise<AccessRow[]> {
    const withOwner = { user: { select: { displayName: true } } } as const;
    const [owned, shared] = await Promise.all([
      this.db.account.findMany({ where: { userId, id: accountId }, include: withOwner }),
      this.db.accountShare.findMany({
        where: { accountId, group: { members: { some: { userId } } } },
        include: { account: { include: withOwner } },
      }),
    ]);
    const best = new Map<string, AccessRow>();
    const offer = (account: Account & { user: { displayName: string } }, access: AccountAccess) => {
      const cur = best.get(account.id);
      if (!cur || RANK[access] > RANK[cur.access]) best.set(account.id, { account, access, ownerName: account.user.displayName });
    };
    for (const a of owned) offer(a, 'owner');
    for (const s of shared) offer(s.account, s.permission as SharePermission);

    const order = accountId ? [] : await this.accountOrder(userId);
    const pos = (id: string) => {
      const i = order.indexOf(id);
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    return [...best.values()].sort((x, y) => {
      const px = pos(x.account.id);
      const py = pos(y.account.id);
      if (px !== py) return px - py;
      const xo = x.access === 'owner';
      const yo = y.access === 'owner';
      if (xo !== yo) return xo ? -1 : 1;
      if (xo && x.account.sortOrder !== y.account.sortOrder) return x.account.sortOrder - y.account.sortOrder;
      return byName(x.account.name, y.account.name) || x.account.createdAt.getTime() - y.account.createdAt.getTime();
    });
  }

  /** vom Benutzer festgelegte Reihenfolge der Postfächer */
  private async accountOrder(userId: string): Promise<string[]> {
    const row = await this.db.user.findUnique({ where: { id: userId }, select: { prefs: true } });
    try {
      const order = (JSON.parse(row?.prefs ?? '{}') as { accountOrder?: unknown }).accountOrder;
      return Array.isArray(order) ? order.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private async accessRow(userId: string, accountId: string): Promise<AccessRow | undefined> {
    return (await this.accessRows(userId, accountId))[0];
  }

  /** Alle Konten, auf die der Benutzer zugreifen darf (eigene + freigegebene) */
  async listRecords(userId: string): Promise<AccountRecord[]> {
    return (await this.accessRows(userId)).map((r) => toRecord(r.account));
  }

  /** Konten ohne Rechteprüfung laden (nur für Hintergrunddienste) */
  async records(ids: string[]): Promise<AccountRecord[]> {
    return (await this.db.account.findMany({ where: { id: { in: ids } } })).map(toRecord);
  }

  async allRecords(): Promise<AccountRecord[]> {
    return (await this.db.account.findMany()).map(toRecord);
  }

  async list(userId: string): Promise<AccountDTO[]> {
    const rows = await this.accessRows(userId);
    if (!rows.length) return [];
    const accountId = { in: rows.map((r) => r.account.id) };
    const [identities, signatures, autoReplies] = await Promise.all([
      this.db.identity.findMany({ where: { accountId }, orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] }),
      this.db.signature.findMany({ where: { accountId } }),
      this.db.autoReply.findMany({ where: { accountId, enabled: true }, select: { accountId: true, enabled: true, startsAt: true, endsAt: true } }),
    ]);
    signatures.sort((a, b) => byName(a.name, b.name));
    const owned = rows.filter((r) => r.access === 'owner').map((r) => r.account.id);
    const shares = owned.length ? await this.sharesFor(owned) : new Map<string, AccountShareDTO[]>();
    const easVersions = await this.easVersions(rows.filter((r) => r.account.protocol === 'eas').map((r) => r.account.id));
    return rows.map(({ account: a, access, ownerName }) => ({
      ...toRecord(a),
      identities: identities.filter((i) => i.accountId === a.id).map(toIdentity),
      signatures: signatures.filter((s) => s.accountId === a.id).map(toSignature),
      access,
      owner: access === 'owner' ? null : { id: a.userId, displayName: ownerName },
      shares: access === 'owner' ? (shares.get(a.id) ?? []) : undefined,
      capabilities: this.capabilities(a.protocol as Protocol, easVersions.get(a.id)),
      autoReplyActive: autoReplies.some((r) => r.accountId === a.id && isAutoReplyActive(r)),
    }));
  }

  /** Was das Protokoll kann – ActiveSync speichert Entwürfe erst ab Version 16 */
  capabilities(protocol: Protocol, easVersion?: string | null): AccountCapabilities {
    if (protocol === 'eas') return { drafts: !!easVersion && parseFloat(easVersion) >= 16, folders: true, dsn: false };
    return { drafts: true, folders: true, dsn: true };
  }

  private async easVersions(ids: string[]): Promise<Map<string, string | null>> {
    if (!ids.length) return new Map();
    const rows = await this.db.easState.findMany({ where: { accountId: { in: ids } } });
    return new Map(rows.map((r) => [r.accountId, r.protocolVersion]));
  }

  /** Recht des Benutzers auf ein Konto oder null (kein Zugriff) */
  async access(userId: string, accountId: string): Promise<AccountAccess | null> {
    return (await this.accessRow(userId, accountId))?.access ?? null;
  }

  /**
   * Konto laden und Recht prüfen. Ohne jeden Zugriff → 404 (Existenz nicht verraten),
   * mit zu geringem Recht → 403.
   */
  async getRecord(userId: string, accountId: string, need: AccountAccess = 'read'): Promise<AccountRecord> {
    const row = await this.accessRow(userId, accountId);
    if (!row) throw notFound('Postfach nicht gefunden');
    if (!hasAccess(row.access, need)) {
      throw forbidden(
        need === 'owner'
          ? 'Nur der Besitzer kann dieses Postfach verwalten.'
          : 'Für dieses Team-Postfach hast du nur Lesezugriff.',
      );
    }
    return toRecord(row.account);
  }

  async getDTO(userId: string, accountId: string): Promise<AccountDTO> {
    const dto = (await this.list(userId)).find((a) => a.id === accountId);
    if (!dto) throw notFound('Postfach nicht gefunden');
    return dto;
  }

  /** Alle Benutzer mit Zugriff auf ein Konto (Besitzer + Gruppenmitglieder) */
  async usersWithAccess(accountId: string): Promise<string[]> {
    const [account, members] = await Promise.all([
      this.db.account.findUnique({ where: { id: accountId }, select: { userId: true } }),
      this.db.groupMember.findMany({ where: { group: { shares: { some: { accountId } } } }, select: { userId: true } }),
    ]);
    return [...new Set([...(account ? [account.userId] : []), ...members.map((m) => m.userId)])];
  }

  async getSecrets(accountId: string): Promise<AccountSecrets> {
    const row = await this.db.account.findUnique({ where: { id: accountId }, select: { secret: true } });
    if (!row) throw notFound('Postfach nicht gefunden');
    return this.box.decryptJson<AccountSecrets>(row.secret);
  }

  /** Neue Zugangsdaten mit bestehenden zusammenführen (leere Felder = unverändert) */
  async mergeSecrets(accountId: string | null, input: AccountInput): Promise<AccountSecrets> {
    const existing = accountId ? await this.getSecrets(accountId) : { password: '' };
    return {
      password: input.password ? input.password : existing.password,
      smtpPassword:
        input.protocol === 'imap' && input.smtpPassword !== undefined
          ? input.smtpPassword || undefined
          : existing.smtpPassword,
    };
  }

  async create(userId: string, input: AccountInput, secrets: AccountSecrets): Promise<AccountDTO> {
    const id = newId();
    const count = await this.db.account.count({ where: { userId } });
    await this.db.account.create({
      data: {
        id,
        userId,
        name: input.name,
        email: input.email,
        protocol: input.protocol,
        config: JSON.stringify(input.config),
        secret: this.box.encryptJson(secrets),
        color: input.color || ACCOUNT_COLORS[count % ACCOUNT_COLORS.length],
        sortOrder: count,
        identities: { create: { id: newId(), name: input.name, email: input.email, isDefault: true } },
      },
    });
    return this.getDTO(userId, id);
  }

  async update(userId: string, accountId: string, input: AccountInput, secrets: AccountSecrets): Promise<AccountDTO> {
    const before = await this.getRecord(userId, accountId, 'owner');
    await this.db.$transaction(async (tx) => {
      await tx.account.updateMany({
        where: { id: accountId, userId },
        data: {
          name: input.name,
          email: input.email,
          protocol: input.protocol,
          config: JSON.stringify(input.config),
          secret: this.box.encryptJson(secrets),
          color: input.color ?? undefined,
        },
      });
      // ActiveSync-Zustand verwerfen, wenn sich Server oder Benutzer geändert haben
      if (before.protocol === 'eas' || input.protocol === 'eas') {
        const a = before.config as EasConfig;
        const b = input.config as EasConfig;
        if (before.protocol !== input.protocol || a.serverUrl !== b.serverUrl || a.username !== b.username) {
          await this.resetEasState(accountId, tx);
        }
      }
    });
    return this.getDTO(userId, accountId);
  }

  async resetEasState(accountId: string, tx: Tx = this.db) {
    await tx.easItem.deleteMany({ where: { accountId } });
    await tx.easFolder.deleteMany({ where: { accountId } });
    await tx.easState.deleteMany({ where: { accountId } });
  }

  async delete(userId: string, accountId: string) {
    await this.getRecord(userId, accountId, 'owner');
    await this.db.account.deleteMany({ where: { id: accountId, userId } });
  }

  /** sort_order der eigenen Postfächer (Vorgabe; die Reihenfolge pro Benutzer steht in prefs.accountOrder) */
  async reorder(userId: string, ids: string[]) {
    await this.db.$transaction(
      ids.map((id, i) => this.db.account.updateMany({ where: { id, userId }, data: { sortOrder: i } })),
    );
  }

  /* ----------------------------- Freigaben ----------------------------- */

  private async sharesFor(accountIds: string[]): Promise<Map<string, AccountShareDTO[]>> {
    const rows = await this.db.accountShare.findMany({
      where: { accountId: { in: accountIds } },
      include: { group: { select: { name: true } } },
    });
    rows.sort((a, b) => byName(a.group.name, b.group.name));
    const out = new Map<string, AccountShareDTO[]>();
    for (const r of rows) {
      if (!out.has(r.accountId)) out.set(r.accountId, []);
      out.get(r.accountId)!.push({ groupId: r.groupId, groupName: r.group.name, permission: r.permission as SharePermission });
    }
    return out;
  }

  async getShares(userId: string, accountId: string): Promise<AccountShareDTO[]> {
    await this.getRecord(userId, accountId, 'owner');
    return (await this.sharesFor([accountId])).get(accountId) ?? [];
  }

  /**
   * Freigaben eines Kontos ersetzen. Gibt alle Benutzer zurück, deren Zugriff sich
   * dadurch geändert haben könnte (vorher ∪ nachher) – für Echtzeit-Benachrichtigung.
   */
  async setShares(
    userId: string,
    accountId: string,
    shares: { groupId: string; permission: SharePermission }[],
  ): Promise<string[]> {
    await this.getRecord(userId, accountId, 'owner');
    const before = await this.usersWithAccess(accountId);
    // bei doppelten Gruppen gilt der erste Eintrag
    const first = shares.filter((s, i) => shares.findIndex((x) => x.groupId === s.groupId) === i);
    await this.db.$transaction(async (tx) => {
      const known = await tx.group.count({ where: { id: { in: first.map((s) => s.groupId) } } });
      if (known !== first.length) throw badRequest('Unbekannte Gruppe');
      await tx.accountShare.deleteMany({ where: { accountId } });
      if (first.length) {
        await tx.accountShare.createMany({
          data: first.map((s) => ({ accountId, groupId: s.groupId, permission: s.permission })),
        });
      }
    });
    return [...new Set([...before, ...(await this.usersWithAccess(accountId))])];
  }

  /* ---------------------------- Identitäten ---------------------------- */

  /** Identität laden – Absenden setzt mindestens Vollzugriff auf das Konto voraus */
  async getIdentity(userId: string, identityId: string, need: AccountAccess = 'read'): Promise<IdentityDTO> {
    const row = await this.db.identity.findUnique({ where: { id: identityId } });
    if (!row) throw notFound('Identität nicht gefunden');
    await this.getRecord(userId, row.accountId, need);
    return toIdentity(row);
  }

  /** Alle Identitäten eines Kontos, Standard zuerst */
  async identities(accountId: string): Promise<IdentityDTO[]> {
    const rows = await this.db.identity.findMany({ where: { accountId }, orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] });
    return rows.map(toIdentity);
  }

  async defaultIdentity(accountId: string): Promise<IdentityDTO | null> {
    const row = await this.db.identity.findFirst({ where: { accountId }, orderBy: { isDefault: 'desc' } });
    return row ? toIdentity(row) : null;
  }

  async saveIdentity(
    userId: string,
    accountId: string,
    identityId: string | null,
    data: { name: string; email: string; signatureId?: string | null; isDefault?: boolean; replyTo?: AddressDTO[] },
  ): Promise<IdentityDTO> {
    await this.getRecord(userId, accountId, 'owner');
    const id = identityId ?? newId();
    await this.db.$transaction(async (tx) => {
      if (data.signatureId && !(await tx.signature.count({ where: { id: data.signatureId, accountId } }))) {
        throw badRequest('Signatur gehört nicht zu diesem Postfach');
      }
      if (data.isDefault) await tx.identity.updateMany({ where: { accountId }, data: { isDefault: false } });
      if (identityId) {
        const r = await tx.identity.updateMany({
          where: { id, accountId },
          data: {
            name: data.name,
            email: data.email,
            signatureId: data.signatureId,
            isDefault: data.isDefault,
            replyTo: JSON.stringify(data.replyTo ?? []),
          },
        });
        if (!r.count) throw notFound('Identität nicht gefunden');
      } else {
        await tx.identity.create({
          data: {
            id,
            accountId,
            name: data.name,
            email: data.email,
            signatureId: data.signatureId,
            isDefault: !!data.isDefault,
            replyTo: JSON.stringify(data.replyTo ?? []),
          },
        });
      }
    });
    return this.getIdentity(userId, id);
  }

  async deleteIdentity(userId: string, accountId: string, identityId: string) {
    await this.getRecord(userId, accountId, 'owner');
    const n = await this.db.identity.count({ where: { accountId } });
    if (n <= 1) throw badRequest('Die letzte Identität kann nicht gelöscht werden');
    await this.db.identity.deleteMany({ where: { id: identityId, accountId } });
  }

  /* ----------------------------- Signaturen ---------------------------- */

  /** Signatur anlegen/ändern. Die erste eines Postfachs wird automatisch Standard. */
  async saveSignature(
    userId: string,
    accountId: string,
    signatureId: string | null,
    data: { name: string; html: string; isDefault?: boolean },
  ): Promise<SignatureDTO> {
    await this.getRecord(userId, accountId, 'owner');
    return this.db.$transaction(async (tx) => {
      const isFirst = !signatureId && !(await tx.signature.count({ where: { accountId } }));
      const isDefault = isFirst || data.isDefault;
      if (isDefault) await tx.signature.updateMany({ where: { accountId }, data: { isDefault: false } });
      const fields = { name: data.name, html: data.html, isDefault };
      if (!signatureId) return toSignature(await tx.signature.create({ data: { id: newId(), accountId, ...fields } }));
      const { count } = await tx.signature.updateMany({ where: { id: signatureId, accountId }, data: fields });
      if (!count) throw notFound('Signatur nicht gefunden');
      return toSignature(await tx.signature.findUniqueOrThrow({ where: { id: signatureId } }));
    });
  }

  /** Identitäten mit dieser Signatur fallen auf den Standard des Postfachs zurück (ON DELETE SET NULL) */
  async deleteSignature(userId: string, accountId: string, signatureId: string) {
    await this.getRecord(userId, accountId, 'owner');
    const { count } = await this.db.signature.deleteMany({ where: { id: signatureId, accountId } });
    if (!count) throw notFound('Signatur nicht gefunden');
  }
}
