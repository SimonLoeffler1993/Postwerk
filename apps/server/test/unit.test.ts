import { describe, expect, it } from 'vitest';
import { SecretBox, hashPassword, verifyPassword } from '../src/lib/crypto.js';
import { sanitizeEmailHtml, textToHtml } from '../src/lib/sanitize.js';
import { buildRaw, decodePart, decodeQuotedPrintable, htmlToText, makePreview, parseRaw } from '../src/mail/mime.js';
import { decodeMsgId, encodeMsgId } from '../src/mail/imap.js';
import { parseAutoconfigXml } from '../src/mail/autoconfig.js';
import { isPrivateIp } from '../src/lib/imageProxy.js';
import { parseAddressList } from '@postwerk/shared';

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
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.178.1', '172.20.0.1', '169.254.1.1', '::1', 'fd00::1', '::ffff:192.168.0.1']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '2a00:1450:4001::1']) expect(isPrivateIp(ip), ip).toBe(false);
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
