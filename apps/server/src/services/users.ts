import { DEFAULT_PREFS, type UserDTO, type UserPrefs } from '@postwerk/shared';
import type { Db } from '../db/index.js';
import type { User } from '../generated/prisma/client';
import { hashPassword, newId, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { config } from '../config.js';

export interface SessionInfo {
  id: string;
  userId: string;
  csrf: string;
}

function toDTO(r: User): UserDTO {
  return {
    id: r.id,
    username: r.username,
    displayName: r.displayName || r.username,
    isAdmin: r.isAdmin,
    createdAt: r.createdAt.toISOString(),
  };
}

// Konstanter Dummy-Hash, damit Login-Zeiten bei unbekannten Benutzern gleich bleiben
let dummyHash: Promise<string> | null = null;

export class UserService {
  constructor(private db: Db) {}

  count(): Promise<number> {
    return this.db.user.count();
  }

  async list(): Promise<UserDTO[]> {
    return (await this.db.user.findMany({ orderBy: { createdAt: 'asc' } })).map(toDTO);
  }

  async get(id: string): Promise<UserDTO> {
    const row = await this.db.user.findUnique({ where: { id } });
    if (!row) throw notFound('Benutzer nicht gefunden');
    return toDTO(row);
  }

  /** Benutzername ohne Beachtung der Groß-/Kleinschreibung (Spalte hat COLLATE NOCASE) */
  private byUsername(username: string) {
    return this.db.user.findUnique({ where: { username } });
  }

  async create(data: { username: string; displayName?: string; password: string; isAdmin?: boolean }): Promise<UserDTO> {
    if (await this.byUsername(data.username)) throw badRequest('Benutzername ist bereits vergeben');
    const row = await this.db.user.create({
      data: {
        id: newId(),
        username: data.username,
        displayName: data.displayName ?? '',
        passwordHash: await hashPassword(data.password),
        isAdmin: !!data.isAdmin,
      },
    });
    return toDTO(row);
  }

  private adminCount() {
    return this.db.user.count({ where: { isAdmin: true } });
  }

  async update(id: string, data: { displayName?: string; password?: string; isAdmin?: boolean }): Promise<UserDTO> {
    const user = await this.get(id);
    if (data.isAdmin === false && user.isAdmin && (await this.adminCount()) <= 1) {
      throw badRequest('Es muss mindestens ein Administrator bestehen bleiben');
    }
    const passwordHash = data.password ? await hashPassword(data.password) : undefined;
    const [row] = await this.db.$transaction([
      this.db.user.update({
        where: { id },
        data: { displayName: data.displayName, isAdmin: data.isAdmin, passwordHash },
      }),
      ...(passwordHash ? [this.db.session.deleteMany({ where: { userId: id } })] : []),
    ]);
    return toDTO(row as User);
  }

  async delete(id: string) {
    const user = await this.get(id);
    if (user.isAdmin && (await this.adminCount()) <= 1) {
      throw badRequest('Der letzte Administrator kann nicht gelöscht werden');
    }
    await this.db.user.delete({ where: { id } });
  }

  async verifyLogin(username: string, password: string): Promise<UserDTO | null> {
    const row = await this.byUsername(username);
    if (!row) {
      dummyHash ??= hashPassword('dummy-password');
      await verifyPassword(password, await dummyHash);
      return null;
    }
    return (await verifyPassword(password, row.passwordHash)) ? toDTO(row) : null;
  }

  async changePassword(id: string, current: string, next: string, keepSessionId?: string) {
    const row = await this.db.user.findUnique({ where: { id } });
    if (!row || !(await verifyPassword(current, row.passwordHash))) throw badRequest('Aktuelles Passwort ist falsch');
    const passwordHash = await hashPassword(next);
    await this.db.$transaction([
      this.db.user.update({ where: { id }, data: { passwordHash } }),
      this.db.session.deleteMany({ where: { userId: id, id: { not: keepSessionId ?? '' } } }),
    ]);
  }

  async getPrefs(id: string): Promise<UserPrefs> {
    const row = await this.db.user.findUnique({ where: { id }, select: { prefs: true } });
    return { ...DEFAULT_PREFS, ...(row ? (JSON.parse(row.prefs) as Partial<UserPrefs>) : {}) };
  }

  async setPrefs(id: string, patch: Partial<UserPrefs>): Promise<UserPrefs> {
    const next = { ...(await this.getPrefs(id)), ...patch };
    await this.db.user.update({ where: { id }, data: { prefs: JSON.stringify(next) } });
    return next;
  }

  /* ------------------------------ Sessions ------------------------------ */

  async createSession(userId: string, agent?: string): Promise<{ token: string; session: SessionInfo }> {
    const token = randomToken(32);
    const id = sha256(token);
    const csrf = randomToken(24);
    await this.db.session.create({
      data: {
        id,
        userId,
        csrf,
        agent: agent?.slice(0, 300) ?? null,
        expiresAt: BigInt(Date.now() + config.sessionDays * 86_400_000),
      },
    });
    return { token, session: { id, userId, csrf } };
  }

  async findSession(token: string): Promise<SessionInfo | null> {
    const id = sha256(token);
    const row = await this.db.session.findUnique({ where: { id } });
    if (!row) return null;
    const expires = Number(row.expiresAt);
    if (expires < Date.now()) {
      await this.db.session.deleteMany({ where: { id } });
      return null;
    }
    // gleitende Verlängerung (höchstens einmal pro Tag schreiben)
    const target = Date.now() + config.sessionDays * 86_400_000;
    if (target - expires > 86_400_000) {
      await this.db.session.updateMany({ where: { id }, data: { expiresAt: BigInt(target) } });
    }
    return { id: row.id, userId: row.userId, csrf: row.csrf };
  }

  async deleteSession(id: string) {
    await this.db.session.deleteMany({ where: { id } });
  }

  async purgeExpired() {
    await this.db.session.deleteMany({ where: { expiresAt: { lt: BigInt(Date.now()) } } });
  }
}
