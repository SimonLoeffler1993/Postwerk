#!/usr/bin/env node
// Prüft den Compose-Assistenten (site/) im Browser:
// klickt mehrere Kombinationen durch, lädt die erzeugten Dateien herunter und
// validiert sie mit `docker compose config` bzw. `podman-compose config`.
//
//   npx playwright install chromium   # einmalig
//   npm run check:site
//
// Mit SCREENSHOTS=1 werden zusätzlich Bilder nach $TMPDIR/postwerk-site-shots geschrieben.

import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const siteDir = path.join(root, 'site');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  const file = path.join(siteDir, p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(siteDir) || !existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

function composeCmd() {
  for (const [cmd, args] of [
    ['docker', ['compose', 'version']],
    ['podman-compose', ['version']],
  ]) {
    try {
      execFileSync(cmd, args, { stdio: 'ignore' });
      return cmd === 'docker' ? ['docker', ['compose']] : ['podman-compose', []];
    } catch {
      /* nicht vorhanden */
    }
  }
  return null;
}
const compose = composeCmd();

let failures = 0;
const ok = (cond, msg) => {
  if (cond) console.log(`    ✓ ${msg}`);
  else {
    failures++;
    console.log(`    ✗ ${msg}`);
  }
};

const SECRET = `Ab$c'd"e#f g!xyz=+/12345678`;
/** .env: einfache Anführungszeichen sind dort nicht erlaubt (die Seite warnt) */
const ENV_SECRET = `Ab$cd"e#f g!xyz=+/12345678`;

const scenarios = [
  {
    name: 'Kein Proxy, Variablen in der Compose-Datei',
    steps: async (p) => {
      await p.click('[data-step="1"]');
      await p.fill('#f-url', 'http://192.168.1.10:8080');
      await p.click('[data-step="2"]');
      await p.check('input[name=secretMode][value=set]');
      await p.fill('#f-secret', SECRET);
    },
    expect: { files: ['docker-compose.yml'], envMode: 'inline' },
  },
  {
    name: 'Traefik, separate .env, eigene Version, SELinux',
    steps: async (p) => {
      await p.check('input[name=image][value=version]');
      await p.fill('#f-version', '1.2');
      await p.check('[data-k=selinux]');
      await p.click('#next');
      await p.fill('#f-url', 'https://mail.example.org');
      await p.check('input[name=proxy][value=traefik]');
      await p.fill('#f-network', 'web');
      await p.click('.seg label:has(input[value=file])');
    },
    expect: { files: ['docker-compose.yml', '.env'], envMode: 'file' },
  },
  {
    name: 'Caddy, separate .env, Schlüssel mit Sonderzeichen, Optionen',
    steps: async (p) => {
      await p.click('[data-step="1"]');
      await p.fill('#f-url', 'https://postwerk.home');
      await p.check('input[name=proxy][value=caddy]');
      await p.click('#next');
      await p.check('input[name=secretMode][value=set]');
      await p.fill('#f-secret', SECRET);
      await p.click('.seg label:has(input[value=file])');
      ok((await p.locator('#warnings .error').allTextContents()).some((t) => t.includes('Anführungszeichen')), "Warnung bei ' im Schlüssel (.env)");
      await p.fill('#f-secret', ENV_SECRET);
      await p.check('[data-k=allowRegistration]');
      await p.click('#next');
      await p.fill('#f-upload', '50');
      await p.selectOption('#f-tz', 'Europe/Vienna');
      await p.click('.seg label:has(input[value=file])');
    },
    expect: { files: ['docker-compose.yml', '.env', 'Caddyfile'], envMode: 'file' },
  },
];

const browser = await chromium.launch();
const shotsDir = path.join(tmpdir(), 'postwerk-site-shots');
try {
  const errors = [];
  for (const [i, sc] of scenarios.entries()) {
    console.log(`▶ ${sc.name}`);
    const ctx = await browser.newContext({ acceptDownloads: true, locale: 'de-DE', viewport: { width: 1400, height: 1000 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto(BASE);
    await sc.steps(page);

    const dir = mkdtempSync(path.join(tmpdir(), 'postwerk-site-'));
    const tabs = await page.locator('#tabs button').allTextContents();
    ok(JSON.stringify(tabs) === JSON.stringify(sc.expect.files), `Dateien: ${tabs.join(', ')}`);
    for (const name of tabs) {
      await page.locator('#tabs button', { hasText: name }).click();
      const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
      // Browser benennen ".env" teils um – für den Test unter dem richtigen Namen ablegen
      await dl.saveAs(path.join(dir, name));
    }
    const hash = new URL(page.url()).hash;
    ok(!decodeURIComponent(hash).includes('Ab$c'), 'Schlüssel steht nicht im Link');

    // Link wiederherstellen → gleiche Dateien (bis auf den Schlüssel)
    const files = await page.evaluate(() => window.postwerkAssistant.files);
    const p2 = await ctx.newPage();
    await p2.goto(page.url());
    const restored = await p2.evaluate(() => window.postwerkAssistant.state);
    const orig = await page.evaluate(() => window.postwerkAssistant.state);
    ok(Object.keys(orig).every((k) => k === 'secret' || String(orig[k]) === String(restored[k])), 'Einstellungen per Link wiederhergestellt');

    const composeText = readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8');
    if (sc.expect.envMode === 'inline') {
      ok(composeText.includes('environment:') && !composeText.includes('env_file'), 'Variablen stehen in der Compose-Datei');
      ok(composeText.includes('TRUST_PROXY: "false"'), 'ohne Proxy wird TRUST_PROXY=false gesetzt');
    } else {
      ok(composeText.includes('env_file: .env') && !composeText.includes('environment:'), 'Compose-Datei verweist auf .env');
    }

    if (compose) {
      const [cmd, pre] = compose;
      try {
        const out = execFileSync(cmd, [...pre, '-f', path.join(dir, 'docker-compose.yml'), 'config'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        ok(true, `${cmd} config akzeptiert die Datei`);
        writeFileSync(path.join(dir, 'config.out.yml'), out);
        if (i === 1) {
          ok(out.includes(':1.2'), 'feste Version im Image');
          ok(/\.\/data:\/data:Z|\/data:\/data:Z/.test(out) || out.includes(':Z'), 'SELinux-Label');
          ok(out.includes('Host(`mail.example.org`)'), 'Traefik-Host aus .env interpoliert');
          ok(/web:\s*\n\s*external: true/.test(out) || out.includes('external: true'), 'externes Netzwerk');
        }
        if (i === 2) ok(out.includes('caddy:2'), 'Caddy-Service vorhanden');
      } catch (e) {
        ok(false, `${cmd} config: ${(e.stderr || e.message).toString().slice(0, 400)}`);
      }
    } else {
      console.log('    – docker compose / podman-compose nicht gefunden, Validierung übersprungen');
    }

    if (sc.expect.envMode === 'file') {
      const env = readFileSync(path.join(dir, '.env'), 'utf8');
      ok(/^PUBLIC_URL=/m.test(env) && /^POSTWERK_DATA=/m.test(env), '.env enthält Container- und Compose-Variablen');
      if (i === 2) {
        ok(env.includes('MAX_UPLOAD_MB=50') && env.includes('ALLOW_REGISTRATION=true') && env.includes('TZ=Europe/Vienna'), 'geänderte Optionen in der .env');
        ok(!/^LOG_LEVEL=/m.test(env), 'Standardwerte werden weggelassen');
        const caddy = readFileSync(path.join(dir, 'Caddyfile'), 'utf8');
        ok(caddy.includes('postwerk.home {') && caddy.includes('reverse_proxy postwerk:8080') && caddy.includes('tls internal'), 'Caddyfile');
      }
    }
    // Schlüssel muss nach dem Einlesen exakt ankommen
    if (i === 0 || i === 2) {
      const value = await secretAsSeenByContainer(dir, sc.expect.envMode);
      const want = sc.expect.envMode === 'file' ? ENV_SECRET : SECRET;
      if (value !== undefined) ok(value === want, `APP_SECRET kommt unverändert an (${JSON.stringify(value)})`);
    }

    if (process.env.SCREENSHOTS) {
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({ path: path.join(shotsDir, `szenario-${i + 1}.png`), fullPage: true });
    }
    void files;
    await ctx.close();
    if (!process.env.KEEP) rmSync(dir, { recursive: true, force: true });
    else console.log(`    Dateien: ${dir}`);
  }

  if (process.env.SCREENSHOTS) {
    for (const [name, opts] of [
      ['dunkel', { colorScheme: 'dark', viewport: { width: 1400, height: 1000 } }],
      ['mobil', { viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 }],
    ]) {
      const ctx = await browser.newContext({ locale: 'de-DE', ...opts });
      const page = await ctx.newPage();
      await page.goto(`${BASE}#proxy=traefik&envMode=file`);
      await page.screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: name === 'mobil' });
      await ctx.close();
    }
    console.log(`Screenshots: ${shotsDir}`);
  }
  ok(errors.length === 0, `keine JavaScript-Fehler${errors.length ? `: ${errors.join(' | ')}` : ''}`);
} finally {
  await browser.close();
  server.close();
}

/** Was der Container als APP_SECRET sähe – über `compose config` (environment wird dort aufgelöst) */
async function secretAsSeenByContainer(dir, mode) {
  if (!compose) return undefined;
  const [cmd, pre] = compose;
  if (mode === 'file') {
    // env_file: Compose liest Werte nach dotenv-Regeln; wir prüfen über `config --format json` (docker) oder eigenes Parsen
    const env = readFileSync(path.join(dir, '.env'), 'utf8');
    const line = env.split('\n').find((l) => l.startsWith('APP_SECRET='));
    if (!line) return null;
    let v = line.slice('APP_SECRET='.length);
    if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1);
    else if (v.startsWith('"')) v = JSON.parse(v);
    return v;
  }
  try {
    const out = execFileSync(cmd, [...pre, '-f', path.join(dir, 'docker-compose.yml'), 'config'], { cwd: dir, encoding: 'utf8' });
    const m = /APP_SECRET:\s*(.*)$/m.exec(out);
    if (!m) return null;
    let v = m[1].trim();
    if (v.startsWith('"')) v = JSON.parse(v);
    else if (v.startsWith("'")) v = v.slice(1, -1).replace(/''/g, "'");
    // config gibt "$" wieder escaped aus
    return v.replace(/\$\$/g, '$');
  } catch {
    return null;
  }
}

if (failures) {
  console.log(`\n✗ ${failures} Prüfung(en) fehlgeschlagen`);
  process.exit(1);
}
console.log('\n✓ Alle Prüfungen bestanden');
