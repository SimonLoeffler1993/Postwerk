import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, type Db } from '../src/db/index.js';
import { INIT_MIGRATION, loadMigrations, migrate, migrationsDir } from '../src/db/migrate.js';
import { legacyMigrations } from '../src/db/legacy-migrations.js';
import { hashPassword } from '../src/lib/crypto.js';
import { UserService } from '../src/services/users.js';

/** alle Migrationen in Reihenfolge – und die nach 0_init (laufen auch bei übernommenen Datenbanken) */
const ALL = loadMigrations().map((m) => m.name);
const AFTER_INIT = ALL.filter((n) => n !== INIT_MIGRATION);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'postwerk-migrate-'));
let n = 0;
const file = () => path.join(tmp, `db-${++n}.db`);
const open: Db[] = [];
const track = (db: Db) => (open.push(db), db);

afterEach(async () => {
  await Promise.all(open.splice(0).map((db) => db.$disconnect()));
});

/** Datenbank wie von Postwerk ≤ 0.1 angelegt (PRAGMA user_version) */
function legacyDb(f: string, version = legacyMigrations.length) {
  const db = new Database(f);
  for (let v = 0; v < version; v++) db.exec(legacyMigrations[v]);
  db.pragma(`user_version = ${version}`);
  return db;
}

/** Schema vergleichbar machen (Anführungszeichen/Leerraum sind nach RENAME anders) */
function schemaOf(f: string) {
  const db = new Database(f, { readonly: true });
  const rows = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name != '_prisma_migrations'")
    .all() as { type: string; name: string; sql: string }[];
  db.close();
  return rows
    .map((r) => `${r.type} ${r.name}: ${r.sql.replace(/["\s]+/g, ' ').trim()}`)
    .sort();
}

function appliedMigrations(f: string) {
  const db = new Database(f, { readonly: true });
  const rows = db.prepare('SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY started_at').all();
  db.close();
  return rows as { migration_name: string; checksum: string; finished_at: number }[];
}

describe('Datenbank-Migrationen (Prisma)', () => {
  it('neue Datenbank: 0_init wird angewendet und wie von Prisma eingetragen', async () => {
    const f = file();
    const db = track(openDb(f));
    expect(await db.user.count()).toBe(0);

    const rows = appliedMigrations(f);
    expect(rows.map((r) => r.migration_name)).toEqual(ALL);
    const [row] = rows;
    const sql = readFileSync(path.join(migrationsDir(), INIT_MIGRATION, 'migration.sql'));
    expect(row.migration_name).toBe(INIT_MIGRATION);
    expect(row.checksum).toBe(createHash('sha256').update(sql).digest('hex'));
    expect(row.finished_at).toBeGreaterThan(0);
  });

  it('zweiter Start wendet nichts erneut an', () => {
    const f = file();
    const db = new Database(f);
    expect(migrate(db).applied).toEqual(ALL);
    expect(migrate(db)).toEqual({ applied: [], baselined: false });
    db.close();
    expect(appliedMigrations(f)).toHaveLength(ALL.length);
  });

  it('bestehende Datenbank (Stand 2) wird übernommen – Daten bleiben erhalten', async () => {
    const f = file();
    const old = legacyDb(f);
    const hash = await hashPassword('geheim123');
    old.exec(`
      INSERT INTO users (id, username, display_name, password_hash, is_admin, prefs) VALUES ('u1', 'Anna', 'Anna A.', '${hash}', 1, '{"theme":"dark"}');
      INSERT INTO sessions (id, user_id, csrf, expires_at) VALUES ('s1', 'u1', 'c', ${Date.now() + 86_400_000});
      INSERT INTO groups (id, name) VALUES ('g1', 'Team');
      INSERT INTO group_members (group_id, user_id) VALUES ('g1', 'u1');
      INSERT INTO accounts (id, user_id, name, email, protocol, config, secret) VALUES ('a1', 'u1', 'Info', 'info@example.org', 'eas', '{}', 'geheim');
      INSERT INTO identities (id, account_id, email, is_default) VALUES ('i1', 'a1', 'info@example.org', 1);
      INSERT INTO account_shares (account_id, group_id, permission) VALUES ('a1', 'g1', 'read');
      INSERT INTO eas_state (account_id, folder_sync_key) VALUES ('a1', '7');
      INSERT INTO eas_folders (account_id, server_id, name, type, sync_key, complete) VALUES ('a1', '1', 'Posteingang', 2, '99', 1);
      INSERT INTO eas_items (account_id, folder_id, server_id, date, seen) VALUES ('a1', '1', '1:1', '2026-01-01', 1);
      INSERT INTO uploads (id, user_id, filename, content_type, size, created_at) VALUES ('up1', 'u1', 'a.txt', 'text/plain', 3, ${Date.now()});
      INSERT INTO settings (key, value) VALUES ('allowRegistration', 'true');
    `);
    old.close();

    const db = track(openDb(f));
    const user = await db.user.findUniqueOrThrow({
      where: { id: 'u1' },
      include: { sessions: true, accounts: { include: { identities: true, shares: true, easState: true, easFolders: true, easItems: true } } },
    });
    expect(user).toMatchObject({ username: 'Anna', displayName: 'Anna A.', isAdmin: true, prefs: '{"theme":"dark"}' });
    expect(user.createdAt).toBeInstanceOf(Date);
    expect(user.sessions).toHaveLength(1);
    const [account] = user.accounts;
    expect(account.identities[0].isDefault).toBe(true);
    expect(account.shares[0].permission).toBe('read');
    expect(account.easState?.folderSyncKey).toBe('7');
    // Cache nach der Schlüsseländerung leer, Ordner bleiben und werden neu synchronisiert
    expect(account.easItems).toEqual([]);
    expect(account.easFolders).toMatchObject([{ name: 'Posteingang', syncKey: '0', complete: false }]);
    expect((await db.upload.findUniqueOrThrow({ where: { id: 'up1' } })).size).toBe(3n);
    expect(await db.setting.findUnique({ where: { key: 'allowRegistration' } })).toEqual({ key: 'allowRegistration', value: 'true' });

    // Login und Sitzung funktionieren weiter
    const users = new UserService(db);
    expect((await users.verifyLogin('anna', 'geheim123'))?.id).toBe('u1');
    expect(appliedMigrations(f).map((r) => r.migration_name)).toEqual(ALL);
  });

  it('Signaturen der Identitäten werden zu Signaturen des Postfachs', async () => {
    const f = file();
    const old = legacyDb(f);
    old.exec(`
      INSERT INTO users (id, username, password_hash) VALUES ('u1', 'anna', 'x');
      INSERT INTO accounts (id, user_id, name, email, protocol, config, secret) VALUES
        ('a1', 'u1', 'A', 'a@example.org', 'imap', '{}', 's'), ('a2', 'u1', 'B', 'b@example.org', 'imap', '{}', 's');
      INSERT INTO identities (id, account_id, name, email, signature_html, is_default) VALUES
        ('i1', 'a1', 'Anna', 'a@example.org', '<p>Anna</p>', 1),
        ('i2', 'a1', '', 'info@example.org', '<p>Info</p>', 0),
        ('i3', 'a2', 'Anna', 'b@example.org', '<p>B</p>', 1),
        ('i4', 'a2', 'Leer', 'leer@example.org', ' ', 0);
    `);
    old.close();

    const db = track(openDb(f));
    const signatures = await db.signature.findMany({ orderBy: { id: 'asc' } });
    expect(signatures.map((s) => [s.id, s.accountId, s.name, s.html, s.isDefault])).toEqual([
      ['i1', 'a1', 'Anna', '<p>Anna</p>', true],
      ['i2', 'a1', 'info@example.org', '<p>Info</p>', false],
      // Identität ohne Signatur im Postfach → kein Standard, damit sie keine bekommt
      ['i3', 'a2', 'Anna', '<p>B</p>', false],
    ]);
    const identities = await db.identity.findMany({ orderBy: { id: 'asc' } });
    // i1 folgt dem Standard des Postfachs, die übrigen behalten ihre Signatur fest
    expect(identities.map((i) => i.signatureId)).toEqual([null, 'i2', 'i3', null]);
  });

  it('übernommene Datenbank hat exakt das Schema einer neuen', () => {
    const fresh = file();
    const freshDb = new Database(fresh);
    migrate(freshDb);
    freshDb.close();
    const old = file();
    legacyDb(old).close();
    const db = new Database(old);
    expect(migrate(db).baselined).toBe(true);
    db.close();
    expect(schemaOf(old)).toEqual(schemaOf(fresh));
  });

  it('noch ältere Datenbank (Stand 1) läuft erst durch die alten Migrationen', () => {
    const f = file();
    const old = legacyDb(f, 1);
    old.exec("INSERT INTO users (id, username, password_hash) VALUES ('u1', 'anna', 'x')");
    expect(migrate(old)).toEqual({ applied: AFTER_INIT, baselined: true });
    expect(old.prepare('SELECT COUNT(*) AS n FROM groups').get()).toEqual({ n: 0 });
    expect(old.prepare('SELECT username FROM users').get()).toEqual({ username: 'anna' });
    old.close();
  });

  it('von Hand ergänzte Constraints bleiben wirksam (NOCASE, CHECK, Fremdschlüssel)', async () => {
    const db = track(openDb(file()));
    await db.user.create({ data: { id: 'u1', username: 'Anna', passwordHash: 'x' } });
    await expect(db.user.create({ data: { id: 'u2', username: 'anna', passwordHash: 'x' } })).rejects.toThrow();
    expect((await db.user.findUnique({ where: { username: 'ANNA' } }))?.id).toBe('u1');

    await db.group.create({ data: { id: 'g1', name: 'Team' } });
    await expect(db.group.create({ data: { id: 'g2', name: 'TEAM' } })).rejects.toThrow();

    const account = { userId: 'u1', name: 'A', email: 'a@b', config: '{}', secret: 's' };
    await expect(db.account.create({ data: { id: 'a0', protocol: 'pop3', ...account } })).rejects.toThrow();
    await db.account.create({ data: { id: 'a1', protocol: 'imap', ...account } });
    await expect(db.accountShare.create({ data: { accountId: 'a1', groupId: 'g1', permission: 'admin' } })).rejects.toThrow();
    await expect(db.session.create({ data: { id: 's', userId: 'gibt-es-nicht', csrf: 'c', expiresAt: 1n } })).rejects.toThrow();

    // ON DELETE CASCADE
    await db.user.delete({ where: { id: 'u1' } });
    expect(await db.account.count()).toBe(0);
  });

  it('weitere Migrationen werden angewendet, fehlerhafte vollständig zurückgerollt', () => {
    const dir = mkdtempSync(path.join(tmp, 'migrations-'));
    const write = (name: string, sql: string) => {
      mkdirSync(path.join(dir, name));
      writeFileSync(path.join(dir, name, 'migration.sql'), sql);
    };
    write(INIT_MIGRATION, readFileSync(path.join(migrationsDir(), INIT_MIGRATION, 'migration.sql'), 'utf8'));
    write('20270101000000_notiz', 'ALTER TABLE "users" ADD COLUMN "note" TEXT;');

    const f = file();
    const db = new Database(f);
    expect(migrate(db, loadMigrations(dir)).applied).toEqual([INIT_MIGRATION, '20270101000000_notiz']);

    write('20270102000000_kaputt', 'CREATE TABLE "x" ("id" TEXT);\nDAS IST KEIN SQL;');
    expect(() => migrate(db, loadMigrations(dir))).toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'x'").get()).toBeUndefined();
    db.close();
    expect(appliedMigrations(f).map((r) => r.migration_name)).toEqual([INIT_MIGRATION, '20270101000000_notiz']);
    rmSync(dir, { recursive: true });
  });

  it('prisma/schema.prisma und die Migrationen stimmen überein', () => {
    const out = execFileSync(
      'npx',
      ['prisma', 'migrate', 'diff', '--from-migrations', 'prisma/migrations', '--to-schema', 'prisma/schema.prisma', '--exit-code'],
      { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(out).toMatch(/empty migration|No difference/i);
  }, 60_000);
});
