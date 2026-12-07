import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { legacyMigrations } from './legacy-migrations.js';

type Sqlite = Database.Database;

/** Name der ersten Prisma-Migration (Ausgangsschema = frühere Migrationen 1+2) */
export const INIT_MIGRATION = '0_init';

export interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

export interface MigrateResult {
  /** neu angewendete Migrationen */
  applied: string[];
  /** bestehende Datenbank wurde aus dem alten Migrationssystem übernommen */
  baselined: boolean;
}

/**
 * Ordner mit den Prisma-Migrationen: im Build neben dem Bundle (dist/migrations),
 * in der Entwicklung unter apps/server/prisma/migrations.
 */
export function migrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, 'migrations'), path.resolve(here, '../../prisma/migrations')];
  const dir = candidates.find((d) => existsSync(path.join(d, INIT_MIGRATION, 'migration.sql')));
  if (!dir) throw new Error(`Migrationsordner nicht gefunden (gesucht: ${candidates.join(', ')})`);
  return dir;
}

export function loadMigrations(dir = migrationsDir()): Migration[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(path.join(dir, e.name, 'migration.sql')))
    .map((e) => e.name)
    .sort() // wie Prisma: lexikografisch nach Ordnername
    .map((name) => {
      const sql = readFileSync(path.join(dir, name, 'migration.sql'), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    });
}

// Exakt die Tabelle, die auch `prisma migrate` anlegt – so bleiben `migrate status/dev` nutzbar
const PRISMA_TABLE = `CREATE TABLE "_prisma_migrations" (
    "id"                    TEXT PRIMARY KEY NOT NULL,
    "checksum"              TEXT NOT NULL,
    "finished_at"           DATETIME,
    "migration_name"        TEXT NOT NULL,
    "logs"                  TEXT,
    "rolled_back_at"        DATETIME,
    "started_at"            DATETIME NOT NULL DEFAULT current_timestamp,
    "applied_steps_count"   INTEGER UNSIGNED NOT NULL DEFAULT 0
)`;

function hasTable(db: Sqlite, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Fremdschlüssel aus (wirkt nur außerhalb von Transaktionen), danach prüfen und wieder an */
function withoutForeignKeys<T>(db: Sqlite, fn: () => T): T {
  db.pragma('foreign_keys = OFF');
  try {
    return fn();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function assertForeignKeys(db: Sqlite, step: string) {
  const broken = db.pragma('foreign_key_check') as unknown[];
  if (broken.length) throw new Error(`${step}: Fremdschlüssel verletzt (${JSON.stringify(broken[0])})`);
}

function record(db: Sqlite, m: Migration, startedAt: number, steps: number) {
  db.prepare(
    `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count)
     VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
  ).run(randomUUID(), m.checksum, Date.now(), m.name, startedAt, steps);
}

/** Alte Datenbank (PRAGMA user_version) mit den eingefrorenen Migrationen auf Stand 2 bringen */
function runLegacy(db: Sqlite, from: number) {
  for (let v = from; v < legacyMigrations.length; v++) {
    db.transaction(() => {
      db.exec(legacyMigrations[v]);
      assertForeignKeys(db, `Alt-Migration ${v + 1}`);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

/**
 * Bestehende Tabellen auf das Schema von 0_init umbauen. Die alten Tabellen erlaubten z.B.
 * NULL in TEXT-Primärschlüsseln und nutzten INTEGER statt BOOLEAN – Prisma braucht das exakte
 * Schema. Jede Tabelle wird neu angelegt, die Daten kopiert, die alte Tabelle ersetzt.
 */
function rebuildToInit(db: Sqlite, init: Migration) {
  // Zielschema aus einer Wegwerf-Datenbank lesen statt das SQL selbst zu zerlegen
  const target = new Database(':memory:');
  target.exec(init.sql);
  const objects = target
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid")
    .all() as { type: string; name: string; sql: string }[];
  target.close();

  const columns = (table: string) => (db.pragma(`table_info("${table}")`) as { name: string }[]).map((c) => c.name);
  for (const t of objects.filter((o) => o.type === 'table')) {
    const tmp = `${t.name}__pw_new`;
    db.exec(t.sql.replace(/^CREATE TABLE "?[^"\s(]+"?/, `CREATE TABLE "${tmp}"`));
    if (hasTable(db, t.name)) {
      const keep = columns(tmp).filter((c) => columns(t.name).includes(c));
      const list = keep.map((c) => `"${c}"`).join(', ');
      db.exec(`INSERT INTO "${tmp}" (${list}) SELECT ${list} FROM "${t.name}"`);
      db.exec(`DROP TABLE "${t.name}"`);
    }
    db.exec(`ALTER TABLE "${tmp}" RENAME TO "${t.name}"`);
  }
  for (const i of objects.filter((o) => o.type === 'index')) db.exec(i.sql);
}

/**
 * Wendet ausstehende Prisma-Migrationen an – synchron und vor dem Start von Prisma Client.
 *
 * Kompatibel zu `prisma migrate`: gleiche Tabelle `_prisma_migrations`, gleiche Checksumme
 * (SHA-256 der migration.sql). Jede Migration läuft in einer eigenen Transaktion mit
 * abgeschalteten Fremdschlüsseln (Tabellen-Neuaufbauten würden sonst per ON DELETE CASCADE
 * abhängige Zeilen löschen) und anschließender Prüfung.
 *
 * Datenbanken aus dem alten System (PRAGMA user_version ≥ 1, noch ohne _prisma_migrations)
 * werden zuerst auf Stand 2 gebracht, auf das Schema von 0_init umgebaut und 0_init wird
 * als angewendet eingetragen.
 */
export function migrate(db: Sqlite, migrations: Migration[] = loadMigrations()): MigrateResult {
  const init = migrations.find((m) => m.name === INIT_MIGRATION);
  if (!init) throw new Error(`Migration ${INIT_MIGRATION} fehlt`);
  const result: MigrateResult = { applied: [], baselined: false };

  withoutForeignKeys(db, () => {
    if (!hasTable(db, '_prisma_migrations')) {
      const legacyVersion = db.pragma('user_version', { simple: true }) as number;
      db.exec(PRISMA_TABLE);
      if (legacyVersion > 0) {
        runLegacy(db, legacyVersion);
        db.transaction(() => {
          const started = Date.now();
          rebuildToInit(db, init);
          assertForeignKeys(db, 'Übernahme in Prisma-Migrationen');
          record(db, init, started, 0);
        })();
        result.baselined = true;
      }
    }

    const done = new Map(
      (
        db
          .prepare('SELECT migration_name, checksum FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')
          .all() as { migration_name: string; checksum: string }[]
      ).map((r) => [r.migration_name, r.checksum]),
    );
    const failed = db
      .prepare('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL')
      .all() as { migration_name: string }[];
    if (failed.length) {
      throw new Error(
        `Migration ${failed[0].migration_name} ist fehlgeschlagen und wurde nicht zurückgesetzt – siehe "prisma migrate resolve".`,
      );
    }

    for (const m of migrations) {
      const checksum = done.get(m.name);
      if (checksum !== undefined) {
        if (checksum !== m.checksum) console.warn(`[postwerk] Migration ${m.name} wurde nach dem Anwenden verändert.`);
        continue;
      }
      db.transaction(() => {
        const started = Date.now();
        db.exec(m.sql);
        assertForeignKeys(db, `Migration ${m.name}`);
        record(db, m, started, 1);
      })();
      result.applied.push(m.name);
    }
  });
  return result;
}
