import { DEFAULT_PREFS, type UserDTO, type UserPrefs } from '@postwerk/shared';
import type { Db } from '../db/index.js';
import { hashPassword, newId, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { config } from '../config.js';

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  is_admin: number;
  prefs: string;
  created_at: string;
}

export interface SessionInfo {
  id: string;
  userId: string;
  csrf: string;
}

function toDTO(r: UserRow): UserDTO {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name || r.username,
    isAdmin: !!r.is_admin,
    createdAt: r.created_at,
  };
}

// Konstanter Dummy-Hash, damit Login-Zeiten bei unbekannten Benutzern gleich bleiben
let dummyHash: Promise<string> | null = null;

export class UserService {
  constructor(private db: Db) {}

  count(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')!.n;
  }

  list(): UserDTO[] {
    return this.db.all<UserRow>('SELECT * FROM users ORDER BY created_at').map(toDTO);
  }

  get(id: string): UserDTO {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    if (!row) throw notFound('Benutzer nicht gefunden');
    return toDTO(row);
  }

  async create(data: { username: string; displayName?: string; password: string; isAdmin?: boolean }): Promise<UserDTO> {
    if (this.db.get('SELECT 1 FROM users WHERE username = ?', data.username)) {
      throw badRequest('Benutzername ist bereits vergeben');
    }
    const id = newId();
    this.db.run(
      'INSERT INTO users (id, username, display_name, password_hash, is_admin) VALUES (?, ?, ?, ?, ?)',
      id,
      data.username,
      data.displayName ?? '',
      await hashPassword(data.password),
      data.isAdmin ? 1 : 0,
    );
    return this.get(id);
  }

  async update(id: string, data: { displayName?: string; password?: string; isAdmin?: boolean }): Promise<UserDTO> {
    const user = this.get(id);
    if (data.isAdmin === false && user.isAdmin) {
      const admins = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1')!.n;
      if (admins <= 1) throw badRequest('Es muss mindestens ein Administrator bestehen bleiben');
    }
    if (data.displayName !== undefined) this.db.run('UPDATE users SET display_name = ? WHERE id = ?', data.displayName, id);
    if (data.isAdmin !== undefined) this.db.run('UPDATE users SET is_admin = ? WHERE id = ?', data.isAdmin ? 1 : 0, id);
    if (data.password) {
      this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(data.password), id);
      this.db.run('DELETE FROM sessions WHERE user_id = ?', id);
    }
    return this.get(id);
  }

  delete(id: string) {
    const user = this.get(id);
    if (user.isAdmin) {
      const admins = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1')!.n;
      if (admins <= 1) throw badRequest('Der letzte Administrator kann nicht gelöscht werden');
    }
    this.db.run('DELETE FROM users WHERE id = ?', id);
  }

  async verifyLogin(username: string, password: string): Promise<UserDTO | null> {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username);
    if (!row) {
      dummyHash ??= hashPassword('dummy-password');
      await verifyPassword(password, await dummyHash);
      return null;
    }
    return (await verifyPassword(password, row.password_hash)) ? toDTO(row) : null;
  }

  async changePassword(id: string, current: string, next: string, keepSessionId?: string) {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    if (!row || !(await verifyPassword(current, row.password_hash))) throw badRequest('Aktuelles Passwort ist falsch');
    this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(next), id);
    this.db.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', id, keepSessionId ?? '');
  }

  getPrefs(id: string): UserPrefs {
    const row = this.db.get<{ prefs: string }>('SELECT prefs FROM users WHERE id = ?', id);
    return { ...DEFAULT_PREFS, ...(row ? (JSON.parse(row.prefs) as Partial<UserPrefs>) : {}) };
  }

  setPrefs(id: string, patch: Partial<UserPrefs>): UserPrefs {
    const next = { ...this.getPrefs(id), ...patch };
    this.db.run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify(next), id);
    return next;
  }

  /* ------------------------------ Sessions ------------------------------ */

  createSession(userId: string, agent?: string): { token: string; session: SessionInfo } {
    const token = randomToken(32);
    const id = sha256(token);
    const csrf = randomToken(24);
    const expires = Date.now() + config.sessionDays * 86_400_000;
    this.db.run(
      'INSERT INTO sessions (id, user_id, csrf, agent, expires_at) VALUES (?, ?, ?, ?, ?)',
      id,
      userId,
      csrf,
      agent?.slice(0, 300) ?? null,
      expires,
    );
    return { token, session: { id, userId, csrf } };
  }

  findSession(token: string): SessionInfo | null {
    const id = sha256(token);
    const row = this.db.get<{ id: string; user_id: string; csrf: string; expires_at: number }>(
      'SELECT id, user_id, csrf, expires_at FROM sessions WHERE id = ?',
      id,
    );
    if (!row) return null;
    if (row.expires_at < Date.now()) {
      this.db.run('DELETE FROM sessions WHERE id = ?', id);
      return null;
    }
    // gleitende Verlängerung (höchstens einmal pro Tag schreiben)
    const target = Date.now() + config.sessionDays * 86_400_000;
    if (target - row.expires_at > 86_400_000) {
      this.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', target, id);
    }
    return { id: row.id, userId: row.user_id, csrf: row.csrf };
  }

  deleteSession(id: string) {
    this.db.run('DELETE FROM sessions WHERE id = ?', id);
  }

  purgeExpired() {
    this.db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
  }
}
