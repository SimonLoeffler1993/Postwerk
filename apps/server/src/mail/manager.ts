import type { FastifyBaseLogger } from 'fastify';
import type { AccountAccess } from '@postwerk/shared';
import type { AccountService } from '../services/accounts.js';
import { ImapSmtpProvider } from './imap.js';
import { JmapProvider } from './jmap/provider.js';
import { EasProvider } from './eas/provider.js';
import { EasStore, memoryStore, type SqlLike } from './eas/store.js';
import type { AccountRecord, AccountSecrets, MailProvider, ProviderEvent } from './provider.js';

export type ManagerEventHandler = (account: AccountRecord, ev: ProviderEvent) => void;

interface Entry {
  provider: MailProvider;
  lastUsed: number;
}

interface Watcher {
  stop: () => void;
  provider: MailProvider;
  /** Benutzer, die an Ereignissen dieses Postfachs interessiert sind (online oder Push) */
  users: Set<string>;
}

const IDLE_CLOSE_MS = 10 * 60_000;

export interface CreateProviderOptions {
  /** Verbindungstest: keinen Zustand dauerhaft speichern */
  ephemeral?: boolean;
  /** Datenbank für den ActiveSync-Cache */
  db?: SqlLike;
}

export function createProvider(
  account: AccountRecord,
  secrets: AccountSecrets,
  log: FastifyBaseLogger,
  opts: CreateProviderOptions = {},
): MailProvider {
  switch (account.protocol) {
    case 'jmap':
      return new JmapProvider(account, secrets, log);
    case 'eas':
      return new EasProvider(
        account,
        secrets,
        opts.ephemeral || !opts.db ? memoryStore(account.id) : new EasStore(opts.db, account.id),
        log,
      );
    default:
      return new ImapSmtpProvider(account, secrets, log);
  }
}

/**
 * Verwaltet Verbindungen pro Postfach: eine Befehls-Verbindung (bei Inaktivität geschlossen)
 * und optional einen Watcher (IDLE/Push), solange der Benutzer online ist oder Push abonniert hat.
 */
export class MailManager {
  private entries = new Map<string, Entry>();
  private watchers = new Map<string, Watcher>();
  private sweepTimer: NodeJS.Timeout;

  constructor(
    private accounts: AccountService,
    private log: FastifyBaseLogger,
    private onEvent: ManagerEventHandler,
  ) {
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    this.sweepTimer.unref();
  }

  /**
   * Provider für ein Postfach, auf das der Benutzer Zugriff hat (prüft das Recht).
   * Die Verbindung wird pro Postfach geteilt – auch bei Team-Postfächern.
   */
  get(userId: string, accountId: string, need: AccountAccess = 'read'): MailProvider {
    const record = this.accounts.getRecord(userId, accountId, need);
    let entry = this.entries.get(accountId);
    if (!entry) {
      entry = { provider: createProvider(record, this.accounts.getSecrets(accountId), this.log, { db: this.accounts.db }), lastUsed: Date.now() };
      this.entries.set(accountId, entry);
    }
    entry.lastUsed = Date.now();
    return entry.provider;
  }

  /** Nach Änderung oder Löschung eines Postfachs: Verbindungen neu aufbauen */
  async invalidate(accountId: string) {
    const entry = this.entries.get(accountId);
    this.entries.delete(accountId);
    await entry?.provider.close().catch(() => undefined);
    const w = this.watchers.get(accountId);
    if (w) {
      this.stopWatcher(accountId);
      for (const userId of w.users) this.ensureWatchers(userId);
    }
  }

  /** Benutzer ist online bzw. hat Push: Watcher für alle erreichbaren Postfächer sicherstellen */
  ensureWatchers(userId: string) {
    this.syncUser(userId, true);
  }

  /**
   * Watcher-Zuordnung eines Benutzers abgleichen (z.B. nach geänderten Freigaben).
   * interested=false: Benutzer aus allen Watchern austragen.
   */
  syncUser(userId: string, interested: boolean) {
    const reachable = interested ? this.accounts.listRecords(userId) : [];
    const ids = new Set(reachable.map((a) => a.id));
    // nicht mehr erreichbare Postfächer: austragen, leere Watcher stoppen
    for (const [id, w] of this.watchers) {
      if (w.users.has(userId) && !ids.has(id)) {
        w.users.delete(userId);
        if (!w.users.size) this.stopWatcher(id);
      }
    }
    for (const account of reachable) {
      const existing = this.watchers.get(account.id);
      if (existing) {
        existing.users.add(userId);
        continue;
      }
      try {
        const provider = createProvider(account, this.accounts.getSecrets(account.id), this.log, { db: this.accounts.db });
        const stop = provider.watch((ev) => this.onEvent(account, ev));
        this.watchers.set(account.id, { stop, provider, users: new Set([userId]) });
      } catch (err) {
        this.log.warn({ err, account: account.id }, 'Watcher konnte nicht gestartet werden');
      }
    }
  }

  stopWatcher(accountId: string) {
    const w = this.watchers.get(accountId);
    if (!w) return;
    this.watchers.delete(accountId);
    try {
      w.stop();
    } catch {
      /* egal */
    }
    void w.provider.close().catch(() => undefined);
  }

  /** Benutzer offline (und ohne Push): aus allen Watchern austragen */
  stopWatchers(userId: string) {
    this.syncUser(userId, false);
  }

  private sweep() {
    const now = Date.now();
    for (const [id, e] of this.entries) {
      if (now - e.lastUsed > IDLE_CLOSE_MS) {
        this.entries.delete(id);
        void e.provider.close().catch(() => undefined);
      }
    }
  }

  async shutdown() {
    clearInterval(this.sweepTimer);
    for (const id of [...this.watchers.keys()]) this.stopWatcher(id);
    await Promise.all([...this.entries.values()].map((e) => e.provider.close().catch(() => undefined)));
    this.entries.clear();
  }
}
