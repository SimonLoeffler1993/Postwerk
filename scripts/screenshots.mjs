#!/usr/bin/env node
// Erzeugt die Screenshots für die README (docs/screenshots/*.png).
//
// Voraussetzungen:
//   1. GreenMail läuft:  docker compose -f docker-compose.dev.yml up -d greenmail
//   2. App gebaut:       npm run build
//   3. Chromium:         npx playwright install chromium
//
//   npm run screenshots
//
// Das Skript startet einen eigenen Postwerk-Server mit leerem Datenverzeichnis,
// spielt Demo-Mails in GreenMail ein und fotografiert die wichtigsten Ansichten.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(root, 'apps/server');
const out = path.join(root, 'docs/screenshots');
const requireServer = createRequire(path.join(serverDir, 'package.json'));
const nodemailer = requireServer('nodemailer');
const { ImapFlow } = requireServer('imapflow');

const PORT = Number(process.env.SCREENSHOT_PORT ?? 18090);
const BASE = `http://127.0.0.1:${PORT}`;
const MAIL = { host: process.env.GREENMAIL_HOST ?? '127.0.0.1', smtp: 3025, imap: 3143 };
const ADDRESS = 'demo@homelab.test';

for (const p of ['apps/server/dist/index.js', 'apps/web/dist/index.html']) {
  if (!existsSync(path.join(root, p))) {
    console.error(`✗ ${p} fehlt – bitte zuerst "npm run build" ausführen.`);
    process.exit(1);
  }
}
mkdirSync(out, { recursive: true });

// ---------------------------------------------------------------- Demo-Mails
async function resetInbox() {
  const imap = new ImapFlow({ host: MAIL.host, port: MAIL.imap, secure: false, doSTARTTLS: false, auth: { user: ADDRESS, pass: 'demo' }, logger: false });
  await imap.connect();
  const lock = await imap.getMailboxLock('INBOX');
  try {
    if (imap.mailbox.exists) await imap.messageDelete('1:*');
  } finally {
    lock.release();
  }
  await imap.logout();
}

const minutesAgo = (m) => new Date(Date.now() - m * 60_000);
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const DEMO = [
  {
    from: 'Anna Berger <anna.berger@beispiel.de>',
    subject: 'Projektplan Q1 – bitte bis Freitag prüfen',
    date: minutesAgo(400),
    html: '<p>Hallo,</p><p>anbei der aktualisierte Projektplan für das erste Quartal. Die wichtigsten Änderungen:</p><ul><li>Migration der Mailserver auf <b>Stalwart</b> vorgezogen</li><li>Backup-Konzept überarbeitet</li><li>Neues Monitoring mit Alerts</li></ul><p>Gib mir bitte bis Freitag Rückmeldung.</p><p>Viele Grüße<br>Anna</p>',
    attachments: [{ filename: 'Projektplan-Q1.pdf', content: Buffer.from('%PDF-1.4\n% Demo\n'), contentType: 'application/pdf' }],
  },
  {
    from: 'Homelab Monitor <monitor@homelab.test>',
    subject: 'Backup erfolgreich abgeschlossen',
    date: minutesAgo(300),
    text: 'Das nächtliche Backup wurde um 03:12 Uhr erfolgreich abgeschlossen.\n\nGesichert: 182 GB\nDauer: 41 Minuten\nZiel: nas-02:/backup/homelab',
  },
  {
    from: 'Max Schneider <max.schneider@beispiel.de>',
    subject: 'Re: Angebot Netzwerkumbau',
    date: minutesAgo(200),
    text: 'Danke für die schnelle Rückmeldung! Ich schicke dir morgen das überarbeitete Angebot mit dem zusätzlichen Access Point.\n\nBeste Grüße\nMax',
  },
  {
    from: 'Newsletter Technik <news@technik-newsletter.example>',
    subject: 'Die 10 besten Self-Hosting-Tools 2026',
    date: minutesAgo(150),
    html: '<h2>Self-Hosting boomt</h2><p>Von Mailservern bis Fotoverwaltung: Das sind unsere Favoriten.</p><img src="https://tracker.technik-newsletter.example/banner.png" width="600" height="200" alt="Banner">',
    seen: true,
  },
  {
    from: 'Lisa Wagner <lisa.wagner@beispiel.de>',
    subject: 'Fotos vom Wochenende 📸',
    date: minutesAgo(90),
    text: 'Hier sind die Fotos vom Ausflug! War ein toller Tag.\n\nLisa',
    attachments: [
      { filename: 'see.png', content: pixel, contentType: 'image/png' },
      { filename: 'gipfel.png', content: pixel, contentType: 'image/png' },
    ],
  },
  {
    from: 'GitLab <noreply@git.homelab.test>',
    subject: '[homelab/infra] Pipeline #1842 erfolgreich',
    date: minutesAgo(30),
    html: '<p>Pipeline für Branch <code>main</code> wurde erfolgreich ausgeführt.</p><table cellpadding="6" style="border-collapse:collapse"><tr><td style="color:#1a7f37">✔ build</td><td>1m 12s</td></tr><tr><td style="color:#1a7f37">✔ test</td><td>3m 40s</td></tr><tr><td style="color:#1a7f37">✔ deploy</td><td>0m 58s</td></tr></table>',
    seen: true,
  },
];

async function seed() {
  const smtp = nodemailer.createTransport({ host: MAIL.host, port: MAIL.smtp, secure: false, ignoreTLS: true });
  for (const m of DEMO) {
    await smtp.sendMail({ to: `Demo <${ADDRESS}>`, ...m, seen: undefined });
  }
  // gelesene Mails markieren
  const imap = new ImapFlow({ host: MAIL.host, port: MAIL.imap, secure: false, doSTARTTLS: false, auth: { user: ADDRESS, pass: 'demo' }, logger: false });
  await imap.connect();
  const lock = await imap.getMailboxLock('INBOX');
  try {
    for (const m of DEMO.filter((d) => d.seen)) {
      const uids = await imap.search({ subject: m.subject }, { uid: true });
      if (uids.length) await imap.messageFlagsAdd(uids, ['\\Seen'], { uid: true });
    }
  } finally {
    lock.release();
  }
  await imap.logout();
}

// ---------------------------------------------------------------- Server
async function startServer(dataDir) {
  const proc = spawn(process.execPath, ['dist/index.js'], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      WEB_DIR: path.join(root, 'apps/web/dist'),
      LOG_LEVEL: 'warn',
      NODE_OPTIONS: '--disable-warning=ExperimentalWarning',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return proc;
    } catch {
      /* startet noch */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  proc.kill();
  throw new Error('Server ist nicht gestartet');
}

// ---------------------------------------------------------------- Ablauf
const dataDir = mkdtempSync(path.join(tmpdir(), 'postwerk-shots-'));
let server;
let browser;
const shot = async (page, name) => {
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(out, `${name}.png`) });
  console.log(`  ✓ ${name}.png`);
};

try {
  console.log('▶ Demo-Mails einspielen');
  await resetInbox();
  await seed();

  console.log('▶ Server starten');
  server = await startServer(dataDir);

  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'de-DE', deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  // Hinweis-Toasts gehören nicht in die Screenshots
  const hideToasts = () => page.addStyleTag({ content: '.toasts{display:none!important}' });

  console.log('▶ Einrichtung');
  await page.goto(BASE);
  await page.waitForURL(/\/setup/);
  await page.fill('#u', 'admin');
  await page.fill('#d', 'Demo');
  await page.fill('#p', 'demo-passwort');
  await page.fill('#p2', 'demo-passwort');
  await page.click('button[type=submit]');
  await page.waitForSelector('text=Noch keine Postfächer');

  console.log('▶ Postfach anlegen');
  await page.click('text=Postfach hinzufügen >> nth=0');
  await page.waitForSelector('.dialog');
  await page.fill('.dialog input[type=email]', ADDRESS);
  await page.fill('input[placeholder="imap.example.com"]', MAIL.host);
  const numbers = page.locator('.dialog input[type=number]');
  const selects = page.locator('.dialog select.select');
  await selects.nth(0).selectOption('none');
  await numbers.nth(0).fill(String(MAIL.imap));
  await page.fill('input[placeholder="smtp.example.com"]', MAIL.host);
  await selects.nth(1).selectOption('none');
  await numbers.nth(1).fill(String(MAIL.smtp));
  await page.locator('.dialog input[type=password]').first().fill('demo');
  await page.fill(`.dialog input[placeholder="${ADDRESS}"] >> nth=0`, 'Homelab');
  await page.click('text=Postfach speichern');
  await page.waitForSelector('.dialog .card .title', { timeout: 20_000 });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dialog', { state: 'detached' });

  console.log('▶ Posteingang');
  await page.waitForSelector('.msg');
  await hideToasts();
  await page.locator('.msg', { hasText: 'Projektplan Q1' }).click();
  await page.waitForSelector('.reader-subject');
  await shot(page, 'inbox');

  console.log('▶ Verfassen');
  await page.keyboard.press('n');
  await page.waitForSelector('.compose');
  await page.locator('.compose .recipients input').first().fill('anna.berger@beispiel.de');
  await page.keyboard.press('Enter');
  await page.fill('input[placeholder="Betreff hinzufügen"]', 'Rückmeldung zum Projektplan');
  await page.locator('.compose .ProseMirror').click();
  await page.keyboard.type('Hallo Anna,\n\ndanke, sieht gut aus! Zwei Anmerkungen zum Backup-Konzept schicke ich dir morgen.\n\nViele Grüße');
  await shot(page, 'compose');
  // Entwurf verwerfen
  await page.locator('.compose-toolbar button').last().click();
  const confirm = page.locator('.dialog button.primary, .dialog button.danger');
  if (await confirm.count()) await confirm.first().click();

  console.log('▶ Dunkelmodus');
  await page.locator('.msg', { hasText: 'Pipeline #1842' }).click();
  await page.waitForSelector('.reader-subject');
  await page.click('.ribbon-tab >> text=Ansicht');
  await page.click('button:has-text("Dunkel")');
  await shot(page, 'dark');

  console.log('▶ Einstellungen');
  await page.click('button[title="Einstellungen"]');
  await page.click('.dialog >> text=Darstellung');
  await shot(page, 'settings');
  await page.keyboard.press('Escape');
  await page.click('.ribbon-tab >> text=Ansicht');
  await page.click('button:has-text("Hell")');

  console.log('▶ Team-Postfach');
  // zweiter Benutzer per API (wie über Einstellungen → Benutzer)
  const me = await (await page.request.get(`${BASE}/api/auth/me`)).json();
  const created = await page.request.post(`${BASE}/api/users`, {
    headers: { 'X-CSRF-Token': me.csrfToken },
    data: { username: 'bernd', password: 'demo-passwort', displayName: 'Bernd Krause' },
  });
  if (!created.ok()) throw new Error(`Benutzer anlegen: HTTP ${created.status()}`);
  await page.click('button[title="Einstellungen"]');
  await page.click('.dialog [role=tab] >> text=Gruppen');
  await page.click('.dialog button:has-text("Gruppe anlegen")');
  await page.locator('.dialog input').last().fill('Support');
  await page.locator('.dialog .btn.primary', { hasText: 'OK' }).click();
  await page.locator('.dialog .card', { hasText: 'Support' }).locator('button:has-text("Mitglieder")').click();
  await page.locator('.member-grid label', { hasText: 'bernd' }).locator('input').click();
  await page.waitForSelector('.dialog .card .sub:has-text("Bernd Krause")');
  await shot(page, 'groups');
  await page.click('.dialog [role=tab] >> text=Postfächer');
  await page.locator('.dialog .card', { hasText: 'Homelab' }).click();
  const shareTitle = page.locator('.dialog h3', { hasText: 'Freigabe' });
  await shareTitle.scrollIntoViewIfNeeded();
  await page.locator('.dialog select:has(option:text("+ Gruppe hinzufügen"))').selectOption({ label: 'Support (1)' });
  await page.locator('.dialog .card', { hasText: 'Support' }).locator('select').selectOption('full');
  await page.waitForSelector('.dialog .card .sub:has-text("Zusätzlich senden")');
  await shareTitle.scrollIntoViewIfNeeded();
  await shot(page, 'share');
  await page.keyboard.press('Escape');

  // Sicht des Teammitglieds
  const team = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'de-DE' });
  const b = await team.newPage();
  await b.goto(`${BASE}/login`);
  await b.fill('#u', 'bernd');
  await b.fill('#p', 'demo-passwort');
  await b.click('button[type=submit]');
  await b.waitForSelector('text=Team-Postfächer');
  await b.waitForSelector('.msg');
  await b.addStyleTag({ content: '.toasts{display:none!important}' });
  await b.locator('.msg', { hasText: 'Projektplan Q1' }).click();
  await b.waitForSelector('.reader-subject');
  await shot(b, 'team');
  await team.close();

  console.log('▶ Mobil');
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'de-DE',
    storageState: await ctx.storageState(),
  });
  const m = await mobile.newPage();
  await m.goto(`${BASE}/mail`);
  await m.waitForSelector('.msg');
  await m.addStyleTag({ content: '.toasts{display:none!important}' });
  await shot(m, 'mobile');
  await m.locator('.msg', { hasText: 'Backup erfolgreich' }).click();
  await m.waitForSelector('.reader-subject');
  await shot(m, 'mobile-read');

  console.log(`\nFertig – Screenshots in ${path.relative(root, out)}/`);
} catch (err) {
  console.error('✗', err.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server?.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
