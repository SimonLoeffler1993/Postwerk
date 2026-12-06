import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import path from 'node:path';
import { config } from '../config.js';
import { migrations } from './migrations.js';

export type Row = Record<string, unknown>;

export class Db {
  readonly raw: DatabaseSync;

  constructor(file: string) {
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  }

  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]) {
    return this.raw.prepare(sql).run(...params);
  }

  tx<T>(fn: () => T): T {
    this.raw.exec('BEGIN');
    try {
      const r = fn();
      this.raw.exec('COMMIT');
      return r;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }

  migrate() {
    const { user_version } = this.get<{ user_version: number }>('PRAGMA user_version')!;
    if (user_version >= migrations.length) return;
    // Fremdschlüssel während der Migration aus: Tabellen-Neuaufbauten (DROP TABLE)
    // würden sonst abhängige Zeilen per ON DELETE CASCADE mitlöschen.
    // (Das PRAGMA wirkt nur außerhalb einer Transaktion.)
    this.raw.exec('PRAGMA foreign_keys = OFF');
    try {
      for (let v = user_version; v < migrations.length; v++) {
        this.tx(() => {
          this.raw.exec(migrations[v]);
          const broken = this.all('PRAGMA foreign_key_check');
          if (broken.length) throw new Error(`Migration ${v + 1}: Fremdschlüssel verletzt (${JSON.stringify(broken[0])})`);
          this.raw.exec(`PRAGMA user_version = ${v + 1}`);
        });
      }
    } finally {
      this.raw.exec('PRAGMA foreign_keys = ON');
    }
  }

  close() {
    this.raw.close();
  }
}

export function openDb(file = path.join(config.dataDir, 'postwerk.db')): Db {
  const db = new Db(file);
  db.migrate();
  return db;
}
