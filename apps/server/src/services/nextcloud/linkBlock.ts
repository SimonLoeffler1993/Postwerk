import { cloudLinksText, formatBytes, renderCloudLinks, type CloudLinksLang } from '@postwerk/shared';
import type { CloudLink } from './index.js';

export { formatBytes };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** HTML-Block mit den Freigabelinks (gleicher Renderer wie die Vorschau im Verfassen-Fenster) */
export function cloudLinksHtml(links: CloudLink[], lang: CloudLinksLang = 'de'): string {
  return renderCloudLinks(links, lang);
}

/** Platzhalter im Entwurf: die Dateien werden erst beim Senden hochgeladen */
export function cloudPlaceholderHtml(files: { filename: string; size: number }[], lang: CloudLinksLang = 'de'): string {
  const t = cloudLinksText(lang);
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

/** Markierung der Vorschau aus dem Editor (`<div data-cloud-links=""></div>`) */
const MARKER = /<div\b[^>]*\bdata-cloud-links\b[^>]*>\s*<\/div>/gi;

/**
 * Block an der Stelle der Vorschau-Markierung einsetzen; fehlt sie (z. B. vom Benutzer gelöscht),
 * vor der Signatur. Ohne Block (`null`) werden nur verwaiste Markierungen entfernt.
 */
export function insertCloudBlock(html: string, block: string | null): string {
  let placed = false;
  const out = html.replace(MARKER, () => {
    if (placed || !block) return '';
    placed = true;
    return block;
  });
  return block && !placed ? insertBeforeSignature(out, block) : out;
}
