import Fastify, { LogController, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import type { Db } from './db/index.js';
import { createContext, SESSION_COOKIE, type AppContext } from './context.js';
import { HttpError } from './lib/errors.js';
import { UploadStore } from './services/uploads.js';
import { NextcloudService } from './services/nextcloud/index.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import accountRoutes from './routes/accounts.js';
import mailRoutes from './routes/mail.js';
import miscRoutes from './routes/misc.js';
import wsRoutes from './routes/ws.js';
import nextcloudRoutes from './routes/nextcloud.js';
import { Geocoder } from './services/geocoder.js';
import pimRoutes from './routes/pim.js';
import snippetRoutes from './routes/snippets.js';
import { CalendarService } from './services/nextcloud/calendar.js';
import { ContactsService } from './services/nextcloud/contacts.js';
import { DavAccountService } from './services/dav/accounts.js';
import { PimSources } from './services/dav/sources.js';
import { InvitationService } from './services/nextcloud/invitations.js';

const CSRF_EXEMPT = new Set(['/api/auth/login', '/api/auth/register', '/api/setup']);

function resolveWebDir(): string | null {
  const candidates = [
    config.webDir,
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist'),
    path.resolve(process.cwd(), 'apps/web/dist'),
  ].filter(Boolean);
  return candidates.find((d) => existsSync(path.join(d, 'index.html'))) ?? null;
}

export async function buildApp(db: Db, opts: { logger?: boolean } = {}): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel },
    trustProxy: config.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
    // Kalender-/Kontakt-IDs sind base64-kodierte DAV-Pfade
    routerOptions: { maxParamLength: 1000 },
    logController: new LogController({ disableRequestLogging: config.logLevel !== 'debug' }),
  });

  const ctx = await createContext(db, app.log);
  const uploads = new UploadStore(db, config.dataDir);
  const nextcloud = new NextcloudService(db, ctx.box, uploads);
  const davAccounts = new DavAccountService(db, ctx.box);
  const pim = new PimSources(db, nextcloud, davAccounts);
  const calendar = new CalendarService(pim, app.log);
  const contacts = new ContactsService(pim, app.log);
  const invitations = new InvitationService(ctx, pim, calendar);
  // nach Trennen/Neuverbinden bzw. Ändern eines DAV-Kontos keine alten Daten aus dem Zwischenspeicher liefern
  const forget = (userId: string) => {
    calendar.forget(userId);
    contacts.forget(userId);
  };
  nextcloud.onReset(forget);
  davAccounts.onReset(forget);

  app.decorateRequest('user', null);
  app.decorateRequest('session', null);

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameSrc: ["'self'"],
        workerSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
        upgradeInsecureRequests: null,
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    strictTransportSecurity: false, // übernimmt der Reverse Proxy
  });
  await app.register(rateLimit, { global: false });
  await app.register(multipart);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  /* --------------------- Session + CSRF für /api --------------------- */
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/')) return;
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const session = await ctx.users.findSession(token);
      if (session) {
        try {
          req.user = await ctx.users.get(session.userId);
          req.session = session;
        } catch {
          /* Benutzer gelöscht */
        }
      }
    }
    const method = req.method.toUpperCase();
    if (req.session && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const pathOnly = req.url.split('?')[0];
      if (!CSRF_EXEMPT.has(pathOnly) && req.headers['x-csrf-token'] !== req.session.csrf) {
        throw new HttpError(403, 'CSRF-Token ungültig – bitte Seite neu laden', 'csrf');
      }
    }
  });

  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number; code?: string; validation?: unknown };
    if (err instanceof HttpError) {
      if (err.statusCode >= 500) req.log.warn({ err: err.message, code: err.code }, 'Fehler');
      return reply.status(err.statusCode).send({ error: err.message, code: err.code });
    }
    if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.status(413).send({
        error: 'Die Nachricht ist zu groß zum Übertragen – große Dateien bitte als Anhang oder Nextcloud-Link hinzufügen statt als eingefügtes Bild.',
        code: 'too_large',
      });
    }
    if (e.statusCode === 429) {
      return reply.status(429).send({ error: 'Zu viele Anfragen – bitte kurz warten', code: 'rate_limit' });
    }
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: e.message, code: e.code });
    }
    req.log.error({ err }, 'Unerwarteter Fehler');
    return reply.status(500).send({ error: 'Interner Serverfehler', code: 'internal' });
  });

  app.get('/api/health', async () => ({ ok: true, version: config.version }));

  await app.register(authRoutes, { ctx });
  await app.register(userRoutes, { ctx });
  await app.register(accountRoutes, { ctx });
  await app.register(mailRoutes, { ctx, uploads, nextcloud });
  await app.register(miscRoutes, { ctx, uploads, nextcloud });
  await app.register(nextcloudRoutes, { nextcloud });
  await app.register(pimRoutes, { ctx, pim, davAccounts, calendar, contacts, invitations, geocoder: new Geocoder(config.geocoderUrl, app.log) });
  await app.register(snippetRoutes, { ctx });
  await app.register(wsRoutes, { ctx });

  /* -------------------- Frontend (SPA) ausliefern -------------------- */
  const webDir = resolveWebDir();
  if (webDir) {
    await app.register(fastifyStatic, {
      root: webDir,
      wildcard: false,
      index: false,
      setHeaders: (res, filePath) => {
        const name = path.basename(filePath);
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (name === 'sw.js' || name === 'index.html' || name.endsWith('.webmanifest')) {
          res.header('Cache-Control', 'no-cache');
        }
      },
    });
    app.get('/*', (req, reply) => {
      const p = (req.params as { '*': string })['*'];
      if (p && existsSync(path.join(webDir, p)) && !p.includes('..')) return reply.sendFile(p);
      return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
    });
  } else {
    app.log.warn('Kein gebautes Frontend gefunden – nur API verfügbar (Entwicklungsmodus: Vite auf Port 5173 nutzen).');
  }

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ error: `Nicht gefunden: ${req.method} ${req.url.split('?')[0]}`, code: 'not_found' });
  });

  /* -------------------------- Aufräumjobs -------------------------- */
  const cleanup = setInterval(() => {
    Promise.all([uploads.cleanup(), ctx.users.purgeExpired()]).catch((err) =>
      app.log.warn({ err }, 'Aufräumen fehlgeschlagen'),
    );
  }, 3_600_000);
  cleanup.unref();

  app.addHook('onClose', async () => {
    clearInterval(cleanup);
    ctx.hub.closeAll();
    await ctx.autoReply.stop();
    await ctx.manager.shutdown();
  });

  return { app, ctx };
}
