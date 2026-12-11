import { DEFAULT_PIM_SETTINGS, pimSettingsSchema, type PimSettings, type PimStatusDTO } from '@postwerk/shared';
import type { Db } from '../../db/index.js';
import { DavClient, NC_SOURCE } from '../nextcloud/dav.js';
import type { NextcloudService } from '../nextcloud/index.js';
import { davLabel, type DavAccountService } from './accounts.js';
import { davTransport } from './discovery.js';

/** Eine Quelle für Kalender und/oder Kontakte */
export interface DavSource {
  /** 'nc' für die Nextcloud, sonst die ID des DAV-Kontos */
  key: string;
  /** Anzeigename (CalendarDTO.source / AddressbookDTO.source) */
  name: string;
  /** CalDAV-Zugriff, null = kein CalDAV */
  cal: DavClient | null;
  /** CardDAV-Zugriff, null = kein CardDAV */
  card: DavClient | null;
}

/**
 * Alle Kalender-/Kontaktquellen eines Benutzers: die verbundene Nextcloud (automatisch, ohne
 * weitere Einrichtung) und beliebig viele fremde CalDAV-/CardDAV-Konten.
 */
export class PimSources {
  constructor(
    private db: Db,
    private nextcloud: NextcloudService,
    private accounts: DavAccountService,
  ) {}

  async sources(userId: string): Promise<DavSource[]> {
    const out: DavSource[] = [];
    const link = await this.nextcloud.link(userId);
    if (link) {
      const dav = DavClient.forNextcloud(link.client);
      out.push({ key: NC_SOURCE, name: 'Nextcloud', cal: dav, card: dav });
    }
    for (const a of await this.accounts.accounts(userId)) {
      const login = { username: a.username, password: a.password, allowSelfSigned: a.allowSelfSigned, label: davLabel(a.name) };
      // Kalender und Adressbücher können auf verschiedenen Hosts liegen (z.B. iCloud)
      const client = (home: string | null, kind: 'cal' | 'card') =>
        home
          ? new DavClient(davTransport(home, login), {
              calendarHome: kind === 'cal' ? new URL(home).pathname : null,
              addressbookHome: kind === 'card' ? new URL(home).pathname : null,
            })
          : null;
      out.push({ key: a.id, name: a.name, cal: client(a.calendarHome, 'cal'), card: client(a.addressbookHome, 'card') });
    }
    return out;
  }

  async source(userId: string, key: string): Promise<DavSource | undefined> {
    return (await this.sources(userId)).find((s) => s.key === key);
  }

  /** Gibt es Adressbücher? (Empfängervorschläge, „Kontakt anzeigen“) */
  async hasContacts(userId: string): Promise<boolean> {
    if (await this.nextcloud.isConnected(userId)) return true;
    return (await this.db.davAccount.count({ where: { userId, addressbookHome: { not: null } } })) > 0;
  }

  /** Einstellungen; bisher bei der Nextcloud gespeicherte werden übernommen */
  async settings(userId: string): Promise<PimSettings> {
    const row = await this.db.user.findUnique({ where: { id: userId }, select: { pimSettings: true } });
    const own = JSON.parse(row?.pimSettings || '{}') as Partial<PimSettings>;
    if (Object.keys(own).length) return { ...DEFAULT_PIM_SETTINGS, ...own };
    const link = await this.nextcloud.link(userId);
    return { ...DEFAULT_PIM_SETTINGS, ...link?.settings.pim };
  }

  async saveSettings(userId: string, patch: Partial<PimSettings>): Promise<PimSettings> {
    const pim = pimSettingsSchema.parse({ ...(await this.settings(userId)), ...patch });
    await this.db.user.update({ where: { id: userId }, data: { pimSettings: JSON.stringify(pim) } });
    return pim;
  }

  async status(userId: string): Promise<PimStatusDTO> {
    const [nextcloud, accounts, settings] = await Promise.all([this.nextcloud.isConnected(userId), this.accounts.list(userId), this.settings(userId)]);
    return {
      available: nextcloud || accounts.length > 0,
      calendars: nextcloud || accounts.some((a) => a.hasCalendars),
      contacts: nextcloud || accounts.some((a) => a.hasContacts),
      nextcloud,
      accounts,
      settings,
    };
  }
}
