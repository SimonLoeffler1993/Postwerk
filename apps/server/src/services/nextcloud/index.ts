import { randomInt } from 'node:crypto';
import path from 'node:path';
import {
  applyPolicy,
  cloudShareSchema,
  DEFAULT_NEXTCLOUD_SETTINGS,
  DEFAULT_PIM_SETTINGS,
  inDays,
  nextcloudSettingsSchema,
  pimSettingsSchema,
  type CloudShareSettings,
  type NextcloudFileDTO,
  type NextcloudLoginDTO,
  type NextcloudPolicyDTO,
  type NextcloudSettings,
  type NextcloudStatusDTO,
  type PimSettings,
  type SavedAttachmentsDTO,
  type UploadDTO,
} from '@postwerk/shared';
import type { z } from 'zod';
import type { Db } from '../../db/index.js';
import type { SecretBox } from '../../lib/crypto.js';
import { newId } from '../../lib/crypto.js';
import { badRequest, HttpError, notFound } from '../../lib/errors.js';
import { config } from '../../config.js';
import type { UploadStore } from '../uploads.js';
import { davError, NextcloudClient, NextcloudError, normalizeServerUrl, type NextcloudCredentials } from './client.js';
import { parseMultistatus, text as davText } from './dav.js';

/** Pfad relativ zum Benutzerordner normalisieren ("/a/b"); ".." und "." sind nicht erlaubt */
export function normalizePath(p: string): string {
  const segs = p.split('/').filter(Boolean);
  if (segs.some((s) => s === '..' || s === '.')) throw badRequest('Ungültiger Pfad');
  return `/${segs.join('/')}`;
}

/** Ein in die Nextcloud geladener und freigegebener Anhang */
export interface CloudLink {
  filename: string;
  size: number;
  url: string;
  /** YYYY-MM-DD */
  expiration: string | null;
  password: string | null;
}

interface PendingFlow {
  userId: string;
  client: NextcloudClient;
  token: string;
  endpoint: string;
  allowSelfSigned: boolean;
  expires: number;
}

const FLOW_TTL_MS = 20 * 60_000;
const POLICY_TTL_MS = 5 * 60_000;

/** Zufallspasswort, das übliche Nextcloud-Passwortregeln erfüllt (Groß/klein, Ziffer, Sonderzeichen) */
export function generateSharePassword(length = 16): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!#%+-=?_'];
  const all = sets.join('');
  const chars = sets.map((s) => s[randomInt(s.length)]);
  while (chars.length < length) chars.push(all[randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export { applyPolicy };

/** Nextcloud-Anbindung pro Benutzer: Verbinden (Login Flow v2), Einstellungen, Anhänge freigeben */
export class NextcloudService {
  private flows = new Map<string, PendingFlow>();
  private policies = new Map<string, { at: number; policy: NextcloudPolicyDTO | null }>();
  private resetListeners: ((userId: string) => void)[] = [];

  /** Benachrichtigung beim Trennen bzw. Neuverbinden (Zwischenspeicher leeren) */
  onReset(fn: (userId: string) => void) {
    this.resetListeners.push(fn);
  }

  private reset(userId: string) {
    this.policies.delete(userId);
    for (const fn of this.resetListeners) fn(userId);
  }

  constructor(
    private db: Db,
    private box: SecretBox,
    private uploads: UploadStore,
  ) {}

  private parseSettings(json: string): NextcloudSettings {
    const raw = JSON.parse(json) as Partial<NextcloudSettings>;
    return {
      ...DEFAULT_NEXTCLOUD_SETTINGS,
      ...raw,
      share: { ...DEFAULT_NEXTCLOUD_SETTINGS.share, ...raw.share },
      pim: { ...DEFAULT_PIM_SETTINGS, ...raw.pim },
    };
  }

  /** Verbindung des Benutzers; Fehler 400, wenn keine Nextcloud verbunden ist */
  async requireLink(userId: string) {
    const l = await this.link(userId);
    if (!l) throw badRequest('Keine Nextcloud verbunden');
    return l;
  }

  async link(userId: string) {
    const row = await this.db.nextcloudLink.findUnique({ where: { userId } });
    if (!row) return null;
    const { appPassword } = this.box.decryptJson<{ appPassword: string }>(row.secret);
    const creds: NextcloudCredentials = { serverUrl: row.serverUrl, loginName: row.loginName, appPassword, userId: row.ncUserId };
    const settings = this.parseSettings(row.settings);
    return { creds, settings, client: NextcloudClient.forCredentials(creds, settings.allowSelfSigned) };
  }

  async isConnected(userId: string): Promise<boolean> {
    return !!(await this.db.nextcloudLink.findUnique({ where: { userId }, select: { userId: true } }));
  }

  /** Vorgaben des Servers (kurz zwischengespeichert, null wenn nicht erreichbar) */
  private async policy(userId: string, client: NextcloudClient): Promise<NextcloudPolicyDTO | null> {
    const hit = this.policies.get(userId);
    if (hit && Date.now() - hit.at < POLICY_TTL_MS) return hit.policy;
    const policy = await client.policy().catch(() => null);
    this.policies.set(userId, { at: Date.now(), policy });
    return policy;
  }

  async status(userId: string): Promise<NextcloudStatusDTO> {
    const base = { maxUploadMb: config.maxUploadMb, maxCloudUploadMb: config.maxCloudUploadMb };
    const l = await this.link(userId);
    if (!l) return { connected: false, settings: DEFAULT_NEXTCLOUD_SETTINGS, policy: null, ...base };
    return {
      connected: true,
      serverUrl: l.creds.serverUrl,
      loginName: l.creds.loginName,
      settings: l.settings,
      policy: await this.policy(userId, l.client),
      ...base,
    };
  }

  /* ----------------------------- Verbinden ----------------------------- */

  private sweepFlows() {
    const now = Date.now();
    for (const [id, f] of this.flows) if (f.expires < now) this.flows.delete(id);
  }

  async startLogin(userId: string, serverUrl: string, allowSelfSigned = false): Promise<NextcloudLoginDTO> {
    this.sweepFlows();
    const client = new NextcloudClient(normalizeServerUrl(serverUrl), null, allowSelfSigned);
    const { loginUrl, token, endpoint } = await client.loginFlowStart();
    const flowId = newId();
    // Der Poll-Token bleibt auf dem Server – wer ihn kennt, bekommt das App-Passwort
    this.flows.set(flowId, { userId, client, token, endpoint, allowSelfSigned, expires: Date.now() + FLOW_TTL_MS });
    return { flowId, loginUrl };
  }

  /** Prüft, ob die Anmeldung im Browser abgeschlossen ist, und speichert dann die Zugangsdaten */
  async pollLogin(userId: string, flowId: string): Promise<{ done: boolean }> {
    this.sweepFlows();
    const flow = this.flows.get(flowId);
    if (!flow || flow.userId !== userId) throw notFound('Anmeldung abgelaufen – bitte erneut verbinden');
    const result = await flow.client.loginFlowPoll(flow.endpoint, flow.token);
    if (!result) return { done: false };
    this.flows.delete(flowId);

    const serverUrl = normalizeServerUrl(result.server || flow.client.baseUrl);
    const probe = new NextcloudClient(serverUrl, { loginName: result.loginName, appPassword: result.appPassword, userId: result.loginName }, flow.allowSelfSigned);
    const ncUserId = await probe.currentUserId();

    const existing = await this.db.nextcloudLink.findUnique({ where: { userId } });
    const settings: NextcloudSettings = existing
      ? { ...this.parseSettings(existing.settings), allowSelfSigned: flow.allowSelfSigned }
      : { ...DEFAULT_NEXTCLOUD_SETTINGS, allowSelfSigned: flow.allowSelfSigned };
    const data = {
      serverUrl,
      loginName: result.loginName,
      ncUserId,
      secret: this.box.encryptJson({ appPassword: result.appPassword }),
      settings: JSON.stringify(settings),
    };
    // bisheriges App-Passwort beim erneuten Verbinden widerrufen
    if (existing) await this.revoke(userId);
    await this.db.nextcloudLink.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    this.reset(userId);
    return { done: true };
  }

  private async revoke(userId: string) {
    const l = await this.link(userId);
    await l?.client.revokeAppPassword().catch(() => undefined);
  }

  async saveSettings(userId: string, input: z.input<typeof nextcloudSettingsSchema>): Promise<NextcloudSettings> {
    const parsed = nextcloudSettingsSchema.parse(input);
    const folder = `/${parsed.folder.split('/').map((s) => s.trim()).filter(Boolean).join('/')}`;
    if (folder === '/') throw badRequest('Bitte einen Zielordner angeben');
    const row = await this.db.nextcloudLink.findUnique({ where: { userId }, select: { settings: true } });
    if (!row) throw notFound('Keine Nextcloud verbunden');
    const settings: NextcloudSettings = { ...parsed, folder, pim: parsed.pim ?? this.parseSettings(row.settings).pim };
    await this.db.nextcloudLink.update({ where: { userId }, data: { settings: JSON.stringify(settings) } });
    return settings;
  }

  /** Kalender-/Kontakt-Einstellungen teilweise ändern */
  async savePim(userId: string, patch: Partial<PimSettings>): Promise<PimSettings> {
    const row = await this.db.nextcloudLink.findUnique({ where: { userId }, select: { settings: true } });
    if (!row) throw badRequest('Keine Nextcloud verbunden');
    const settings = this.parseSettings(row.settings);
    const pim = pimSettingsSchema.parse({ ...settings.pim, ...patch });
    await this.db.nextcloudLink.update({ where: { userId }, data: { settings: JSON.stringify({ ...settings, pim }) } });
    return pim;
  }

  async disconnect(userId: string) {
    await this.revoke(userId);
    await this.db.nextcloudLink.deleteMany({ where: { userId } });
    this.reset(userId);
  }

  /* ------------------------------ Freigeben ------------------------------ */

  /**
   * Uploads in die Nextcloud laden und öffentlich freigeben. Bei einem Fehler werden bereits
   * hochgeladene Dateien wieder entfernt. `rollback` entfernt alle Dateien dieses Aufrufs
   * (z.B. wenn danach der Mailversand scheitert).
   */
  async shareUploads(
    userId: string,
    uploadIds: string[],
    override: Partial<CloudShareSettings> = {},
  ): Promise<{ links: CloudLink[]; rollback: () => Promise<void> }> {
    const l = await this.link(userId);
    if (!l) throw badRequest('Keine Nextcloud verbunden – große Anhänge können nicht als Link versendet werden');
    const share = applyPolicy(cloudShareSchema.parse({ ...l.settings.share, ...override }), await this.policy(userId, l.client));

    const uploaded: string[] = [];
    const rollback = async () => {
      for (const p of uploaded.splice(0)) await l.client.remove(p).catch(() => undefined);
    };
    const links: CloudLink[] = [];
    try {
      const folder = `${l.settings.folder}/${inDays(0)}`;
      await l.client.ensureFolder(folder);
      for (const id of uploadIds) {
        const u = await this.uploads.stream(userId, id);
        const target = await this.freeName(l.client, folder, u.filename);
        try {
          await l.client.upload(target, u.stream, u.size, u.contentType);
        } finally {
          u.stream.destroy();
        }
        uploaded.push(target);
        links.push((await this.createLink(l.client, share, target, u.size)).link);
      }
    } catch (err) {
      await rollback();
      throw err instanceof HttpError ? err : new NextcloudError((err as Error).message);
    }
    return { links, rollback };
  }

  /**
   * Dateien, die schon in der Nextcloud liegen, direkt freigeben (ohne Kopie).
   * `rollback` entfernt nur die angelegten Freigaben, nicht die Dateien.
   */
  async shareFiles(
    userId: string,
    paths: string[],
    override: Partial<CloudShareSettings> = {},
  ): Promise<{ links: CloudLink[]; rollback: () => Promise<void> }> {
    const l = await this.requireLink(userId);
    const share = applyPolicy(cloudShareSchema.parse({ ...l.settings.share, ...override }), await this.policy(userId, l.client));
    const created: string[] = [];
    const rollback = async () => {
      for (const id of created.splice(0)) await l.client.deleteShare(id).catch(() => undefined);
    };
    const links: CloudLink[] = [];
    try {
      for (const p of paths) {
        const file = await this.stat(l.client, l.creds.userId, normalizePath(p));
        if (file.isDir) throw badRequest(`„${file.name}“ ist ein Ordner`);
        const r = await this.createLink(l.client, share, file.path, file.size);
        created.push(r.shareId);
        links.push(r.link);
      }
    } catch (err) {
      await rollback();
      throw err instanceof HttpError ? err : new NextcloudError((err as Error).message);
    }
    return { links, rollback };
  }

  private async createLink(client: NextcloudClient, share: CloudShareSettings, target: string, size: number) {
    const password = share.password === 'generate' ? generateSharePassword() : undefined;
    const created = await client.createShare(target, {
      permissions: share.permission === 'edit' ? 3 : 1,
      password,
      expireDate: share.expireDays ? inDays(share.expireDays) : undefined,
      note: share.note || undefined,
      hideDownload: share.hideDownload,
    });
    const link: CloudLink = { filename: path.posix.basename(target), size, url: created.url, expiration: created.expiration, password: password ?? null };
    return { link, shareId: created.id };
  }

  /* ------------------------------ Dateiauswahl ------------------------------ */

  private async propfind(client: NextcloudClient, ncUser: string, p: string, depth: '0' | '1'): Promise<NextcloudFileDTO[]> {
    const res = await client.request('PROPFIND', client.filesPath(p), {
      headers: { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getcontenttype/><d:getlastmodified/></d:prop></d:propfind>',
    });
    if (res.status === 404) throw notFound('Ordner oder Datei nicht gefunden');
    if (res.status !== 207) throw davError(res, 'Ordner konnte nicht gelesen werden');
    // Segmentweise dekodieren, damit z.B. "A%26B.pdf" zu "A&B.pdf" wird
    const segments = (href: string) => {
      const p = href.startsWith('http') ? new URL(href).pathname : href;
      return p.split('/').filter(Boolean).map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      });
    };
    const prefix = [...new URL(client.baseUrl).pathname.split('/').filter(Boolean), 'remote.php', 'dav', 'files', ncUser];
    const out: NextcloudFileDTO[] = [];
    for (const r of parseMultistatus(res.body.toString('utf8'))) {
      const segs = segments(r.rawHref);
      if (prefix.some((s, i) => segs[i] !== s)) continue;
      const rel = `/${segs.slice(prefix.length).join('/')}`;
      const rt = r.props.resourcetype;
      const isDir = typeof rt === 'object' && rt !== null && 'collection' in rt;
      const modified = Date.parse(davText(r.props.getlastmodified));
      out.push({
        path: rel,
        name: path.posix.basename(rel) || '/',
        isDir,
        size: isDir ? 0 : Number(davText(r.props.getcontentlength)) || 0,
        contentType: isDir ? '' : davText(r.props.getcontenttype) || 'application/octet-stream',
        modified: Number.isFinite(modified) ? new Date(modified).toISOString() : '',
      });
    }
    return out;
  }

  private async stat(client: NextcloudClient, ncUser: string, p: string): Promise<NextcloudFileDTO> {
    const [file] = await this.propfind(client, ncUser, p, '0');
    if (!file) throw notFound('Datei nicht gefunden');
    return file;
  }

  /** Inhalt eines Ordners: Unterordner zuerst, dann Dateien, jeweils nach Name */
  async listFiles(userId: string, dir: string): Promise<NextcloudFileDTO[]> {
    const l = await this.requireLink(userId);
    const p = normalizePath(dir);
    const items = await this.propfind(l.client, l.creds.userId, p, '1');
    return items
      .filter((f) => f.path !== p)
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  }

  /** Größe/Name einer Datei (für Entwurfs-Platzhalter) */
  async fileInfo(userId: string, file: string): Promise<NextcloudFileDTO> {
    const l = await this.requireLink(userId);
    return this.stat(l.client, l.creds.userId, normalizePath(file));
  }

  /** Datei aus der Nextcloud in den Upload-Speicher laden (für einen normalen Anhang) */
  async importFile(userId: string, file: string): Promise<UploadDTO> {
    const l = await this.requireLink(userId);
    const info = await this.stat(l.client, l.creds.userId, normalizePath(file));
    if (info.isDir) throw badRequest(`„${info.name}“ ist ein Ordner`);
    if (info.size > config.maxUploadMb * 1024 * 1024) {
      throw new HttpError(413, `Die Datei ist zu groß für einen Anhang (max. ${config.maxUploadMb} MB) – bitte als Link senden`);
    }
    const dl = await l.client.download(info.path);
    try {
      return await this.uploads.save(userId, info.name, info.contentType || dl.contentType, dl.stream);
    } finally {
      dl.stream.destroy();
    }
  }

  /* ------------------------------ Anhänge speichern ------------------------------ */

  /**
   * Dateien (Anhänge einer empfangenen Mail) in einem vorhandenen Ordner ablegen. Vorhandene Dateien
   * bleiben erhalten; schlägt eine Datei fehl, werden die bereits gespeicherten wieder entfernt.
   */
  async saveFiles(
    userId: string,
    folder: string,
    files: { filename: string; contentType: string; content: Buffer }[],
  ): Promise<SavedAttachmentsDTO> {
    const l = await this.requireLink(userId);
    const dir = normalizePath(folder);
    if (!(await this.stat(l.client, l.creds.userId, dir)).isDir) throw badRequest('Das Ziel ist kein Ordner');
    const saved: SavedAttachmentsDTO['files'] = [];
    try {
      for (const f of files) {
        const target = await this.freeName(l.client, dir === '/' ? '' : dir, f.filename);
        await l.client.upload(target, f.content, f.content.length, f.contentType);
        saved.push({ name: path.posix.basename(target), path: target });
      }
    } catch (err) {
      for (const s of saved) await l.client.remove(s.path).catch(() => undefined);
      throw err instanceof HttpError ? err : new NextcloudError((err as Error).message);
    }
    return { folder: dir, files: saved };
  }

  /** Dateiname, der im Ordner noch nicht existiert: "datei.zip", "datei (2).zip", … */
  private async freeName(client: NextcloudClient, folder: string, filename: string): Promise<string> {
    const safe = filename.replace(/[/\\]/g, '_').trim() || 'anhang';
    const ext = path.posix.extname(safe);
    const stem = safe.slice(0, safe.length - ext.length);
    for (let i = 1; i < 100; i++) {
      const candidate = `${folder}/${i === 1 ? safe : `${stem} (${i})${ext}`}`;
      if (!(await client.exists(candidate))) return candidate;
    }
    return `${folder}/${stem}-${newId()}${ext}`;
  }
}
