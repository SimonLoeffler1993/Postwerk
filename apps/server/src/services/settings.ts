import type { Db } from '../db/index.js';

/** Globale Einstellungen als Key/Value (JSON) */
export class SettingsService {
  constructor(private db: Db) {}

  async get<T>(key: string): Promise<T | undefined> {
    const row = await this.db.setting.findUnique({ where: { key } });
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  async set(key: string, value: unknown) {
    const json = JSON.stringify(value);
    await this.db.setting.upsert({ where: { key }, create: { key, value: json }, update: { value: json } });
  }
}
