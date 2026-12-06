import * as webpush from 'web-push';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { config } from '../config.js';
import type { SettingsService } from '../services/settings.js';

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

interface SubRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export class PushService {
  readonly publicKey: string;

  constructor(
    private db: Db,
    settings: SettingsService,
    private log: FastifyBaseLogger,
  ) {
    let keys = settings.get<{ publicKey: string; privateKey: string }>('vapid');
    if (!keys) {
      keys = webpush.generateVAPIDKeys();
      settings.set('vapid', keys);
    }
    this.publicKey = keys.publicKey;
    const subject =
      process.env.VAPID_SUBJECT ||
      (config.publicUrl.startsWith('https://') ? config.publicUrl : 'mailto:postmaster@postwerk.invalid');
    webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  }

  subscribe(userId: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }) {
    this.db.run(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
      newId(),
      userId,
      sub.endpoint,
      sub.keys.p256dh,
      sub.keys.auth,
    );
  }

  unsubscribe(userId: string, endpoint: string) {
    this.db.run('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', userId, endpoint);
  }

  hasSubscriptions(userId: string): boolean {
    return !!this.db.get('SELECT 1 FROM push_subscriptions WHERE user_id = ? LIMIT 1', userId);
  }

  usersWithSubscriptions(): string[] {
    return this.db.all<{ user_id: string }>('SELECT DISTINCT user_id FROM push_subscriptions').map((r) => r.user_id);
  }

  async notify(userId: string, payload: PushPayload): Promise<number> {
    const subs = this.db.all<SubRow>('SELECT * FROM push_subscriptions WHERE user_id = ?', userId);
    let sent = 0;
    await Promise.all(
      subs.map(async (s) => {
        try {
          await webpush.sendNotification(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            JSON.stringify(payload),
            { TTL: 60 * 60, urgency: 'normal', topic: payload.tag?.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) },
          );
          sent++;
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) {
            this.db.run('DELETE FROM push_subscriptions WHERE id = ?', s.id);
          } else {
            this.log.warn({ err: (err as Error).message, status }, 'Push fehlgeschlagen');
          }
        }
      }),
    );
    return sent;
  }
}
