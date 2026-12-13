import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import type { UserDTO, RealtimeEvent } from '@postwerk/shared';
import type { Db } from './db/index.js';
import { SecretBox } from './lib/crypto.js';
import { AccountService } from './services/accounts.js';
import { GroupService } from './services/groups.js';
import { SettingsService } from './services/settings.js';
import { UserService, type SessionInfo } from './services/users.js';
import { AutoReplyService } from './services/auto-reply.js';
import { MailManager } from './mail/manager.js';
import { RealtimeHub } from './realtime/hub.js';
import { PushService } from './push/push.js';
import { config } from './config.js';
import { forbidden, unauthorized } from './lib/errors.js';
import type { AccountRecord, ProviderEvent } from './mail/provider.js';
import { formatAddress } from '@postwerk/shared';

export const SESSION_COOKIE = 'pw_session';

export interface AppContext {
  db: Db;
  box: SecretBox;
  users: UserService;
  accounts: AccountService;
  groups: GroupService;
  settings: SettingsService;
  manager: MailManager;
  hub: RealtimeHub;
  push: PushService;
  autoReply: AutoReplyService;
  log: FastifyBaseLogger;
  /** Nach geänderten Freigaben/Gruppen: Watcher abgleichen und Clients informieren */
  accessChanged(userIds: Iterable<string>): Promise<void>;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: UserDTO | null;
    session: SessionInfo | null;
  }
}

export async function createContext(db: Db, log: FastifyBaseLogger): Promise<AppContext> {
  const box = new SecretBox(config.secret);
  const users = new UserService(db);
  const accounts = new AccountService(db, box);
  const settings = new SettingsService(db);
  const hub = new RealtimeHub();
  const push = await PushService.create(db, settings, log);

  const onEvent = async (account: AccountRecord, ev: ProviderEvent) => {
    // Empfänger: Besitzer + alle Mitglieder freigegebener Gruppen
    const recipients = await accounts.usersWithAccess(account.id);
    const send = (e: RealtimeEvent) => {
      for (const uid of recipients) hub.send(uid, e);
    };
    if (ev.type === 'status') {
      send({ type: 'account.status', accountId: account.id, status: ev.status, error: ev.error });
    } else if (ev.type === 'changed') {
      send({ type: 'mailbox.changed', accountId: account.id, mailboxId: ev.mailboxId ?? null });
    } else if (ev.type === 'new') {
      send({ type: 'message.new', accountId: account.id, mailboxId: ev.mailboxId, summary: ev.summary });
      // Push pro Benutzer nur, wenn bei ihm kein Fenster sichtbar ist
      if (ev.summary && !ev.summary.seen) {
        const s = ev.summary;
        const from = s.from[0] ? s.from[0].name || formatAddress(s.from[0]) : 'Unbekannt';
        for (const uid of recipients) {
          if (hub.hasVisible(uid)) continue;
          void push.notify(uid, {
            title: from,
            body: `${s.subject || '(kein Betreff)'}${account.name ? `\n${account.name}` : ''}`,
            // Ordner-ID wie im Frontend base64url-kodiert (IMAP-Pfade können "/" enthalten)
            url: `/mail/${encodeURIComponent(account.id)}/${Buffer.from(ev.mailboxId, 'utf8').toString('base64url')}/${encodeURIComponent(s.id)}`,
            tag: s.id,
          });
        }
      }
    }
  };

  // Ereignisse der Reihe nach verteilen – die Empfängerliste wird asynchron geladen
  let events: Promise<void> = Promise.resolve();
  const manager = new MailManager(accounts, log, (account, ev) => {
    autoReply.onEvent(account, ev);
    events = events
      .then(() => onEvent(account, ev))
      .catch((err) => log.warn({ err, account: account.id }, 'Ereignis konnte nicht verteilt werden'));
  });
  const autoReply = new AutoReplyService(db, accounts, users, manager, log, async (accountId) => {
    for (const uid of await accounts.usersWithAccess(accountId)) hub.send(uid, { type: 'accounts.changed' });
  });
  const groups = new GroupService(db);
  const accessChanged = async (userIds: Iterable<string>) => {
    for (const uid of new Set(userIds)) {
      await manager.syncUser(uid, hub.count(uid) > 0 || (await push.hasSubscriptions(uid)));
      hub.send(uid, { type: 'accounts.changed' });
    }
  };
  return { db, box, users, accounts, groups, settings, manager, hub, push, autoReply, log, accessChanged };
}

/* --------------------------- Guards --------------------------- */

export function requireUser(req: FastifyRequest): UserDTO {
  if (!req.user) throw unauthorized();
  return req.user;
}

export async function authGuard(req: FastifyRequest, _reply: FastifyReply) {
  requireUser(req);
}

export async function adminGuard(req: FastifyRequest, _reply: FastifyReply) {
  const u = requireUser(req);
  if (!u.isAdmin) throw forbidden();
}

export async function allowRegistration(ctx: AppContext): Promise<boolean> {
  return (await ctx.settings.get<boolean>('allowRegistration')) ?? config.allowRegistrationDefault;
}
