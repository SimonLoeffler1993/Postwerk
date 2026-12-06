import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accountInputSchema, identityInputSchema, type AccountInput } from '@postwerk/shared';
import { authGuard, requireUser, type AppContext } from '../context.js';
import { parse } from '../lib/validate.js';
import { badRequest, mailServerError } from '../lib/errors.js';
import { createProvider } from '../mail/manager.js';
import { autoconfigure } from '../mail/autoconfig.js';
import type { AccountRecord, AccountSecrets } from '../mail/provider.js';

export default async function accountRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  app.addHook('preHandler', authGuard);

  const verify = async (userId: string, input: AccountInput, secrets: AccountSecrets) => {
    if (!secrets.password) throw badRequest('Passwort bzw. Token fehlt');
    const record: AccountRecord = {
      id: 'test',
      userId,
      name: input.name,
      email: input.email,
      protocol: input.protocol,
      config: input.config,
      color: '',
      sortOrder: 0,
    };
    const provider = createProvider(record, secrets, app.log);
    try {
      await provider.verify();
      await provider.listMailboxes();
    } catch (err) {
      throw mailServerError(err);
    } finally {
      await provider.close().catch(() => undefined);
    }
  };

  app.get('/api/accounts', async (req) => ctx.accounts.list(requireUser(req).id));

  app.post('/api/accounts/autoconfig', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { email } = parse(z.object({ email: z.string().email() }), req.body);
    return autoconfigure(email);
  });

  /** Verbindung testen, ohne zu speichern. Mit accountId werden gespeicherte Passwörter verwendet. */
  app.post<{ Querystring: { accountId?: string } }>('/api/accounts/test', async (req) => {
    const user = requireUser(req);
    const input = parse(accountInputSchema, req.body);
    if (req.query.accountId) ctx.accounts.getRecord(user.id, req.query.accountId);
    await verify(user.id, input, ctx.accounts.mergeSecrets(req.query.accountId ?? null, input));
    return { ok: true };
  });

  app.post<{ Querystring: { skipVerify?: string } }>('/api/accounts', async (req) => {
    const user = requireUser(req);
    const input = parse(accountInputSchema, req.body);
    const secrets = ctx.accounts.mergeSecrets(null, input);
    if (req.query.skipVerify !== '1') await verify(user.id, input, secrets);
    const account = ctx.accounts.create(user.id, input, secrets);
    if (ctx.hub.count(user.id) || ctx.push.hasSubscriptions(user.id)) ctx.manager.ensureWatchers(user.id);
    ctx.hub.send(user.id, { type: 'accounts.changed' });
    return account;
  });

  app.put<{ Params: { id: string }; Querystring: { skipVerify?: string } }>('/api/accounts/:id', async (req) => {
    const user = requireUser(req);
    const input = parse(accountInputSchema, req.body);
    ctx.accounts.getRecord(user.id, req.params.id);
    const secrets = ctx.accounts.mergeSecrets(req.params.id, input);
    if (req.query.skipVerify !== '1') await verify(user.id, input, secrets);
    const account = ctx.accounts.update(user.id, req.params.id, input, secrets);
    await ctx.manager.invalidate(req.params.id);
    ctx.hub.send(user.id, { type: 'accounts.changed' });
    return account;
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id', async (req) => {
    const user = requireUser(req);
    ctx.accounts.getRecord(user.id, req.params.id);
    ctx.manager.stopWatcher(req.params.id);
    await ctx.manager.invalidate(req.params.id);
    ctx.accounts.delete(user.id, req.params.id);
    ctx.hub.send(user.id, { type: 'accounts.changed' });
    return { ok: true };
  });

  app.put('/api/accounts/order', async (req) => {
    const user = requireUser(req);
    const { ids } = parse(z.object({ ids: z.array(z.string()) }), req.body);
    ctx.accounts.reorder(user.id, ids);
    return ctx.accounts.list(user.id);
  });

  app.patch<{ Params: { id: string } }>('/api/accounts/:id/color', async (req) => {
    const user = requireUser(req);
    const { color } = parse(z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }), req.body);
    ctx.accounts.getRecord(user.id, req.params.id);
    ctx.db.run('UPDATE accounts SET color = ? WHERE id = ?', color, req.params.id);
    return ctx.accounts.getDTO(user.id, req.params.id);
  });

  /* ---------------------------- Identitäten ---------------------------- */

  app.post<{ Params: { id: string } }>('/api/accounts/:id/identities', async (req) => {
    const user = requireUser(req);
    return ctx.accounts.saveIdentity(user.id, req.params.id, null, parse(identityInputSchema, req.body));
  });

  app.put<{ Params: { id: string; iid: string } }>('/api/accounts/:id/identities/:iid', async (req) => {
    const user = requireUser(req);
    return ctx.accounts.saveIdentity(user.id, req.params.id, req.params.iid, parse(identityInputSchema, req.body));
  });

  app.delete<{ Params: { id: string; iid: string } }>('/api/accounts/:id/identities/:iid', async (req) => {
    const user = requireUser(req);
    ctx.accounts.deleteIdentity(user.id, req.params.id, req.params.iid);
    return { ok: true };
  });
}
