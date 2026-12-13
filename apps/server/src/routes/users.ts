import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createUserSchema, groupInputSchema, groupMembersSchema, updateUserSchema } from '@postwerk/shared';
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
    // Postfächer des Benutzers verschwinden mit – auch für Mitglieder freigegebener Gruppen
    const owned = await ctx.db.account.findMany({ where: { userId: req.params.id }, select: { id: true } });
    const affected = new Set<string>();
    for (const { id } of owned) {
      for (const uid of await ctx.accounts.usersWithAccess(id)) affected.add(uid);
      ctx.manager.stopWatcher(id);
      await ctx.manager.invalidate(id);
    }
    await ctx.manager.stopWatchers(req.params.id);
    ctx.hub.closeUser(req.params.id);
    await ctx.users.delete(req.params.id);
    await ctx.autoReply.refresh();
    affected.delete(req.params.id);
    await ctx.accessChanged(affected);
    return { ok: true };
  });

  /* ------------------------------ Gruppen ------------------------------ */

  app.get('/api/admin/groups', async () => ctx.groups.list());

  app.post('/api/admin/groups', async (req) => {
    const { name, memberIds } = parse(groupInputSchema, req.body);
    return ctx.groups.create(name, memberIds ?? []);
  });

  app.patch<{ Params: { id: string } }>('/api/admin/groups/:id', async (req) => {
    const { name } = parse(groupInputSchema, req.body);
    const group = await ctx.groups.rename(req.params.id, name);
    // Gruppenname erscheint in den Freigaben der Besitzer
    await ctx.accessChanged(await sharedOwners(req.params.id));
    return group;
  });

  app.put<{ Params: { id: string } }>('/api/admin/groups/:id/members', async (req) => {
    const { memberIds } = parse(groupMembersSchema, req.body);
    const affected = await ctx.groups.setMembers(req.params.id, memberIds);
    await ctx.accessChanged(affected);
    return ctx.groups.get(req.params.id);
  });

  app.delete<{ Params: { id: string } }>('/api/admin/groups/:id', async (req) => {
    const owners = await sharedOwners(req.params.id);
    const members = await ctx.groups.delete(req.params.id);
    await ctx.accessChanged([...members, ...owners]);
    return { ok: true };
  });

  /** Besitzer der an eine Gruppe freigegebenen Postfächer */
  const sharedOwners = async (groupId: string) => {
    const rows = await ctx.db.account.findMany({
      where: { shares: { some: { groupId } } },
      distinct: ['userId'],
      select: { userId: true },
    });
    return rows.map((r) => r.userId);
  };

  app.get('/api/admin/settings', async () => ({ allowRegistration: await allowRegistration(ctx) }));

  app.put('/api/admin/settings', async (req) => {
    const data = parse(z.object({ allowRegistration: z.boolean() }), req.body);
    await ctx.settings.set('allowRegistration', data.allowRegistration);
    return { allowRegistration: await allowRegistration(ctx) };
  });
}
