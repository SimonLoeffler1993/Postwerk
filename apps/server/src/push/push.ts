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

export class PushService {
  /** VAPID-Schlüssel laden bzw. beim ersten Start erzeugen */
  static async create(db: Db, settings: SettingsService, log: FastifyBaseLogger): Promise<PushService> {
    let keys = await settings.get<{ publicKey: string; privateKey: string }>('vapid');
    if (!keys) {
      keys = webpush.generateVAPIDKeys();
      await settings.set('vapid', keys);
    }
    return new PushService(db, keys, log);
  }

  readonly publicKey: string;

  private constructor(
    private db: Db,
    keys: { publicKey: string; privateKey: string },
    private log: FastifyBaseLogger,
  ) {
    this.publicKey = keys.publicKey;
    const subject =
      process.env.VAPID_SUBJECT ||
      (config.publicUrl.startsWith('https://') ? config.publicUrl : 'mailto:postmaster@postwerk.invalid');
    webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  }

  async subscribe(userId: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }) {
    const data = { userId, p256dh: sub.keys.p256dh, auth: sub.keys.auth };
    await this.db.pushSubscription.upsert({
      where: { endpoint: sub.endpoint },
      create: { id: newId(), endpoint: sub.endpoint, ...data },
      update: data,
    });
  }

  async unsubscribe(userId: string, endpoint: string) {
    await this.db.pushSubscription.deleteMany({ where: { userId, endpoint } });
  }

  async hasSubscriptions(userId: string): Promise<boolean> {
    return !!(await this.db.pushSubscription.findFirst({ where: { userId }, select: { id: true } }));
  }

  async usersWithSubscriptions(): Promise<string[]> {
    const rows = await this.db.pushSubscription.findMany({ distinct: ['userId'], select: { userId: true } });
    return rows.map((r) => r.userId);
  }

  async notify(userId: string, payload: PushPayload): Promise<number> {
    const subs = await this.db.pushSubscription.findMany({ where: { userId } });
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
            await this.db.pushSubscription.deleteMany({ where: { id: s.id } });
          } else {
            this.log.warn({ err: (err as Error).message, status }, 'Push fehlgeschlagen');
          }
        }
      }),
    );
    return sent;
  }
}
