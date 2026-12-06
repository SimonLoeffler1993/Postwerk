import { mkdirSync, readFileSync, rmSync, readdirSync, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import path from 'node:path';
import type { UploadDTO } from '@postwerk/shared';
import type { Db } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { HttpError, notFound } from '../lib/errors.js';

const MAX_AGE_MS = 24 * 3_600_000;

/** Temporäre Ablage für Anhänge beim Verfassen */
export class UploadStore {
  private dir: string;

  constructor(
    private db: Db,
    dataDir: string,
  ) {
    this.dir = path.join(dataDir, 'uploads');
    mkdirSync(this.dir, { recursive: true });
  }

  private file(id: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw notFound();
    return path.join(this.dir, id);
  }

  async save(
    userId: string,
    filename: string,
    contentType: string,
    stream: Readable & { truncated?: boolean },
  ): Promise<UploadDTO> {
    const id = newId();
    const target = this.file(id);
    await pipeline(stream, createWriteStream(target));
    if (stream.truncated) {
      rmSync(target, { force: true });
      throw new HttpError(413, 'Datei ist zu groß');
    }
    const size = readFileSync(target).length;
    const safeName = path.basename(filename || 'anhang').slice(0, 200);
    this.db.run(
      'INSERT INTO uploads (id, user_id, filename, content_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      userId,
      safeName,
      contentType || 'application/octet-stream',
      size,
      Date.now(),
    );
    return { id, filename: safeName, contentType, size };
  }

  read(userId: string, id: string): { filename: string; contentType: string; content: Buffer } {
    const row = this.db.get<{ filename: string; content_type: string }>(
      'SELECT filename, content_type FROM uploads WHERE id = ? AND user_id = ?',
      id,
      userId,
    );
    if (!row) throw notFound('Anhang nicht gefunden (abgelaufen?)');
    return { filename: row.filename, contentType: row.content_type, content: readFileSync(this.file(id)) };
  }

  remove(userId: string, id: string) {
    const r = this.db.run('DELETE FROM uploads WHERE id = ? AND user_id = ?', id, userId);
    if (r.changes) rmSync(this.file(id), { force: true });
  }

  cleanup() {
    const cutoff = Date.now() - MAX_AGE_MS;
    const old = this.db.all<{ id: string }>('SELECT id FROM uploads WHERE created_at < ?', cutoff);
    for (const { id } of old) rmSync(this.file(id), { force: true });
    this.db.run('DELETE FROM uploads WHERE created_at < ?', cutoff);
    // verwaiste Dateien
    const known = new Set(this.db.all<{ id: string }>('SELECT id FROM uploads').map((r) => r.id));
    for (const f of readdirSync(this.dir)) if (!known.has(f)) rmSync(path.join(this.dir, f), { force: true });
  }
}
