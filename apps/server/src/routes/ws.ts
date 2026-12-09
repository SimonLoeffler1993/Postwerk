import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { config } from '../config.js';

/** WebSocket für Echtzeit-Events. Client → Server: {type:'visibility', visible:boolean} | {type:'ping'} */
export default async function wsRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  app.get('/api/ws', { websocket: true }, (socket, req) => {
    const user = req.user;
    // Origin prüfen (Schutz vor Cross-Site-WebSocket-Hijacking)
    const origin = req.headers.origin;
    const host = req.headers['x-forwarded-host'] ?? req.headers.host;
    const allowed =
      !origin ||
      (() => {
        try {
          const o = new URL(origin);
          return o.host === host || (config.publicUrl && origin === new URL(config.publicUrl).origin);
        } catch {
          return false;
        }
      })();
    if (!user || !allowed) {
      socket.close(4001, 'unauthorized');
      return;
    }

    const client = ctx.hub.add(user.id, socket);
    socket.send(JSON.stringify({ type: 'hello', userId: user.id }));
    // Laufende Watcher: aktuellen Status nachreichen, sonst sähe ein neuer Tab einen Fehler erst beim nächsten Versuch
    void ctx.manager
      .ensureWatchers(user.id)
      .then(async () => {
        for (const account of await ctx.accounts.listRecords(user.id)) {
          const st = ctx.manager.watcherStatus(account.id);
          if (st && socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify({ type: 'account.status', accountId: account.id, status: st.status, error: st.error }));
          }
        }
      })
      .catch((err) => app.log.debug({ err }, 'Status konnte nicht nachgereicht werden'));

    socket.on('message', (raw: Buffer) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: string; visible?: boolean };
        if (msg.type === 'visibility') client.visible = !!msg.visible;
        else if (msg.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
      } catch {
        /* ignorieren */
      }
    });

    socket.on('close', () => {
      const remaining = ctx.hub.remove(user.id, client);
      if (remaining !== 0) return;
      // Watcher beenden, wenn niemand mehr online ist und kein Push abonniert wurde
      setTimeout(async () => {
        try {
          if (ctx.hub.count(user.id) === 0 && !(await ctx.push.hasSubscriptions(user.id))) await ctx.manager.stopWatchers(user.id);
        } catch (err) {
          app.log.warn({ err }, 'Watcher konnten nicht beendet werden');
        }
      }, 60_000).unref();
    });
  });
}
