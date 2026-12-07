import type { FastifyInstance } from 'fastify';
import { pushSubscriptionSchema, type PushConfigDTO } from '@postwerk/shared';
import { z } from 'zod';
import { authGuard, requireUser, type AppContext } from '../context.js';
import { parse } from '../lib/validate.js';
import { badRequest } from '../lib/errors.js';
import { fetchImage } from '../lib/imageProxy.js';
import type { UploadStore } from '../services/uploads.js';
import type { NextcloudService } from '../services/nextcloud/index.js';
import { config } from '../config.js';

/** Uploads, Push-Abos und Bild-Proxy */
export default async function miscRoutes(
  app: FastifyInstance,
  { ctx, uploads, nextcloud }: { ctx: AppContext; uploads: UploadStore; nextcloud: NextcloudService },
) {
  app.addHook('preHandler', authGuard);

  /* ------------------------------ Uploads ------------------------------ */

  app.post('/api/uploads', async (req) => {
    const user = requireUser(req);
    // Mit verbundener Nextcloud dürfen Anhänge größer sein – sie werden dann als Link versendet
    const maxMb = (await nextcloud.isConnected(user.id)) ? Math.max(config.maxCloudUploadMb, config.maxUploadMb) : config.maxUploadMb;
    const file = await req.file({ limits: { fileSize: maxMb * 1024 * 1024, files: 1 } });
    if (!file) throw badRequest('Keine Datei erhalten');
    return uploads.save(user.id, file.filename, file.mimetype, file.file);
  });

  app.delete<{ Params: { id: string } }>('/api/uploads/:id', async (req) => {
    await uploads.remove(requireUser(req).id, req.params.id);
    return { ok: true };
  });

  /* -------------------------------- Push -------------------------------- */

  app.get('/api/push/config', async (): Promise<PushConfigDTO> => ({ publicKey: ctx.push.publicKey }));

  app.post('/api/push/subscribe', async (req) => {
    const user = requireUser(req);
    await ctx.push.subscribe(user.id, parse(pushSubscriptionSchema, req.body));
    await ctx.manager.ensureWatchers(user.id);
    return { ok: true };
  });

  app.post('/api/push/unsubscribe', async (req) => {
    const user = requireUser(req);
    const { endpoint } = parse(z.object({ endpoint: z.string() }), req.body);
    await ctx.push.unsubscribe(user.id, endpoint);
    return { ok: true };
  });

  app.post('/api/push/test', async (req) => {
    const user = requireUser(req);
    const sent = await ctx.push.notify(user.id, {
      title: 'Postwerk',
      body: 'Benachrichtigungen funktionieren 🎉',
      url: '/mail',
      tag: 'test',
    });
    return { sent };
  });

  /* ----------------------------- Bild-Proxy ----------------------------- */

  app.get<{ Querystring: { url?: string } }>(
    '/api/proxy/image',
    { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const url = req.query.url;
      if (!url || !/^https?:\/\//i.test(url)) throw badRequest('Ungültige URL');
      const img = await fetchImage(url);
      if (!img) {
        // transparentes 1x1-GIF als Platzhalter
        return reply
          .header('Content-Type', 'image/gif')
          .header('Cache-Control', 'private, max-age=600')
          .send(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
      }
      return reply
        .header('Content-Type', img.contentType)
        .header('Cache-Control', 'private, max-age=86400')
        .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
        .header('X-Content-Type-Options', 'nosniff')
        .send(img.body);
    },
  );
}
