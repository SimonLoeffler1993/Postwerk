import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createUserSchema, updateUserSchema } from '@postwerk/shared';
import { adminGuard, allowRegistration, requireUser, type AppContext } from '../context.js';
import { badRequest } from '../lib/errors.js';
import { parse } from '../lib/validate.js';

export default async function userRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  app.addHook('preHandler', adminGuard);

  app.get('/api/users', async () => ctx.users.list());

  app.post('/api/users', async (req) => ctx.users.create(parse(createUserSchema, req.body)));

  app.patch<{ Params: { id: string } }>('/api/users/:id', async (req) => {
    const data = parse(updateUserSchema, req.body);
    const updated = await ctx.users.update(req.params.id, data);
    if (data.password) ctx.hub.closeUser(req.params.id);
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/users/:id', async (req) => {
    if (req.params.id === requireUser(req).id) throw badRequest('Das eigene Konto kann nicht gelöscht werden');
    ctx.manager.stopWatchers(req.params.id);
    ctx.hub.closeUser(req.params.id);
    ctx.users.delete(req.params.id);
    return { ok: true };
  });

  app.get('/api/admin/settings', async () => ({ allowRegistration: allowRegistration(ctx) }));

  app.put('/api/admin/settings', async (req) => {
    const data = parse(z.object({ allowRegistration: z.boolean() }), req.body);
    ctx.settings.set('allowRegistration', data.allowRegistration);
    return { allowRegistration: allowRegistration(ctx) };
  });
}
