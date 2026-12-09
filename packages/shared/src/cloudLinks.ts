/*
 * Link-Block für Dateien, die als Nextcloud-Freigabe versendet werden. Der Server rendert ihn beim
 * Senden mit den echten Links, das Verfassen-Fenster mit denselben Funktionen als Vorschau – so sieht
 * man schon beim Schreiben, wie die Nachricht beim Empfänger ankommt.
 */
import type { CloudShareSettings, NextcloudPolicyDTO } from './index';

export type CloudLinksLang = 'de' | 'en';

export interface CloudLinkItem {
  filename: string;
  size: number;
  /** null = Vorschau, der Link entsteht erst beim Senden */
  url: string | null;
  /** YYYY-MM-DD */
  expiration: string | null;
  password: string | null;
  /** Vorschau: das Passwort wird erst beim Senden erzeugt */
  passwordPending?: boolean;
}

/** Markierung im Mailtext: an dieser Stelle setzt der Server den Link-Block ein */
export const CLOUD_LINKS_MARKER = '<div data-cloud-links=""></div>';

const TEXT = {
  de: {
    heading: (n: number) => (n === 1 ? 'Diese Datei wurde über die Nextcloud geteilt:' : 'Diese Dateien wurden über die Nextcloud geteilt:'),
    download: 'Herunterladen',
    password: 'Passwort',
    expires: 'verfügbar bis',
    pending: 'wird beim Senden als Nextcloud-Link eingefügt',
    linkPending: 'Link wird beim Senden erstellt',
    passwordPending: 'wird beim Senden erzeugt',
  },
  en: {
    heading: (n: number) => (n === 1 ? 'This file was shared via Nextcloud:' : 'These files were shared via Nextcloud:'),
    download: 'Download',
    password: 'Password',
    expires: 'available until',
    pending: 'will be added as a Nextcloud link when sending',
    linkPending: 'link will be created when sending',
    passwordPending: 'will be generated when sending',
  },
} as const;

export const cloudLinksText = (lang: CloudLinksLang) => TEXT[lang];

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

function formatDate(iso: string, lang: CloudLinksLang): string {
  const [y, m, d] = iso.split('-');
  return lang === 'de' ? `${d}.${m}.${y}` : iso;
}

/** Datum in X Tagen als YYYY-MM-DD (lokale Zeit) */
export function inDays(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Freigabe-Optionen an die Vorgaben des Servers anpassen (erzwungenes Passwort/Ablaufdatum) */
export function applyPolicy(share: CloudShareSettings, policy: NextcloudPolicyDTO | null): CloudShareSettings {
  if (!policy) return share;
  const out = { ...share };
  if (policy.passwordEnforced) out.password = 'generate';
  if (policy.expireEnforced) {
    const max = policy.expireMaxDays ?? 7;
    if (out.expireDays === null || out.expireDays > max) out.expireDays = max;
  }
  return out;
}

/** HTML-Block mit den Freigabelinks (auch als Text lesbar: htmlToText erzeugt den Textteil) */
export function renderCloudLinks(links: CloudLinkItem[], lang: CloudLinksLang = 'de'): string {
  const t = TEXT[lang];
  const pending = (s: string) => `<em style="color:#57606a">${esc(s)}</em>`;
  const rows = links
    .map((l) => {
      const meta = [formatBytes(l.size), l.expiration ? `${t.expires} ${formatDate(l.expiration, lang)}` : null].filter(Boolean).join(' · ');
      const password = l.passwordPending ? pending(t.passwordPending) : l.password ? `<code>${esc(l.password)}</code>` : null;
      return (
        `<li style="margin:4px 0">` +
        `<strong>${esc(l.filename)}</strong> <span style="color:#57606a">(${esc(meta)})</span><br>` +
        `${t.download}: ${l.url ? `<a href="${esc(l.url)}">${esc(l.url)}</a>` : pending(t.linkPending)}` +
        (password ? `<br>${t.password}: ${password}` : '') +
        `</li>`
      );
    })
    .join('');
  return (
    `<div class="postwerk-cloud-links" style="margin:16px 0;padding:10px 14px;border:1px solid #d0d7de;border-radius:6px">` +
    `<p style="margin:0 0 6px">☁ ${t.heading(links.length)}</p><ul style="margin:0;padding-left:20px">${rows}</ul></div>`
  );
}

/** Vorschau-Einträge für Dateien, die beim Senden freigegeben werden */
export function previewCloudLinks(files: { filename: string; size: number }[], share: CloudShareSettings): CloudLinkItem[] {
  const expiration = share.expireDays ? inDays(share.expireDays) : null;
  return files.map((f) => ({ ...f, url: null, expiration, password: null, passwordPending: share.password === 'generate' }));
}
