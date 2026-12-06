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
    const owned = ctx.db.all<{ id: string }>('SELECT id FROM accounts WHERE user_id = ?', req.params.id).map((r) => r.id);
    const affected = new Set<string>();
    for (const id of owned) {
      for (const uid of ctx.accounts.usersWithAccess(id)) affected.add(uid);
      ctx.manager.stopWatcher(id);
      await ctx.manager.invalidate(id);
    }
    ctx.manager.stopWatchers(req.params.id);
    ctx.hub.closeUser(req.params.id);
    ctx.users.delete(req.params.id);
    affected.delete(req.params.id);
    ctx.accessChanged(affected);
    return { ok: true };
  });

  /* ------------------------------ Gruppen ------------------------------ */

  app.get('/api/admin/groups', async () => ctx.groups.list());

  app.post('/api/admin/groups', async (req) => {
    const { name, memberIds } = parse(groupInputSchema, req.body);
    const group = ctx.groups.create(name, memberIds ?? []);
    return group;
  });

  app.patch<{ Params: { id: string } }>('/api/admin/groups/:id', async (req) => {
    const { name } = parse(groupInputSchema, req.body);
    const group = ctx.groups.rename(req.params.id, name);
    // Gruppenname erscheint in den Freigaben der Besitzer
    ctx.accessChanged(sharedOwners(req.params.id));
    return group;
  });

  app.put<{ Params: { id: string } }>('/api/admin/groups/:id/members', async (req) => {
    const { memberIds } = parse(groupMembersSchema, req.body);
    const affected = ctx.groups.setMembers(req.params.id, memberIds);
    ctx.accessChanged(affected);
    return ctx.groups.get(req.params.id);
  });

  app.delete<{ Params: { id: string } }>('/api/admin/groups/:id', async (req) => {
    const owners = sharedOwners(req.params.id);
    const members = ctx.groups.delete(req.params.id);
    ctx.accessChanged([...members, ...owners]);
    return { ok: true };
  });

  /** Besitzer der an eine Gruppe freigegebenen Postfächer */
  const sharedOwners = (groupId: string) =>
    ctx.db
      .all<{ user_id: string }>(
        'SELECT DISTINCT a.user_id FROM account_shares s JOIN accounts a ON a.id = s.account_id WHERE s.group_id = ?',
        groupId,
      )
      .map((r) => r.user_id);

  app.get('/api/admin/settings', async () => ({ allowRegistration: allowRegistration(ctx) }));

  app.put('/api/admin/settings', async (req) => {
    const data = parse(z.object({ allowRegistration: z.boolean() }), req.body);
    ctx.settings.set('allowRegistration', data.allowRegistration);
    return { allowRegistration: allowRegistration(ctx) };
  });
}
