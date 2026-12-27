import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  changePasswordSchema,
  loginSchema,
  prefsSchema,
  setupSchema,
  type MeDTO,
  type SetupStatusDTO,
  type UserDTO,
} from '@postwerk/shared';
import { allowRegistration, authGuard, requireUser, SESSION_COOKIE, type AppContext } from '../context.js';
import { forbidden, unauthorized } from '../lib/errors.js';
import { parse } from '../lib/validate.js';
import { config } from '../config.js';

export function setSessionCookie(req: FastifyRequest, reply: FastifyReply, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: req.protocol === 'https' || config.publicUrl.startsWith('https://'),
    maxAge: config.sessionDays * 86_400,
  });
}

export default async function authRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  const me = async (user: UserDTO, csrf: string): Promise<MeDTO> => ({
    user,
    csrfToken: csrf,
    prefs: await ctx.users.getPrefs(user.id),
  });

  const login = async (req: FastifyRequest, reply: FastifyReply, user: UserDTO): Promise<MeDTO> => {
    const { token, session } = await ctx.users.createSession(user.id, req.headers['user-agent']);
    setSessionCookie(req, reply, token);
    return me(user, session.csrf);
  };

  app.get('/api/setup/status', async (): Promise<SetupStatusDTO> => ({
    needsSetup: (await ctx.users.count()) === 0,
    allowRegistration: await allowRegistration(ctx),
    version: config.version,
  }));

  app.post('/api/setup', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    if ((await ctx.users.count()) > 0) throw forbidden('Einrichtung bereits abgeschlossen');
    const data = parse(setupSchema, req.body);
    const user = await ctx.users.create({ ...data, isAdmin: true });
    return login(req, reply, user);
  });

  app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { username, password } = parse(loginSchema, req.body);
    const user = await ctx.users.verifyLogin(username, password);
    if (!user) throw unauthorized('Benutzername oder Passwort falsch');
    return login(req, reply, user);
  });

  app.post('/api/auth/register', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!(await allowRegistration(ctx))) throw forbidden('Registrierung ist deaktiviert');
    const data = parse(setupSchema, req.body);
    const user = await ctx.users.create({ ...data, isAdmin: false });
    return login(req, reply, user);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.session) await ctx.users.deleteSession(req.session.id);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: authGuard }, async (req) => me(requireUser(req), req.session!.csrf));

  app.post('/api/auth/password', { preHandler: authGuard, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const user = requireUser(req);
    const { currentPassword, newPassword } = parse(changePasswordSchema, req.body);
    await ctx.users.changePassword(user.id, currentPassword, newPassword, req.session!.id);
    return { ok: true };
  });

  app.put('/api/auth/prefs', { preHandler: authGuard }, async (req) => {
    const user = requireUser(req);
    return ctx.users.setPrefs(user.id, parse(prefsSchema, req.body));
  });
}
