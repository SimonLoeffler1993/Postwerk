import type { FastifyInstance } from 'fastify';
import { nextcloudImportSchema, nextcloudLoginSchema, nextcloudSettingsSchema } from '@postwerk/shared';
import { authGuard, requireUser } from '../context.js';
import { parse } from '../lib/validate.js';
import type { NextcloudService } from '../services/nextcloud/index.js';

/** Nextcloud verbinden (Login Flow v2), Einstellungen, trennen */
export default async function nextcloudRoutes(app: FastifyInstance, { nextcloud }: { nextcloud: NextcloudService }) {
  app.addHook('preHandler', authGuard);

  app.get('/api/nextcloud', async (req) => nextcloud.status(requireUser(req).id));

  app.post('/api/nextcloud/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { serverUrl, allowSelfSigned } = parse(nextcloudLoginSchema, req.body);
    return nextcloud.startLogin(requireUser(req).id, serverUrl, allowSelfSigned);
  });

  // Der Browser fragt alle paar Sekunden nach, bis die Anmeldung abgeschlossen ist
  app.post<{ Params: { flowId: string } }>(
    '/api/nextcloud/login/:flowId/poll',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (req) => nextcloud.pollLogin(requireUser(req).id, req.params.flowId),
  );

  app.put('/api/nextcloud/settings', async (req) => {
    return nextcloud.saveSettings(requireUser(req).id, parse(nextcloudSettingsSchema, req.body));
  });

  // Dateiauswahl beim Verfassen
  app.get<{ Querystring: { path?: string } }>('/api/nextcloud/files', async (req) => {
    return nextcloud.listFiles(requireUser(req).id, req.query.path ?? '/');
  });

  app.post('/api/nextcloud/files/import', async (req) => {
    const { path } = parse(nextcloudImportSchema, req.body);
    return nextcloud.importFile(requireUser(req).id, path);
  });

  app.delete('/api/nextcloud', async (req) => {
    await nextcloud.disconnect(requireUser(req).id);
    return { ok: true };
  });
}
