import { buildApp } from './app.js';
import { openDb } from './db/index.js';
import { config } from './config.js';

const db = openDb();
const { app, ctx } = await buildApp(db);

try {
  await app.listen({ port: config.port, host: config.host });
  app.log.info(`Postwerk ${config.version} läuft auf http://${config.host}:${config.port}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// Für Benutzer mit Push-Abo im Hintergrund auf neue Mails lauschen
for (const userId of await ctx.push.usersWithSubscriptions()) void ctx.manager.ensureWatchers(userId);
// Abwesenheitsnotizen laufen unabhängig davon, ob jemand angemeldet ist
void ctx.autoReply.start();

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  app.log.info(`${signal} empfangen – fahre herunter …`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  try {
    await app.close();
    await db.$disconnect();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
