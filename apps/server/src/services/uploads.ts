import { mkdirSync, readFileSync, rmSync, readdirSync, statSync, createReadStream, createWriteStream } from 'node:fs';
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
    const size = statSync(target).size;
    const safeName = path.basename(filename || 'anhang').slice(0, 200);
    await this.db.upload.create({
      data: {
        id,
        userId,
        filename: safeName,
        contentType: contentType || 'application/octet-stream',
        size: BigInt(size),
        createdAt: BigInt(Date.now()),
      },
    });
    return { id, filename: safeName, contentType, size };
  }

  /** Metadaten ohne Dateiinhalt */
  async info(userId: string, id: string): Promise<UploadDTO> {
    const row = await this.db.upload.findFirst({ where: { id, userId } });
    if (!row) throw notFound('Anhang nicht gefunden (abgelaufen?)');
    return { id, filename: row.filename, contentType: row.contentType, size: Number(row.size) };
  }

  /** Datei als Stream – für große Anhänge, die nicht in den Speicher geladen werden sollen */
  async stream(userId: string, id: string): Promise<UploadDTO & { stream: Readable }> {
    const meta = await this.info(userId, id);
    return { ...meta, stream: createReadStream(this.file(id)) };
  }

  async read(userId: string, id: string): Promise<{ filename: string; contentType: string; content: Buffer }> {
    const row = await this.db.upload.findFirst({ where: { id, userId } });
    if (!row) throw notFound('Anhang nicht gefunden (abgelaufen?)');
    return { filename: row.filename, contentType: row.contentType, content: readFileSync(this.file(id)) };
  }

  async remove(userId: string, id: string) {
    const r = await this.db.upload.deleteMany({ where: { id, userId } });
    if (r.count) rmSync(this.file(id), { force: true });
  }

  async cleanup() {
    const cutoff = BigInt(Date.now() - MAX_AGE_MS);
    const old = await this.db.upload.findMany({ where: { createdAt: { lt: cutoff } }, select: { id: true } });
    for (const { id } of old) rmSync(this.file(id), { force: true });
    await this.db.upload.deleteMany({ where: { createdAt: { lt: cutoff } } });
    // verwaiste Dateien
    const known = new Set((await this.db.upload.findMany({ select: { id: true } })).map((r) => r.id));
    for (const f of readdirSync(this.dir)) if (!known.has(f)) rmSync(path.join(this.dir, f), { force: true });
  }
}
