import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient, Prisma } from '../generated/prisma/client';
import { config } from '../config.js';
import { migrate } from './migrate.js';

export { Prisma };

/** Datenbankzugriff: Prisma Client auf SQLite (better-sqlite3) */
export type Db = PrismaClient;
/** Client innerhalb einer interaktiven Transaktion */
export type Tx = Prisma.TransactionClient;

/** BigInt-Spalten (Millisekunden-Zeitstempel, Dateigrößen) als Zahl */
export const num = (v: bigint | number): number => Number(v);

const BUSY_TIMEOUT_MS = 5000;

/**
 * Datenbank öffnen: ausstehende Migrationen anwenden (synchron, vor dem ersten Zugriff),
 * danach Prisma Client erzeugen.
 *
 * `:memory:` (Tests) wird auf eine temporäre Datei abgebildet, die beim Beenden gelöscht wird –
 * der Prisma-Adapter öffnet seine eigene Verbindung, eine echte In-Memory-Datenbank wäre für
 * ihn leer.
 */
export function openDb(file = path.join(config.dataDir, 'postwerk.db')): Db {
  let target = file;
  if (file === ':memory:') {
    target = path.join(config.dataDir, `test-${randomUUID()}.db`);
    process.once('exit', () => {
      for (const suffix of ['', '-wal', '-shm']) rmSync(target + suffix, { force: true });
    });
  }

  const sqlite = new Database(target, { timeout: BUSY_TIMEOUT_MS });
  try {
    sqlite.pragma('journal_mode = WAL');
    const { applied, baselined } = migrate(sqlite);
    if (baselined) console.info('[postwerk] Datenbank in Prisma-Migrationen übernommen.');
    if (applied.length && file !== ':memory:') console.info(`[postwerk] Migrationen angewendet: ${applied.join(', ')}`);
  } finally {
    sqlite.close();
  }

  // better-sqlite3 erzwingt Fremdschlüssel standardmäßig (ON DELETE CASCADE wird genutzt)
  return new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: target, timeout: BUSY_TIMEOUT_MS }) });
}
