import type { CloudLink } from './index.js';

type Lang = 'de' | 'en';

const TEXT = {
  de: {
    heading: (n: number) => (n === 1 ? 'Diese Datei wurde über die Nextcloud geteilt:' : 'Diese Dateien wurden über die Nextcloud geteilt:'),
    download: 'Herunterladen',
    password: 'Passwort',
    expires: 'verfügbar bis',
    pending: 'wird beim Senden als Nextcloud-Link eingefügt',
  },
  en: {
    heading: (n: number) => (n === 1 ? 'This file was shared via Nextcloud:' : 'These files were shared via Nextcloud:'),
    download: 'Download',
    password: 'Password',
    expires: 'available until',
    pending: 'will be added as a Nextcloud link when sending',
  },
} as const;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0).replace('.', ',')} ${units[i]}`;
}

function formatDate(iso: string, lang: Lang): string {
  const [y, m, d] = iso.split('-');
  return lang === 'de' ? `${d}.${m}.${y}` : iso;
}

/** HTML-Block mit den Freigabelinks (auch als Text lesbar: htmlToText erzeugt den Textteil) */
export function cloudLinksHtml(links: CloudLink[], lang: Lang = 'de'): string {
  const t = TEXT[lang];
  const rows = links
    .map((l) => {
      const meta = [formatBytes(l.size), l.expiration ? `${t.expires} ${formatDate(l.expiration, lang)}` : null].filter(Boolean).join(' · ');
      return (
        `<li style="margin:4px 0">` +
        `<strong>${esc(l.filename)}</strong> <span style="color:#57606a">(${esc(meta)})</span><br>` +
        `${t.download}: <a href="${esc(l.url)}">${esc(l.url)}</a>` +
        (l.password ? `<br>${t.password}: <code>${esc(l.password)}</code>` : '') +
        `</li>`
      );
    })
    .join('');
  return (
    `<div class="postwerk-cloud-links" style="margin:16px 0;padding:10px 14px;border:1px solid #d0d7de;border-radius:6px">` +
    `<p style="margin:0 0 6px">☁ ${t.heading(links.length)}</p><ul style="margin:0;padding-left:20px">${rows}</ul></div>`
  );
}

/** Platzhalter im Entwurf: die Dateien werden erst beim Senden hochgeladen */
export function cloudPlaceholderHtml(files: { filename: string; size: number }[], lang: Lang = 'de'): string {
  const t = TEXT[lang];
  const rows = files.map((f) => `<li>📎 ${esc(f.filename)} (${formatBytes(f.size)}) – ${t.pending}</li>`).join('');
  return `<div class="postwerk-cloud-links" style="margin:16px 0;color:#57606a"><ul style="margin:0;padding-left:20px">${rows}</ul></div>`;
}

/** Block vor der Signatur ("-- ") einfügen, sonst ans Ende */
export function insertBeforeSignature(html: string, block: string): string {
  // Der Editor kann das Leerzeichen hinter "--" beim Einlesen abschneiden
  let i = -1;
  for (const m of html.matchAll(/<p>--\s?<\/p>/g)) i = m.index;
  return i >= 0 ? html.slice(0, i) + block + html.slice(i) : html + block;
}
