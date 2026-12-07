import { randomInt } from 'node:crypto';
import path from 'node:path';
import {
  cloudShareSchema,
  DEFAULT_NEXTCLOUD_SETTINGS,
  DEFAULT_PIM_SETTINGS,
  nextcloudSettingsSchema,
  pimSettingsSchema,
  type CloudShareSettings,
  type NextcloudLoginDTO,
  type NextcloudPolicyDTO,
  type NextcloudSettings,
  type NextcloudStatusDTO,
  type PimSettings,
} from '@postwerk/shared';
import type { z } from 'zod';
import type { Db } from '../../db/index.js';
import type { SecretBox } from '../../lib/crypto.js';
import { newId } from '../../lib/crypto.js';
import { badRequest, HttpError, notFound } from '../../lib/errors.js';
import { config } from '../../config.js';
import type { UploadStore } from '../uploads.js';
import { NextcloudClient, NextcloudError, normalizeServerUrl, type NextcloudCredentials } from './client.js';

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

/** Datum in X Tagen als YYYY-MM-DD (lokale Zeit) */
function inDays(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Freigabe-Optionen an die Vorgaben des Servers anpassen (erzwungenes Passwort/Ablaufdatum) */
export function applyPolicy(share: CloudShareSettings, policy: NextcloudPolicyDTO | null): CloudShareSettings {
  if (!policy) return share;
  const out = { ...share };
  if (policy.passwordEnforced) out.password = 'generate';
  if (policy.expireEnforced) {
    const max = policy.expireMaxDays ?? 7;
    if (out.expireDays === null || out.expireDays > max) out.expireDays = max;
  }
  return out;
}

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

  private async link(userId: string) {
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
        const password = share.password === 'generate' ? generateSharePassword() : undefined;
        const created = await l.client.createShare(target, {
          permissions: share.permission === 'edit' ? 3 : 1,
          password,
          expireDate: share.expireDays ? inDays(share.expireDays) : undefined,
          note: share.note || undefined,
          hideDownload: share.hideDownload,
        });
        links.push({ filename: path.posix.basename(target), size: u.size, url: created.url, expiration: created.expiration, password: password ?? null });
      }
    } catch (err) {
      await rollback();
      throw err instanceof HttpError ? err : new NextcloudError((err as Error).message);
    }
    return { links, rollback };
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
