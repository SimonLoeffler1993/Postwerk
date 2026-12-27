import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { SecretBox, hashPassword, verifyPassword } from '../src/lib/crypto.js';
import { sanitizeEmailHtml, textToHtml } from '../src/lib/sanitize.js';
import { buildMdn, buildRaw, decodePart, decodeQuotedPrintable, htmlToText, makePreview, parseRaw } from '../src/mail/mime.js';
import { decodeMsgId, encodeMsgId, sortUidsLocally } from '../src/mail/imap.js';
import { jmapImportError, jmapSort } from '../src/mail/jmap/provider.js';
import { mailServerError } from '../src/lib/errors.js';
import { parseAutoconfigXml } from '../src/mail/autoconfig.js';
import { fetchImage, isPrivateIp } from '../src/lib/imageProxy.js';
import { parseAddressList, parseMailto } from '@postwerk/shared';

describe('Passwörter', () => {
  it('hasht und verifiziert', async () => {
    const h = await hashPassword('geheim123');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('geheim123', h)).toBe(true);
    expect(await verifyPassword('falsch', h)).toBe(false);
  });
});

describe('SecretBox', () => {
  it('verschlüsselt und entschlüsselt', () => {
    const box = new SecretBox('ein-sehr-geheimer-schluessel-1234567890');
    const enc = box.encryptJson({ password: 'p@ss' });
    expect(enc).not.toContain('p@ss');
    expect(box.decryptJson(enc)).toEqual({ password: 'p@ss' });
  });
  it('erkennt Manipulation', () => {
    const box = new SecretBox('ein-sehr-geheimer-schluessel-1234567890');
    const enc = box.encrypt('hallo');
    const parts = enc.split('.');
    parts[3] = Buffer.from('xxxxx').toString('base64url');
    expect(() => box.decrypt(parts.join('.'))).toThrow();
  });
  it('anderer Schlüssel kann nicht entschlüsseln', () => {
    const a = new SecretBox('schluessel-a-1234567890');
    const b = new SecretBox('schluessel-b-1234567890');
    expect(() => b.decrypt(a.encrypt('x'))).toThrow();
  });
});

describe('HTML-Bereinigung', () => {
  const opts = (allowRemote: boolean) => ({
    allowRemote,
    cidUrl: (cid: string) => (cid === 'logo@x' ? '/att/1' : null),
    proxyUrl: (u: string) => `/proxy?u=${encodeURIComponent(u)}`,
  });

  it('entfernt Skripte, Event-Handler und gefährliche Links', () => {
    const r = sanitizeEmailHtml(
      '<p onclick="alert(1)">Hi<script>alert(1)</script></p><a href="javascript:alert(1)">x</a><iframe src="https://evil"></iframe>',
      opts(false),
    );
    expect(r.html).not.toMatch(/script|onclick|javascript:|iframe/i);
    expect(r.html).toContain('Hi');
  });

  it('blockiert externe Bilder und meldet Remote-Inhalt', () => {
    const r = sanitizeEmailHtml('<img src="https://tracker.example/p.gif" width="1">', opts(false));
    expect(r.hasRemoteContent).toBe(true);
    expect(r.html).not.toContain(' src=');
    expect(r.html).toContain('data-blocked-src="https://tracker.example/p.gif"');
  });

  it('leitet externe Bilder über den Proxy, wenn erlaubt', () => {
    const r = sanitizeEmailHtml('<img src="https://cdn.example/a.png">', opts(true));
    expect(r.html).toContain('src="/proxy?u=https%3A%2F%2Fcdn.example%2Fa.png"');
  });

  it('behält die Markierung des Signatur-Blocks (für wieder geöffnete Entwürfe)', () => {
    const r = sanitizeEmailHtml('<p>-- </p><div data-signature="" data-x="1"><p>Anna</p></div>', opts(false));
    expect(r.html).toBe('<p>-- </p><div data-signature><p>Anna</p></div>');
  });

  it('lässt <style>-Blöcke nicht durch entferntes @import vorzeitig enden', () => {
    const r = sanitizeEmailHtml('<style><@import a;/style><img src=x onerror=alert(1)></style><p>Hi</p>', opts(false));
    expect(r.html.match(/<\/style/gi)).toHaveLength(1);
    expect(r.html.indexOf('<img')).toBeLessThan(r.html.indexOf('</style'));
    expect(r.html).toContain('<p>Hi</p>');
  });

  it('ersetzt cid:-Bilder durch Anhang-URLs', () => {
    const r = sanitizeEmailHtml('<img src="cid:logo@x">', opts(false));
    expect(r.html).toContain('src="/att/1"');
    expect(r.hasRemoteContent).toBe(false);
  });

  it('entschärft CSS-url() und @import', () => {
    const r = sanitizeEmailHtml(
      '<style>@import url(https://x/y.css); .a{background:url("https://x/bg.png")}</style><div style="background-image:url(https://x/z.png)">t</div>',
      opts(false),
    );
    expect(r.html).not.toContain('https://x/');
    expect(r.hasRemoteContent).toBe(true);
  });

  it('öffnet Links in neuem Tab', () => {
    const r = sanitizeEmailHtml('<a href="https://example.org">x</a>', opts(false));
    expect(r.html).toContain('target="_blank"');
    expect(r.html).toContain('rel="noopener noreferrer"');
  });

  it('wandelt Klartext sicher um', () => {
    const html = textToHtml('Hallo <b>\n> zitat\nhttps://example.org/x');
    expect(html).toContain('&lt;b&gt;');
    expect(html).toContain('<a href="https://example.org/x"');
    expect(html).toContain('pw-quote');
  });
});

describe('MIME', () => {
  it('liest eine reine HTML-Mail ohne Textteil', async () => {
    const raw = 'From: a@example.org\r\nTo: b@example.org\r\nSubject: Test\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hallo <b>Welt</b></p><p>Zeile 2</p>';
    const m = await parseRaw(Buffer.from(raw));
    expect(m.html).toContain('<b>Welt</b>');
    expect(m.text).toContain('Hallo Welt');
    expect(m.text).toContain('Zeile 2');
    expect(m.text).not.toContain('<');
  });

  it('baut und parst eine Nachricht mit Anhang', async () => {
    const raw = await buildRaw(
      {
        from: { name: 'Ärger Müller', address: 'a@example.org' },
        to: [{ address: 'b@example.org' }],
        cc: [],
        bcc: [{ address: 'geheim@example.org' }],
        subject: 'Grüße 👋',
        html: '<p>Hallo <b>Welt</b></p>',
        attachments: [{ filename: 'test.txt', contentType: 'text/plain', content: Buffer.from('Inhalt') }],
      },
      { messageId: '<abc@example.org>' },
    );
    const text = raw.toString();
    expect(text).not.toContain('geheim@example.org'); // Bcc nicht im Header
    const parsed = await parseRaw(raw);
    expect(parsed.subject).toBe('Grüße 👋');
    expect(parsed.from[0]).toEqual({ name: 'Ärger Müller', address: 'a@example.org' });
    expect(parsed.messageId).toBe('<abc@example.org>');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].content.toString()).toBe('Inhalt');
    expect(parsed.text).toContain('Hallo Welt');
  });

  it('setzt Antworten an (Reply-To)', async () => {
    const base = { from: { address: 'a@example.org' }, to: [{ address: 'b@example.org' }], cc: [], bcc: [], subject: 'x', html: '<p>x</p>', attachments: [] };
    const raw = await buildRaw({ ...base, replyTo: [{ name: 'Team', address: 'team@example.org' }] });
    expect((await parseRaw(raw)).replyTo).toEqual([{ name: 'Team', address: 'team@example.org' }]);
    expect((await buildRaw({ ...base, replyTo: [] })).toString()).not.toMatch(/^Reply-To:/im);
  });

  it('fordert eine Lesebestätigung an und erkennt die Anforderung', async () => {
    const base = { from: { name: 'Jörg', address: 'a@example.org' }, to: [{ address: 'b@example.org' }], cc: [], bcc: [], subject: 'x', html: '<p>x</p>', attachments: [] };
    const raw = await buildRaw({ ...base, readReceiptTo: base.from });
    expect(raw.toString()).toMatch(/^Disposition-Notification-To: =\?UTF-8\?B\?.+\?= <a@example\.org>/m);
    // ohne Return-Path verdächtig (RFC 8098 2.1), mit passendem Return-Path nicht
    const without = await parseRaw(raw);
    expect(without.mdnRequestedBy).toEqual({ name: 'Jörg', address: 'a@example.org' });
    expect(without.mdnSuspicious).toBe(true);
    const ok = await parseRaw(Buffer.concat([Buffer.from('Return-Path: <A@example.org>\r\n'), raw]));
    expect(ok.mdnSuspicious).toBe(false);
    const other = await parseRaw(Buffer.concat([Buffer.from('Return-Path: <bounce@lists.example>\r\n'), raw]));
    expect(other.mdnSuspicious).toBe(true);
    const none = await parseRaw(await buildRaw(base));
    expect(none.mdnRequestedBy).toBeNull();
    expect(none.mdnSuspicious).toBe(false);
  });

  it('baut eine Lesebestätigung (MDN) als multipart/report', async () => {
    const original = await parseRaw(
      await buildRaw(
        { from: { address: 'a@example.org' }, to: [{ address: 'b@example.org' }], cc: [], bcc: [], subject: 'Angebot', html: '<p>x</p>', attachments: [], readReceiptTo: { address: 'a@example.org' } },
        { messageId: '<orig@example.org>' },
      ),
    );
    const mdn = (await buildMdn({ original, from: { address: 'b@example.org' }, to: original.mdnRequestedBy!, automatic: true, language: 'de' })).toString();
    expect(mdn).toMatch(/^Content-Type: multipart\/report; report-type=disposition-notification/m);
    expect(mdn).toMatch(/^To: a@example\.org/m);
    expect(mdn).toMatch(/^In-Reply-To: <orig@example\.org>/m);
    expect(mdn).toContain('Content-Type: message/disposition-notification');
    expect(mdn).toContain('Final-Recipient: rfc822;b@example.org');
    expect(mdn).toContain('Original-Message-ID: <orig@example.org>');
    expect(mdn).toContain('Disposition: manual-action/MDN-sent-automatically; displayed');
    expect(mdn).toContain('Content-Type: text/rfc822-headers');
    const parsed = await parseRaw(Buffer.from(mdn));
    expect(parsed.subject).toBe('Lesebestätigung: Angebot');
  });

  it('behält Bcc für die Ablage', async () => {
    const raw = await buildRaw(
      { from: { address: 'a@x.de' }, to: [], cc: [], bcc: [{ address: 'c@x.de' }], subject: 's', html: '', attachments: [] },
      { keepBcc: true },
    );
    expect(raw.toString()).toMatch(/^Bcc: c@x\.de/m);
  });

  it('dekodiert Quoted-Printable und Base64 mit Zeichensatz', () => {
    expect(decodeQuotedPrintable(Buffer.from('Gr=C3=BC=C3=9Fe=\r\n Welt')).toString('utf8')).toBe('Grüße Welt');
    expect(decodePart(Buffer.from('R3L832U=', 'latin1'), 'base64', 'iso-8859-1')).toBe('Grüße');
    expect(decodePart(Buffer.from('Gr=FC=DFe'), 'quoted-printable', 'iso-8859-1')).toBe('Grüße');
  });

  it('erzeugt Text und Vorschau aus HTML', () => {
    expect(htmlToText('<p>A&amp;B</p><br><style>x{}</style><li>c</li>')).toBe('A&B\n\n• c');
    expect(makePreview('Hallo\n> zitiert\n  Welt  ')).toBe('Hallo Welt');
  });
});

describe('IMAP-IDs', () => {
  it('kodiert Pfad und UID umkehrbar', () => {
    const id = encodeMsgId('INBOX/Ünterordner', 4711);
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeMsgId(id)).toEqual({ path: 'INBOX/Ünterordner', uid: 4711 });
  });
});

describe('Sortierung der Nachrichtenliste', () => {
  const e = (uid: number, from: string, subject: string, date: string, size: number) => ({
    uid,
    from: [{ name: from, address: `${uid}@example.org` }],
    subject,
    date,
    size,
  });
  const list = [
    e(1, 'bernd', 'Zebra', '2026-12-01T10:00:00Z', 10),
    e(2, 'Anna', 'äpfel', '2026-12-03T10:00:00Z', 30),
    e(3, 'Anna', 'Birne', '2026-12-02T10:00:00Z', 20),
  ];

  it('IMAP: sortiert UIDs ohne SORT-Erweiterung, Gleichstand neueste zuerst', () => {
    expect(sortUidsLocally(list, { field: 'from', dir: 'asc' })).toEqual([2, 3, 1]);
    expect(sortUidsLocally(list, { field: 'from', dir: 'desc' })).toEqual([1, 2, 3]);
    expect(sortUidsLocally(list, { field: 'subject', dir: 'asc' })).toEqual([2, 3, 1]);
    expect(sortUidsLocally(list, { field: 'size', dir: 'asc' })).toEqual([1, 3, 2]);
  });

  it('JMAP: bildet die Sortierung auf Email/query ab', () => {
    expect(jmapSort()).toEqual([{ property: 'receivedAt', isAscending: false }]);
    expect(jmapSort({ field: 'from', dir: 'asc' })).toEqual([
      { property: 'from', isAscending: true },
      { property: 'receivedAt', isAscending: false },
    ]);
  });
});

describe('Fehlermeldungen des Mailservers', () => {
  const imapErr = (responseText: string, serverResponseCode?: string) =>
    Object.assign(new Error('Command failed'), { responseText, serverResponseCode });

  it('übersetzt IMAP-Antwortcodes und hängt den Servertext an', () => {
    expect(mailServerError(imapErr('[OVERQUOTA] Quota exceeded (mailbox for user is full)'))).toMatchObject({
      statusCode: 507,
      code: 'mail_quota',
      message: 'Das Postfach ist voll (Speicherkontingent erreicht). (Server: [OVERQUOTA] Quota exceeded (mailbox for user is full))',
    });
    expect(mailServerError(imapErr('[TRYCREATE] Mailbox doesn\'t exist: Drafts')).code).toBe('mail_folder');
    expect(mailServerError(imapErr('[NOPERM] Permission denied')).message).toMatch(/^Keine Berechtigung/);
    expect(mailServerError(imapErr('', 'APPENDLIMIT'))).toMatchObject({ statusCode: 413, message: 'Die Nachricht ist für den Mailserver zu groß.' });
    expect(mailServerError(imapErr('[LIMIT] Message too large')).code).toBe('mail_too_large');
    // unbekannte Codes bleiben beim allgemeinen Text
    expect(mailServerError(imapErr('[ALERT] irgendwas')).message).toBe('Mailserver-Fehler: [ALERT] irgendwas');
  });

  it('übersetzt JMAP-Importfehler', () => {
    expect(jmapImportError({ type: 'overQuota' })).toMatchObject({ statusCode: 507, code: 'mail_quota' });
    expect(jmapImportError({ type: 'tooLarge', description: 'max 25 MB' }).message).toBe('Die Nachricht ist für den Mailserver zu groß. (Server: tooLarge: max 25 MB)');
    expect(jmapImportError({ type: 'seltsam' }).message).toBe('Mailserver-Fehler beim Speichern: seltsam');
  });
});

describe('Autokonfiguration', () => {
  it('liest das Thunderbird-Format', () => {
    const xml = `<clientConfig><emailProvider id="x">
      <incomingServer type="imap"><hostname>imap.x.de</hostname><port>993</port><socketType>SSL</socketType></incomingServer>
      <incomingServer type="pop3"><hostname>pop.x.de</hostname><port>995</port><socketType>SSL</socketType></incomingServer>
      <outgoingServer type="smtp"><hostname>smtp.x.de</hostname><port>587</port><socketType>STARTTLS</socketType></outgoingServer>
    </emailProvider></clientConfig>`;
    expect(parseAutoconfigXml(xml)).toEqual({
      imapHost: 'imap.x.de',
      imapPort: 993,
      imapSecurity: 'tls',
      smtpHost: 'smtp.x.de',
      smtpPort: 587,
      smtpSecurity: 'starttls',
    });
  });
});

describe('SSRF-Schutz', () => {
  it('erkennt private Adressen', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.178.1', '172.20.0.1', '169.254.1.1', '0.0.0.0', '100.64.0.1', '198.19.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:192.168.0.1', '::ffff:7f00:1', '64:ff9b::a00:1']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2a00:1450:4001::1', '::ffff:8.8.8.8']) expect(isPrivateIp(ip), ip).toBe(false);
  });

  /** Lokaler Server auf allen Adressen; `hits` zählt, was ihn erreicht */
  const withServer = async (handler: http.RequestListener, fn: (port: number, hits: () => number) => Promise<void>) => {
    let n = 0;
    const server = http.createServer((q, r) => {
      n++;
      handler(q, r);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      await fn((server.address() as AddressInfo).port, () => n);
    } finally {
      server.close();
    }
  };

  it('Bild-Proxy erreicht keine lokalen Adressen, auch nicht über IPv6-Schreibweisen', async () => {
    await withServer(
      (_q, r) => r.writeHead(200, { 'content-type': 'image/png' }).end('x'),
      async (port, hits) => {
        for (const h of ['127.0.0.1', 'localhost', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]']) {
          expect(await fetchImage(`http://${h}:${port}/`), h).toBeNull();
        }
        expect(hits()).toBe(0);
      },
    );
  });

  it('Bild-Proxy übersteht eine ungültige Weiterleitung', async () => {
    config.proxyAllowPrivate = true;
    try {
      await withServer(
        (_q, r) => r.writeHead(302, { location: 'http://[' }).end(),
        async (port, hits) => {
          expect(await fetchImage(`http://127.0.0.1:${port}/`)).toBeNull();
          expect(hits()).toBe(1);
        },
      );
    } finally {
      config.proxyAllowPrivate = false;
    }
  });
});

describe('Adressparser', () => {
  it('versteht gängige Formate', () => {
    expect(parseAddressList('"Müller, Hans" <h@x.de>, b@y.de; Max <m@z.de>')).toEqual([
      { name: 'Müller, Hans', address: 'h@x.de' },
      { address: 'b@y.de' },
      { name: 'Max', address: 'm@z.de' },
    ]);
  });
});

describe('parseMailto', () => {
  const empty = { to: '', cc: '', bcc: '', subject: '', body: '' };

  it('liest Empfänger, Betreff und Text', () => {
    expect(parseMailto('mailto:a@b.de?subject=Gr%C3%BC%C3%9Fe&body=Zeile%201%0D%0AZeile%202')).toEqual({
      ...empty,
      to: 'a@b.de',
      subject: 'Grüße',
      body: 'Zeile 1\r\nZeile 2',
    });
  });

  it('sammelt mehrere Empfänger, auch aus to=', () => {
    const m = parseMailto('MAILTO:a@b.de,c@d.de?To=e@f.de&CC=g@h.de&bcc=i@j.de&cc=k@l.de');
    expect(parseAddressList(m.to).map((a) => a.address)).toEqual(['a@b.de', 'c@d.de', 'e@f.de']);
    expect(parseAddressList(m.cc).map((a) => a.address)).toEqual(['g@h.de', 'k@l.de']);
    expect(m.bcc).toBe('i@j.de');
    expect(parseMailto('mailto:?to=a@b.de').to).toBe('a@b.de');
  });

  it('behält + und verkraftet kaputte Kodierung', () => {
    expect(parseMailto('mailto:a+tag@b.de?subject=1+1')).toEqual({ ...empty, to: 'a+tag@b.de', subject: '1+1' });
    expect(parseMailto('mailto:a@b.de?subject=100%').subject).toBe('100%');
  });

  it('ignoriert unbekannte Felder und Umbrüche im Betreff', () => {
    expect(parseMailto('mailto:a@b.de?attach=/etc/passwd&subject=x%0D%0ABcc:%20y@z.de')).toEqual({
      ...empty,
      to: 'a@b.de',
      subject: 'x Bcc: y@z.de',
    });
  });
});
