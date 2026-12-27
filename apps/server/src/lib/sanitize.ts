import sanitizeHtml from 'sanitize-html';

export interface SanitizeOptions {
  /** externe Bilder/Ressourcen über den Proxy laden */
  allowRemote: boolean;
  /** cid → URL des Anhangs */
  cidUrl: (cid: string) => string | null;
  /** externe URL → Proxy-URL */
  proxyUrl: (url: string) => string;
}

export interface SanitizeResult {
  html: string;
  hasRemoteContent: boolean;
}

const CSS_URL = /url\(\s*(['"]?)\s*(https?:\/\/[^'")\s]+)\s*\1\s*\)/gi;

const ALLOWED_TAGS = [
  ...sanitizeHtml.defaults.allowedTags,
  'img',
  'style',
  'font',
  'center',
  'span',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'col',
  'colgroup',
  'u',
  's',
  'strike',
  'sup',
  'sub',
  'small',
  'big',
  'hr',
  'wbr',
  'picture',
  'source',
];

const COMMON_ATTRS = [
  'style',
  'class',
  'id',
  'align',
  'valign',
  'width',
  'height',
  'bgcolor',
  'background',
  'border',
  'cellpadding',
  'cellspacing',
  'color',
  'dir',
  'title',
  'lang',
  'face',
  'size',
  'colspan',
  'rowspan',
  'role',
];

export function sanitizeEmailHtml(input: string, opts: SanitizeOptions): SanitizeResult {
  let hasRemoteContent = false;

  const rewriteCss = (css: string) =>
    css.replace(CSS_URL, (_m, _q, url: string) => {
      hasRemoteContent = true;
      return opts.allowRemote ? `url("${opts.proxyUrl(url)}")` : 'none';
    });

  const rewriteSrc = (src: string | undefined): { src?: string; blocked?: string } => {
    if (!src) return {};
    const s = src.trim();
    if (/^cid:/i.test(s)) {
      const url = opts.cidUrl(s.slice(4).replace(/^<|>$/g, ''));
      return url ? { src: url } : {};
    }
    if (/^data:image\//i.test(s)) return { src: s };
    if (/^https?:\/\//i.test(s)) {
      hasRemoteContent = true;
      return opts.allowRemote ? { src: opts.proxyUrl(s) } : { blocked: s };
    }
    return {};
  };

  const html = sanitizeHtml(input, {
    allowedTags: ALLOWED_TAGS,
    allowVulnerableTags: true, // <style> wird benötigt; Ausgabe läuft in einem Sandbox-iframe ohne Skripte
    allowedAttributes: {
      '*': COMMON_ATTRS,
      a: ['href', 'name', 'target', 'rel'],
      // Signatur-Block des Editors: muss beim Öffnen eines Entwurfs erkennbar bleiben
      div: ['data-signature'],
      img: ['src', 'alt', 'width', 'height', 'data-blocked-src'],
      source: ['srcset', 'media', 'type'],
      td: [...COMMON_ATTRS, 'nowrap'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid', 'data'],
    allowedSchemesByTag: { img: ['http', 'https', 'cid', 'data'], a: ['http', 'https', 'mailto', 'tel'] },
    allowProtocolRelative: false,
    parseStyleAttributes: false,
    nonTextTags: ['script', 'textarea', 'option', 'noscript', 'title', 'head', 'iframe', 'object', 'embed'],
    transformTags: {
      a: (tagName, attribs) => {
        const href = attribs.href ?? '';
        if (href.startsWith('#')) return { tagName, attribs };
        return { tagName, attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' } };
      },
      img: (tagName, attribs) => {
        const { src, blocked } = rewriteSrc(attribs.src);
        const next: Record<string, string> = { ...attribs };
        delete next.src;
        if (src) next.src = src;
        if (blocked) next['data-blocked-src'] = blocked;
        if (next.style) next.style = rewriteCss(next.style);
        return { tagName, attribs: next };
      },
      source: (tagName, attribs) => {
        // srcset kann externe Bilder enthalten → nur ohne Remote-Inhalte entfernen
        if (attribs.srcset && /https?:/i.test(attribs.srcset)) {
          hasRemoteContent = true;
          const next = { ...attribs };
          delete next.srcset;
          return { tagName, attribs: next };
        }
        return { tagName, attribs };
      },
      '*': (tagName, attribs) => {
        const next = { ...attribs };
        if (next.style) next.style = rewriteCss(next.style);
        if (next.background) {
          const r = rewriteSrc(next.background);
          if (r.src) next.background = r.src;
          else delete next.background;
        }
        return { tagName, attribs: next };
      },
    },
  });

  // <style>-Blöcke: @import entfernen und url() umschreiben (textFilter greift dort nicht)
  const cleaned = html.replace(/<style([^>]*)>([\s\S]*?)<\/style>/gi, (_m, attrs: string, css: string) => {
    const noImport = css.replace(/@import\s+[^;]+;?/gi, () => {
      hasRemoteContent = true;
      return '';
    });
    // Durch das Entfernen kann ein neues "</style" entstehen, das den Block vorzeitig beenden würde
    const safe = rewriteCss(noImport).replace(/<\//g, '<\\/');
    return `<style${attrs}>${safe}</style>`;
  });

  return { html: cleaned, hasRemoteContent };
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Klartext in sicheres HTML umwandeln (Links klickbar, Zitate markiert) */
export function textToHtml(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => {
    let html = escapeHtml(line).replace(
      /\b(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>',
    );
    if (/^\s*&gt;/.test(html)) html = `<span class="pw-quote">${html}</span>`;
    return html;
  });
  return `<div class="pw-plain" style="white-space:pre-wrap;font-family:inherit">${lines.join('\n')}</div>`;
}
