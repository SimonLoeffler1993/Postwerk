import type { FastifyBaseLogger } from 'fastify';
import type { AccountService } from '../services/accounts.js';
import { ImapSmtpProvider } from './imap.js';
import { JmapProvider } from './jmap/provider.js';
import type { AccountRecord, AccountSecrets, MailProvider, ProviderEvent } from './provider.js';

export type ManagerEventHandler = (account: AccountRecord, ev: ProviderEvent) => void;

interface Entry {
  provider: MailProvider;
  lastUsed: number;
}

interface Watcher {
  stop: () => void;
  provider: MailProvider;
  userId: string;
}

const IDLE_CLOSE_MS = 10 * 60_000;

export function createProvider(account: AccountRecord, secrets: AccountSecrets, log: FastifyBaseLogger): MailProvider {
  return account.protocol === 'jmap'
    ? new JmapProvider(account, secrets, log)
    : new ImapSmtpProvider(account, secrets, log);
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

  /** Provider für ein Postfach des Benutzers (prüft Besitz) */
  get(userId: string, accountId: string): MailProvider {
    const record = this.accounts.getRecord(userId, accountId);
    let entry = this.entries.get(accountId);
    if (!entry) {
      entry = { provider: createProvider(record, this.accounts.getSecrets(accountId), this.log), lastUsed: Date.now() };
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
      this.ensureWatchers(w.userId);
    }
  }

  ensureWatchers(userId: string) {
    for (const account of this.accounts.listRecords(userId)) {
      if (this.watchers.has(account.id)) continue;
      try {
        const provider = createProvider(account, this.accounts.getSecrets(account.id), this.log);
        const stop = provider.watch((ev) => this.onEvent(account, ev));
        this.watchers.set(account.id, { stop, provider, userId });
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

  stopWatchers(userId: string) {
    for (const [id, w] of this.watchers) if (w.userId === userId) this.stopWatcher(id);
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
