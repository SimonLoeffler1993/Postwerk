import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { MockNextcloud } from './nextcloud-mock.js';
import { MockEasServer } from './eas-mock.js';
import { applyPolicy, generateSharePassword } from '../src/services/nextcloud/index.js';
import { normalizeServerUrl } from '../src/services/nextcloud/client.js';
import { cloudLinksHtml, cloudPlaceholderHtml, insertBeforeSignature, insertCloudBlock } from '../src/services/nextcloud/linkBlock.js';
import { htmlToText } from '../src/mail/mime.js';
import { CLOUD_LINKS_MARKER, DEFAULT_NEXTCLOUD_SETTINGS, previewCloudLinks, renderCloudLinks } from '@postwerk/shared';

// Kleine Limits, damit der Test ohne riesige Dateien auskommt (vor allen Imports setzen)
vi.hoisted(() => {
  process.env.MAX_UPLOAD_MB = '1';
  process.env.MAX_CLOUD_UPLOAD_MB = '5';
});

describe('Nextcloud: Hilfsfunktionen', () => {
  it('normalisiert die Server-Adresse', () => {
    expect(normalizeServerUrl('https://cloud.example.org/')).toBe('https://cloud.example.org');
    expect(normalizeServerUrl('https://example.org/nextcloud/index.php/apps/files')).toBe('https://example.org/nextcloud');
    expect(() => normalizeServerUrl('ftp://example.org')).toThrow();
  });

  it('erzeugt Passwörter mit allen Zeichenklassen', () => {
    for (let i = 0; i < 20; i++) {
      const pw = generateSharePassword();
      expect(pw).toHaveLength(16);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[0-9]/);
      expect(pw).toMatch(/[!#%+\-=?_]/);
    }
  });

  it('passt Freigaben an erzwungene Server-Vorgaben an', () => {
    const share = { ...DEFAULT_NEXTCLOUD_SETTINGS.share, password: 'none' as const, expireDays: null };
    expect(applyPolicy(share, null)).toEqual(share);
    expect(applyPolicy(share, { passwordEnforced: true, expireEnforced: true, expireMaxDays: 5 })).toMatchObject({ password: 'generate', expireDays: 5 });
    expect(applyPolicy({ ...share, expireDays: 3 }, { passwordEnforced: false, expireEnforced: true, expireMaxDays: 5 }).expireDays).toBe(3);
  });

  it('Link-Block: vor der Signatur, HTML maskiert, als Text lesbar', () => {
    const block = cloudLinksHtml([{ filename: 'a<b>.zip', size: 3 * 1024 * 1024, url: 'https://c.example/s/x', expiration: '2027-01-31', password: 'Pw!1' }]);
    expect(block).toContain('a&lt;b&gt;.zip');
    expect(block).toContain('31.01.2027');
    const html = insertBeforeSignature('<p>Hallo</p><p></p><p>-- </p><p>Anna</p>', block);
    expect(html.indexOf('postwerk-cloud-links')).toBeLessThan(html.indexOf('<p>-- </p>'));
    expect(insertBeforeSignature('<p>Hallo</p>', block).endsWith('</div>')).toBe(true);
    // So liefert der Editor die Signatur (Leerzeichen hinter "--" abgeschnitten)
    const editorHtml = insertBeforeSignature('<p>Hallo</p><p>--</p><div data-signature=""><p>Anna</p></div>', block);
    expect(editorHtml.indexOf('postwerk-cloud-links')).toBeLessThan(editorHtml.indexOf('<p>--</p>'));
    const text = htmlToText(html);
    expect(text).toContain('https://c.example/s/x');
    expect(text).toContain('Pw!1');
    expect(cloudPlaceholderHtml([{ filename: 'gross.iso', size: 10 }], 'en')).toContain('when sending');
  });

  it('Link-Block: Vorschau-Markierung aus dem Editor wird an ihrer Stelle ersetzt', () => {
    const block = cloudLinksHtml([{ filename: 'a.zip', size: 10, url: 'https://c.example/s/x', expiration: null, password: null }]);
    const html = `<p>Hallo</p>${CLOUD_LINKS_MARKER}<p>Gruß</p><p>-- </p><p>Anna</p>`;
    expect(insertCloudBlock(html, block)).toBe(`<p>Hallo</p>${block}<p>Gruß</p><p>-- </p><p>Anna</p>`);
    // ohne Markierung weiterhin vor der Signatur
    expect(insertCloudBlock('<p>Hallo</p><p>-- </p>', block)).toBe(`<p>Hallo</p>${block}<p>-- </p>`);
    // verwaiste bzw. doppelte Markierungen verschwinden
    expect(insertCloudBlock(html, null)).toBe('<p>Hallo</p><p>Gruß</p><p>-- </p><p>Anna</p>');
    expect(insertCloudBlock(CLOUD_LINKS_MARKER + CLOUD_LINKS_MARKER, block)).toBe(block);
  });

  it('Link-Vorschau entspricht dem gesendeten Block, ohne Link und Passwort', () => {
    const share = { ...DEFAULT_NEXTCLOUD_SETTINGS.share, password: 'generate' as const, expireDays: 7 };
    const items = previewCloudLinks([{ filename: 'gross.iso', size: 3 * 1024 * 1024 }], share);
    expect(items[0]).toMatchObject({ url: null, password: null, passwordPending: true });
    expect(items[0].expiration).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const preview = renderCloudLinks(items, 'de');
    expect(preview).toContain('Link wird beim Senden erstellt');
    expect(preview).toContain('Passwort: <em');
    expect(preview).not.toContain('<a ');
    // Gleicher Aufbau wie der echte Block
    const real = cloudLinksHtml([{ ...items[0], url: 'https://c.example/s/x', password: 'Pw!1' }]);
    expect(real.split('<li')[0]).toBe(preview.split('<li')[0]);
  });
});

describe('Nextcloud über die HTTP-API', () => {
  let nc: MockNextcloud;
  let eas: MockEasServer;
  let app: FastifyInstance;
  let db: import('../src/db/index.js').Db;
  let cookie = '';
  let csrf = '';
  let accountId = '';

  const req = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as never, headers: { cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}) } });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };

  const upload = async (name: string, content: Buffer) => {
    const boundary = '----postwerk-test';
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      payload,
      headers: { cookie, 'x-csrf-token': csrf, 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };

  const mail = (extra: Record<string, unknown>) => ({ to: [{ address: 'bernd@example.org' }], subject: 'Große Datei', html: '<p>Anbei</p><p></p><p>-- </p><p>Anna</p>', ...extra });

  beforeAll(async () => {
    nc = await new MockNextcloud().start();
    eas = await new MockEasServer().start();
    const { buildApp } = await import('../src/app.js');
    const { openDb } = await import('../src/db/index.js');
    db = openDb(':memory:');
    app = (await buildApp(db, { logger: false })).app;
    const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'anna', password: 'geheim123' } });
    cookie = String(setup.headers['set-cookie']).split(';')[0];
    csrf = JSON.parse(setup.body).csrfToken;
    const acc = await req('POST', '/api/accounts', {
      protocol: 'eas',
      name: 'Exchange',
      email: 'anna@example.org',
      config: { serverUrl: eas.url, username: 'anna', authType: 'basic' },
      password: 'geheim',
    });
    expect(acc.status).toBe(200);
    accountId = acc.body.id;
  });

  afterAll(async () => {
    await app.close();
    await nc.stop();
    await eas.stop();
  });

  const big = randomBytes(2 * 1024 * 1024);

  it('ohne Nextcloud: Status und normales Größenlimit', async () => {
    const st = await req('GET', '/api/nextcloud');
    expect(st.body).toMatchObject({ connected: false, maxUploadMb: 1, maxCloudUploadMb: 5, policy: null });
    expect((await upload('gross.bin', big)).status).toBe(413);
    const cloud = await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudUploads: ['gibt-es-nicht'] }));
    expect(cloud.status).toBe(400);
    expect(cloud.body.error).toMatch(/Keine Nextcloud verbunden/);
  });

  it('verbindet per Login Flow v2 und speichert das App-Passwort verschlüsselt', async () => {
    const start = await req('POST', '/api/nextcloud/login', { serverUrl: `${nc.url}/index.php/apps/files` });
    expect(start.status).toBe(200);
    expect(start.body.loginUrl).toBe(`${nc.url}/index.php/login/v2/flow/abc`);
    expect(JSON.stringify(start.body)).not.toContain('poll-token');

    expect((await req('POST', `/api/nextcloud/login/${start.body.flowId}/poll`)).body).toEqual({ done: false });
    nc.loginCompleted = true;
    expect((await req('POST', `/api/nextcloud/login/${start.body.flowId}/poll`)).body).toEqual({ done: true });
    // Flow ist verbraucht
    expect((await req('POST', `/api/nextcloud/login/${start.body.flowId}/poll`)).status).toBe(404);

    const row = await db.nextcloudLink.findFirstOrThrow();
    expect(row).toMatchObject({ serverUrl: nc.url, loginName: 'anna', ncUserId: 'anna-id' });
    expect(row.secret).not.toContain(nc.appPassword);

    const st = await req('GET', '/api/nextcloud');
    expect(st.body).toMatchObject({
      connected: true,
      serverUrl: nc.url,
      loginName: 'anna',
      settings: DEFAULT_NEXTCLOUD_SETTINGS,
      policy: { passwordEnforced: false, expireEnforced: false },
    });
  });

  it('prüft und speichert die Freigabe-Voreinstellungen', async () => {
    const share = { permission: 'read', hideDownload: true, expireDays: 3, password: 'generate', note: 'Gruß von Anna' };
    const bad = await req('PUT', '/api/nextcloud/settings', { ...DEFAULT_NEXTCLOUD_SETTINGS, share: { ...share, expireDays: 0 } });
    expect(bad.status).toBe(400);
    const traversal = await req('PUT', '/api/nextcloud/settings', { ...DEFAULT_NEXTCLOUD_SETTINGS, folder: '/a/../b' });
    expect(traversal.status).toBe(400);
    const ok = await req('PUT', '/api/nextcloud/settings', { ...DEFAULT_NEXTCLOUD_SETTINGS, folder: ' Mail // Anhänge/ ', share });
    expect(ok.status).toBe(200);
    expect(ok.body.folder).toBe('/Mail/Anhänge');
    expect((await req('GET', '/api/nextcloud')).body.settings.share).toEqual(share);
  });

  it('erlaubt mit Nextcloud größere Uploads, aber nicht als normalen Anhang', async () => {
    const up = await upload('gross.bin', big);
    expect(up.status).toBe(200);
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ uploads: [up.body.id] }));
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/Nextcloud-Link/);
    expect((await upload('zu-gross.bin', randomBytes(6 * 1024 * 1024))).status).toBe(413);
  });

  it('Entwurf: nur Platzhalter, nichts wird hochgeladen', async () => {
    const up = await upload('entwurf.bin', big);
    const res = await req('POST', `/api/accounts/${accountId}/drafts`, mail({ cloudUploads: [up.body.id] }));
    expect(res.status).toBe(200);
    expect(nc.files.size).toBe(0);
    expect(nc.shares).toHaveLength(0);
    const draft = eas.inFolder('2').at(-1)!;
    expect(draft.mime).toContain('entwurf.bin');
    expect(draft.mime).toContain('Nextcloud-Link');
  });

  it('Senden: Datei landet in der Nextcloud, die Mail enthält den Link statt des Anhangs', async () => {
    const up = await upload('gross.bin', big);
    const sentBefore = eas.sent.length;
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudUploads: [up.body.id], cloudShare: { permission: 'edit' } }));
    expect(res.status).toBe(200);

    const [path, file] = [...nc.files.entries()][0];
    expect(path).toMatch(/^\/Mail\/Anhänge\/\d{4}-\d{2}-\d{2}\/gross\.bin$/);
    expect(file.content.equals(big)).toBe(true);

    const share = nc.shares[0];
    expect(share.path).toBe(path);
    expect(share.form).toMatchObject({ shareType: '3', permissions: '3' }); // Überschreibung pro Mail: Lesen + Ändern
    expect(share.form.password).toHaveLength(16);
    expect(share.form.expireDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(share.updates[0]).toEqual({ note: 'Gruß von Anna', hideDownload: 'true' });

    expect(eas.sent.length).toBe(sentBefore + 1);
    const mime = eas.sent.at(-1)!.mime;
    const decoded = decodeMime(mime);
    expect(decoded).toContain(`${nc.url}/s/share1`);
    expect(decoded).toContain(share.form.password);
    expect(decoded.indexOf('postwerk-cloud-links')).toBeLessThan(decoded.indexOf('<p>-- </p>'));
    expect(mime).not.toMatch(/filename="?gross\.bin/);

    // Upload ist nach dem Senden aufgeräumt
    expect((await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudUploads: [up.body.id] }))).status).toBe(404);
  });

  it('gleicher Dateiname wird nicht überschrieben', async () => {
    const up = await upload('gross.bin', big);
    expect((await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudUploads: [up.body.id] }))).status).toBe(200);
    expect([...nc.files.keys()].map((k) => k.split('/').pop())).toEqual(['gross.bin', 'gross (2).bin']);
  });

  it('schlägt das Hochladen fehl, wird nicht gesendet', async () => {
    const up = await upload('voll.bin', big);
    const sentBefore = eas.sent.length;
    nc.failNextUpload = 507;
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudUploads: [up.body.id] }));
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Speicherplatz/);
    expect(eas.sent.length).toBe(sentBefore);
  });

  it('räumt hochgeladene Dateien auf, wenn eine spätere Freigabe scheitert', async () => {
    const a = await upload('eins.bin', Buffer.from('1'));
    const b = await upload('zwei.bin', Buffer.from('2'));
    const before = nc.files.size;
    // zweiter PUT scheitert: die erste Datei muss wieder verschwinden
    const origPut = nc.failNextUpload;
    expect(origPut).toBeNull();
    let puts = 0;
    const handle = (nc as unknown as { files: Map<string, unknown> }).files;
    const set = handle.set.bind(handle);
    handle.set = (k: string, v: unknown) => {
      if (++puts === 1) nc.failNextUpload = 500;
      return set(k, v);
    };
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudUploads: [a.body.id, b.body.id] }));
    handle.set = set;
    expect(res.status).toBe(502);
    expect(nc.files.size).toBe(before);
  });

  it('Dateiauswahl: listet Ordner (Unterordner zuerst) und lehnt ".." ab', async () => {
    nc.folders.add('/Dokumente');
    nc.folders.add('/Dokumente/Unter');
    nc.files.set('/Dokumente/gross.iso', { content: big, contentType: 'application/x-iso9660-image' });
    nc.files.set('/Dokumente/A&B #1.pdf', { content: Buffer.from('%PDF-klein'), contentType: 'application/pdf' });

    const res = await req('GET', `/api/nextcloud/files?path=${encodeURIComponent('/Dokumente/')}`);
    expect(res.status).toBe(200);
    expect(res.body.map((f: { name: string }) => f.name)).toEqual(['Unter', 'A&B #1.pdf', 'gross.iso']);
    expect(res.body[0]).toMatchObject({ path: '/Dokumente/Unter', isDir: true });
    expect(res.body[1]).toMatchObject({ path: '/Dokumente/A&B #1.pdf', isDir: false, size: 10, contentType: 'application/pdf' });
    expect(res.body[1].modified).toBe('2026-12-07T10:00:00.000Z');

    const root = await req('GET', '/api/nextcloud/files');
    expect(root.body.map((f: { name: string }) => f.name)).toEqual(expect.arrayContaining(['Dokumente', 'Mail']));
    expect((await req('GET', `/api/nextcloud/files?path=${encodeURIComponent('/Dokumente/../Mail')}`)).status).toBe(400);
    expect((await req('GET', '/api/nextcloud/files?path=/gibt-es-nicht')).status).toBe(404);
  });

  it('Dateiauswahl: Import als normaler Anhang, zu große Dateien nur als Link', async () => {
    const imp = await req('POST', '/api/nextcloud/files/import', { path: '/Dokumente/A&B #1.pdf' });
    expect(imp.status).toBe(200);
    expect(imp.body).toMatchObject({ filename: 'A&B #1.pdf', contentType: 'application/pdf', size: 10 });
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ uploads: [imp.body.id] }));
    expect(res.status).toBe(200);
    expect(decodeMime(eas.sent.at(-1)!.mime)).toContain('%PDF-klein');

    const tooBig = await req('POST', '/api/nextcloud/files/import', { path: '/Dokumente/gross.iso' });
    expect(tooBig.status).toBe(413);
    expect((await req('POST', '/api/nextcloud/files/import', { path: '/Dokumente' })).status).toBe(400);
  });

  it('Dateiauswahl: Link gibt die Originaldatei frei, ohne Kopie', async () => {
    const filesBefore = nc.files.size;
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudFiles: ['/Dokumente/gross.iso'] }));
    expect(res.status).toBe(200);
    expect(nc.files.size).toBe(filesBefore);
    const share = nc.shares.at(-1)!;
    expect(share.path).toBe('/Dokumente/gross.iso');
    const decoded = decodeMime(eas.sent.at(-1)!.mime);
    expect(decoded).toContain(`${nc.url}/s/share${share.id}`);
    expect(decoded).toContain('gross.iso');
  });

  it('Senden: Link-Block erscheint dort, wo die Vorschau im Editor stand', async () => {
    const html = `<p>Anbei</p>${CLOUD_LINKS_MARKER}<p>Viele Grüße</p><p></p><p>-- </p><p>Anna</p>`;
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ html, cloudFiles: ['/Dokumente/gross.iso'] }));
    expect(res.status).toBe(200);
    const decoded = decodeMime(eas.sent.at(-1)!.mime);
    expect(decoded).not.toContain('data-cloud-links');
    // im HTML-Teil (der Textteil steht davor)
    const part = decoded.slice(decoded.indexOf('<p>Anbei</p>'));
    expect(part.indexOf('postwerk-cloud-links')).toBeGreaterThan(0);
    expect(part.indexOf('postwerk-cloud-links')).toBeLessThan(part.indexOf('Viele Grüße'));
  });

  it('Dateiauswahl: Entwurf mit Platzhalter, Freigaben werden bei Fehlern zurückgenommen', async () => {
    const draft = await req('POST', `/api/accounts/${accountId}/drafts`, mail({ cloudFiles: ['/Dokumente/gross.iso'] }));
    expect(draft.status).toBe(200);
    expect(eas.inFolder('2').at(-1)!.mime).toContain('gross.iso');

    const sharesBefore = nc.shares.length;
    const sentBefore = eas.sent.length;
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudFiles: ['/Dokumente/gross.iso', '/Dokumente/fehlt.pdf'] }));
    expect(res.status).toBe(404);
    expect(nc.shares.length).toBe(sharesBefore);
    expect(eas.sent.length).toBe(sentBefore);
  });

  describe('Anhänge empfangener Mails speichern', () => {
    let url = '';
    let ids: string[] = [];
    const save = (folder: string, attachmentIds = ids) => req('POST', url, { folder, attachmentIds });

    beforeAll(async () => {
      nc.folders.add('/Ablage');
      nc.folders.add('/Ablage/Rechnungen & Co');
      const sent = await req('POST', `/api/accounts/${accountId}/send`, {
        to: [{ address: 'anna@example.org' }],
        subject: 'Zwei Anhänge',
        html: '<p>Anbei</p>',
        uploads: [
          (await upload('Rechnung.pdf', Buffer.from('%PDF-eins'))).body.id,
          (await upload('Foto.jpg', Buffer.from('JPEG-zwei'))).body.id,
        ],
      });
      expect(sent.status).toBe(200);
      // die gesendete MIME-Nachricht als empfangene Mail bereitstellen
      const msg = eas.deliver('1', { subject: 'Zwei Anhänge', attachment: { name: 'x', content: 'x' } });
      msg.mime = eas.sent.at(-1)!.mime;
      const list = await req('GET', `/api/accounts/${accountId}/messages?mailbox=1`);
      const id = list.body.items.find((i: { subject: string }) => i.subject === 'Zwei Anhänge').id;
      const base = `/api/accounts/${accountId}/messages/${encodeURIComponent(id)}`;
      url = `${base}/attachments/save`;
      ids = (await req('GET', base)).body.attachments.map((a: { id: string }) => a.id);
      expect(ids).toHaveLength(2);
    });

    it('speichert einzeln und gesammelt, ohne vorhandene Dateien zu überschreiben', async () => {
      const one = await save('/Ablage/Rechnungen & Co/', [ids[0]]);
      expect(one.status).toBe(200);
      expect(one.body).toEqual({
        folder: '/Ablage/Rechnungen & Co',
        files: [{ name: 'Rechnung.pdf', path: '/Ablage/Rechnungen & Co/Rechnung.pdf' }],
      });
      const both = await save('/Ablage/Rechnungen & Co');
      expect(both.body.files.map((f: { name: string }) => f.name)).toEqual(['Rechnung (2).pdf', 'Foto.jpg']);
      expect(nc.files.get('/Ablage/Rechnungen & Co/Rechnung.pdf')!.content.toString()).toBe('%PDF-eins');
      expect(nc.files.get('/Ablage/Rechnungen & Co/Foto.jpg')!.content.toString()).toBe('JPEG-zwei');
    });

    it('speichert auf der obersten Ebene', async () => {
      const res = await save('/', [ids[1]]);
      expect(res.body).toEqual({ folder: '/', files: [{ name: 'Foto.jpg', path: '/Foto.jpg' }] });
      expect(nc.files.has('/Foto.jpg')).toBe(true);
    });

    it('lässt nichts zurück, wenn ein Upload scheitert', async () => {
      const before = [...nc.files.keys()];
      // erste Datei gelingt, die zweite wird abgelehnt
      const set = vi.spyOn(nc.files, 'set').mockImplementationOnce((k, v) => {
        nc.failNextUpload = 507;
        return Map.prototype.set.call(nc.files, k, v) as typeof nc.files;
      });
      const res = await save('/Ablage');
      expect(set).toHaveBeenCalledTimes(1);
      set.mockRestore();
      expect(res.status).toBe(502);
      expect(res.body.error).toContain('Speicherplatz');
      expect([...nc.files.keys()]).toEqual(before);
    });

    it('lehnt ungültige Ziele und unbekannte Anhänge ab', async () => {
      const before = nc.files.size;
      expect((await save('/Ablage/../Dokumente')).status).toBe(400);
      expect((await save('/Foto.jpg')).status).toBe(400);
      expect((await save('/gibt-es-nicht')).status).toBe(404);
      expect((await save('/Ablage', ['gibt-es-nicht'])).status).toBe(404);
      expect((await save('/Ablage', [])).status).toBe(400);
      expect(nc.files.size).toBe(before);
    });

    it('meldet eine fehlende Nextcloud-Verbindung', async () => {
      const row = (await db.nextcloudLink.findFirst())!;
      await db.nextcloudLink.deleteMany();
      const res = await save('/Ablage');
      await db.nextcloudLink.create({ data: row });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Keine Nextcloud verbunden');
    });
  });

  it('Trennen widerruft das App-Passwort', async () => {
    expect((await req('DELETE', '/api/nextcloud')).status).toBe(200);
    expect(nc.revoked).toEqual([nc.appPassword]);
    expect((await req('GET', '/api/nextcloud')).body.connected).toBe(false);
    expect(await db.nextcloudLink.count()).toBe(0);
    const up = await upload('klein.bin', Buffer.from('x'));
    const res = await req('POST', `/api/accounts/${accountId}/send`, mail({ cloudUploads: [up.body.id] }));
    expect(res.status).toBe(400);
  });
});

/** quoted-printable und base64-Teile einer MIME-Nachricht grob dekodieren (für Inhaltsprüfungen) */
function decodeMime(mime: string): string {
  const qp = mime.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  const b64 = [...mime.matchAll(/Content-Transfer-Encoding: base64\r?\n(?:[^\r\n]+\r?\n)*?\r?\n([A-Za-z0-9+/=\r\n]+)/g)]
    .map((m) => Buffer.from(m[1].replace(/\s/g, ''), 'base64').toString('utf8'))
    .join('\n');
  return Buffer.from(qp, 'latin1').toString('utf8') + '\n' + b64;
}
