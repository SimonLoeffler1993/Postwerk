import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { accountColorSchema, accountInputSchema, accountOrderSchema, accountSharesSchema, autoReplyInputSchema, identityInputSchema, signatureInputSchema, type AccountInput, type EasConfig } from '@postwerk/shared';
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
    // ephemeral: ActiveSync-Zustand eines Verbindungstests nicht in der DB ablegen
    const provider = createProvider(record, secrets, app.log, { ephemeral: true });
    try {
      await provider.verify();
      await provider.listMailboxes();
    } catch (err) {
      throw mailServerError(err);
    } finally {
      await provider.close().catch(() => undefined);
    }
  };

  /** ActiveSync braucht eine feste Geräte-ID je Postfach – einmal erzeugen und behalten */
  const withDeviceId = async (userId: string, input: AccountInput, existingId: string | null): Promise<AccountInput> => {
    if (input.protocol !== 'eas') return input;
    let deviceId = input.config.deviceId;
    if (!deviceId && existingId) {
      const before = await ctx.accounts.getRecord(userId, existingId, 'owner');
      if (before.protocol === 'eas') deviceId = (before.config as EasConfig).deviceId;
    }
    return { ...input, config: { ...input.config, deviceId: deviceId || `PW${randomBytes(10).toString('hex').toUpperCase()}` } };
  };

  app.get('/api/accounts', async (req) => ctx.accounts.list(requireUser(req).id));

  /** Reihenfolge der Postfächer festlegen (pro Benutzer, auch für freigegebene Postfächer) */
  app.put('/api/accounts/order', async (req) => {
    const user = requireUser(req);
    const { ids } = parse(accountOrderSchema, req.body);
    const allowed = new Set((await ctx.accounts.listRecords(user.id)).map((a) => a.id));
    const order = [...new Set(ids)].filter((id) => allowed.has(id));
    await ctx.users.setPrefs(user.id, { accountOrder: order });
    // eigene Postfächer zusätzlich in sort_order (Vorgabe, solange keine eigene Reihenfolge gespeichert ist)
    await ctx.accounts.reorder(user.id, order);
    return ctx.accounts.list(user.id);
  });

  /** Gruppen zur Auswahl beim Freigeben (ohne Mitgliederlisten) */
  app.get('/api/groups', async () =>
    (await ctx.groups.list()).map((g) => ({ id: g.id, name: g.name, memberCount: g.memberIds.length })),
  );

  app.post('/api/accounts/autoconfig', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { email } = parse(z.object({ email: z.string().email() }), req.body);
    return autoconfigure(email);
  });

  /** Verbindung testen, ohne zu speichern. Mit accountId werden gespeicherte Passwörter verwendet. */
  app.post<{ Querystring: { accountId?: string } }>('/api/accounts/test', async (req) => {
    const user = requireUser(req);
    if (req.query.accountId) await ctx.accounts.getRecord(user.id, req.query.accountId, 'owner');
    const input = await withDeviceId(user.id, parse(accountInputSchema, req.body), req.query.accountId ?? null);
    await verify(user.id, input, await ctx.accounts.mergeSecrets(req.query.accountId ?? null, input));
    return { ok: true };
  });

  app.post<{ Querystring: { skipVerify?: string } }>('/api/accounts', async (req) => {
    const user = requireUser(req);
    const input = await withDeviceId(user.id, parse(accountInputSchema, req.body), null);
    const secrets = await ctx.accounts.mergeSecrets(null, input);
    if (req.query.skipVerify !== '1') await verify(user.id, input, secrets);
    const account = await ctx.accounts.create(user.id, input, secrets);
    if (ctx.hub.count(user.id) || (await ctx.push.hasSubscriptions(user.id))) await ctx.manager.ensureWatchers(user.id);
    ctx.hub.send(user.id, { type: 'accounts.changed' });
    return account;
  });

  app.put<{ Params: { id: string }; Querystring: { skipVerify?: string } }>('/api/accounts/:id', async (req) => {
    const user = requireUser(req);
    await ctx.accounts.getRecord(user.id, req.params.id, 'owner');
    const input = await withDeviceId(user.id, parse(accountInputSchema, req.body), req.params.id);
    const secrets = await ctx.accounts.mergeSecrets(req.params.id, input);
    if (req.query.skipVerify !== '1') await verify(user.id, input, secrets);
    const account = await ctx.accounts.update(user.id, req.params.id, input, secrets);
    await ctx.manager.invalidate(req.params.id);
    for (const uid of await ctx.accounts.usersWithAccess(req.params.id)) ctx.hub.send(uid, { type: 'accounts.changed' });
    return account;
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id', async (req) => {
    const user = requireUser(req);
    await ctx.accounts.getRecord(user.id, req.params.id, 'owner');
    const affected = await ctx.accounts.usersWithAccess(req.params.id);
    ctx.manager.stopWatcher(req.params.id);
    await ctx.manager.invalidate(req.params.id);
    await ctx.accounts.delete(user.id, req.params.id);
    await ctx.autoReply.refresh();
    for (const uid of affected) ctx.hub.send(uid, { type: 'accounts.changed' });
    return { ok: true };
  });

  app.patch<{ Params: { id: string } }>('/api/accounts/:id/color', async (req) => {
    const user = requireUser(req);
    const { color } = parse(z.object({ color: accountColorSchema }), req.body);
    await ctx.accounts.getRecord(user.id, req.params.id, 'owner');
    await ctx.db.account.update({ where: { id: req.params.id }, data: { color } });
    for (const uid of await ctx.accounts.usersWithAccess(req.params.id)) ctx.hub.send(uid, { type: 'accounts.changed' });
    return ctx.accounts.getDTO(user.id, req.params.id);
  });

  /* ------------------------ Freigaben (Team-Postfach) ------------------------ */

  app.get<{ Params: { id: string } }>('/api/accounts/:id/shares', async (req) => {
    return ctx.accounts.getShares(requireUser(req).id, req.params.id);
  });

  app.put<{ Params: { id: string } }>('/api/accounts/:id/shares', async (req) => {
    const user = requireUser(req);
    const { shares } = parse(accountSharesSchema, req.body);
    const affected = await ctx.accounts.setShares(user.id, req.params.id, shares);
    await ctx.accessChanged(affected);
    return ctx.accounts.getShares(user.id, req.params.id);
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
    await ctx.accounts.deleteIdentity(user.id, req.params.id, req.params.iid);
    return { ok: true };
  });

  /* ---------------------- Abwesenheitsassistent ---------------------- */

  app.get<{ Params: { id: string } }>('/api/accounts/:id/auto-reply', async (req) => {
    return ctx.autoReply.get(requireUser(req).id, req.params.id);
  });

  app.put<{ Params: { id: string } }>('/api/accounts/:id/auto-reply', async (req) => {
    return ctx.autoReply.save(requireUser(req).id, req.params.id, parse(autoReplyInputSchema, req.body));
  });

  /* ----------------------------- Signaturen ---------------------------- */

  app.post<{ Params: { id: string } }>('/api/accounts/:id/signatures', async (req) => {
    const user = requireUser(req);
    return ctx.accounts.saveSignature(user.id, req.params.id, null, parse(signatureInputSchema, req.body));
  });

  app.put<{ Params: { id: string; sid: string } }>('/api/accounts/:id/signatures/:sid', async (req) => {
    const user = requireUser(req);
    return ctx.accounts.saveSignature(user.id, req.params.id, req.params.sid, parse(signatureInputSchema, req.body));
  });

  app.delete<{ Params: { id: string; sid: string } }>('/api/accounts/:id/signatures/:sid', async (req) => {
    const user = requireUser(req);
    await ctx.accounts.deleteSignature(user.id, req.params.id, req.params.sid);
    return { ok: true };
  });
}
