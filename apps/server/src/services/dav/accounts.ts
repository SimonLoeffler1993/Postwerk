import type { DavAccountDTO, DavAccountInput, DavAccountUpdate } from '@postwerk/shared';
import { davAccountInputSchema, davAccountUpdateSchema } from '@postwerk/shared';
import type { Db } from '../../db/index.js';
import type { SecretBox } from '../../lib/crypto.js';
import { newId } from '../../lib/crypto.js';
import { notFound } from '../../lib/errors.js';
import { discover, type DavLogin } from './discovery.js';

type Row = {
  id: string;
  userId: string;
  name: string;
  serverUrl: string;
  username: string;
  secret: string;
  allowSelfSigned: boolean;
  calendarHome: string | null;
  addressbookHome: string | null;
};

/** Konto mit entschlüsseltem Passwort (nur serverseitig) */
export interface DavAccount extends Row {
  password: string;
}

export const davLabel = (name: string) => `CalDAV/CardDAV (${name})`;

/** Fremde CalDAV-/CardDAV-Konten der Benutzer */
export class DavAccountService {
  private resetListeners: ((userId: string) => void)[] = [];

  constructor(
    private db: Db,
    private box: SecretBox,
  ) {}

  /** Benachrichtigung bei Änderungen (Zwischenspeicher von Kalender/Kontakten leeren) */
  onReset(fn: (userId: string) => void) {
    this.resetListeners.push(fn);
  }

  private reset(userId: string) {
    for (const fn of this.resetListeners) fn(userId);
  }

  private toDTO(r: Row): DavAccountDTO {
    return {
      id: r.id,
      name: r.name,
      serverUrl: r.serverUrl,
      username: r.username,
      allowSelfSigned: r.allowSelfSigned,
      hasCalendars: !!r.calendarHome,
      hasContacts: !!r.addressbookHome,
    };
  }

  /** Konten mit Zugangsdaten (für die Kalender-/Kontaktquellen) */
  async accounts(userId: string): Promise<DavAccount[]> {
    const rows = await this.db.davAccount.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => ({ ...r, password: this.box.decryptJson<{ password: string }>(r.secret).password }));
  }

  async list(userId: string): Promise<DavAccountDTO[]> {
    const rows = await this.db.davAccount.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => this.toDTO(r));
  }

  private async row(userId: string, id: string) {
    const r = await this.db.davAccount.findFirst({ where: { id, userId } });
    if (!r) throw notFound('Konto nicht gefunden');
    return r;
  }

  /** Legt das Konto erst an, wenn die Discovery Kalender oder Adressbücher findet */
  async create(userId: string, input: DavAccountInput): Promise<DavAccountDTO> {
    const v = davAccountInputSchema.parse(input);
    const login: DavLogin = { username: v.username, password: v.password, allowSelfSigned: v.allowSelfSigned, label: davLabel(v.name) };
    const homes = await discover(v.serverUrl, login);
    const row = await this.db.davAccount.create({
      data: {
        id: newId(),
        userId,
        name: v.name,
        serverUrl: v.serverUrl,
        username: v.username,
        secret: this.box.encryptJson({ password: v.password }),
        allowSelfSigned: v.allowSelfSigned,
        calendarHome: homes.calendarHome,
        addressbookHome: homes.addressbookHome,
      },
    });
    this.reset(userId);
    return this.toDTO(row);
  }

  /** Ändern; Verbindungsdaten werden dabei neu geprüft */
  async update(userId: string, id: string, input: DavAccountUpdate): Promise<DavAccountDTO> {
    const cur = await this.row(userId, id);
    const v = davAccountUpdateSchema.parse(input);
    const password = v.password || this.box.decryptJson<{ password: string }>(cur.secret).password;
    const homes = await discover(v.serverUrl, { username: v.username, password, allowSelfSigned: v.allowSelfSigned, label: davLabel(v.name) });
    const row = await this.db.davAccount.update({
      where: { id: cur.id },
      data: {
        name: v.name,
        serverUrl: v.serverUrl,
        username: v.username,
        secret: this.box.encryptJson({ password }),
        allowSelfSigned: v.allowSelfSigned,
        calendarHome: homes.calendarHome,
        addressbookHome: homes.addressbookHome,
      },
    });
    this.reset(userId);
    return this.toDTO(row);
  }

  /** Sammlungen erneut suchen (z.B. nachdem am Server CardDAV aktiviert wurde) */
  async rediscover(userId: string, id: string): Promise<DavAccountDTO> {
    const cur = await this.row(userId, id);
    const { password } = this.box.decryptJson<{ password: string }>(cur.secret);
    const homes = await discover(cur.serverUrl, { username: cur.username, password, allowSelfSigned: cur.allowSelfSigned, label: davLabel(cur.name) });
    const row = await this.db.davAccount.update({ where: { id: cur.id }, data: { calendarHome: homes.calendarHome, addressbookHome: homes.addressbookHome } });
    this.reset(userId);
    return this.toDTO(row);
  }

  async remove(userId: string, id: string) {
    const cur = await this.row(userId, id);
    await this.db.davAccount.delete({ where: { id: cur.id } });
    this.reset(userId);
  }
}
