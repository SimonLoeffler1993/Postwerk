import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

const BASE_CSS = `
html,body{margin:0;padding:0}
body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,Ubuntu,"Noto Sans",Arial,sans-serif;font-size:14px;line-height:1.5;color:#1d2125;word-wrap:break-word;overflow-wrap:anywhere;padding:2px}
img{max-width:100%;height:auto}
img[data-blocked-src]{background:#eceef2;outline:1px dashed #c9ced6}
table{max-width:100%}
pre{white-space:pre-wrap}
blockquote{margin:0 0 0 .4em;padding-left:.8em;border-left:3px solid #c9ced6;color:#50575f}
a{color:#0f6e78}
.pw-quote{color:#6b7280}
`;

const DARK_PLAIN_CSS = `body{color:#e7e9ec;background:transparent} a{color:#7cc7cf} .pw-quote{color:#9aa1a9} blockquote{border-color:#454b53;color:#b0b6bd}`;

/** Aktuelles Farbschema (data-theme am <html>), reagiert auf Umschalten. */
function subscribeTheme(cb: () => void) {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => mo.disconnect();
}
const isDarkTheme = () => document.documentElement.dataset.theme === 'dark';

/** Zeigt bereinigtes Mail-HTML in einem Sandbox-iframe (keine Skripte) und passt die Höhe an. */
export function MessageFrame({
  html,
  plain,
  onMailto,
}: {
  html: string;
  plain: boolean;
  onMailto?: (address: string) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(160);
  const dark = useSyncExternalStore(subscribeTheme, isDarkTheme);

  const doc = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="color-scheme" content="${plain && dark ? 'dark' : 'light'}"><base target="_blank"><style>${BASE_CSS}${plain && dark ? DARK_PLAIN_CSS : ''}${!plain && dark ? 'body{padding:16px}' : ''}</style></head><body>${html}</body></html>`;

  useEffect(() => {
    const iframe = ref.current;
    if (!iframe) return;
    let ro: ResizeObserver | null = null;
    const onLoad = () => {
      const d = iframe.contentDocument;
      if (!d) return;
      const measure = () => setHeight(Math.max(60, d.documentElement.scrollHeight, d.body?.scrollHeight ?? 0) + 4);
      measure();
      ro = new ResizeObserver(measure);
      ro.observe(d.documentElement);
      // Bilder können nachträglich die Höhe ändern
      d.querySelectorAll('img').forEach((img) => img.addEventListener('load', measure));
      d.addEventListener('click', (e) => {
        const a = (e.target as HTMLElement).closest('a');
        const href = a?.getAttribute('href') ?? '';
        if (href.toLowerCase().startsWith('mailto:') && onMailto) {
          e.preventDefault();
          onMailto(decodeURIComponent(href.slice(7).split('?')[0]));
        }
      });
    };
    iframe.addEventListener('load', onLoad);
    return () => {
      iframe.removeEventListener('load', onLoad);
      ro?.disconnect();
    };
  }, [doc, onMailto]);

  return (
    <iframe
      ref={ref}
      className={`mail-frame${plain ? ' plain' : ''}`}
      title="E-Mail-Inhalt"
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      srcDoc={doc}
      style={{ height }}
      referrerPolicy="no-referrer"
    />
  );
}

/** Druckt eine Nachricht über ein temporäres Fenster */
export function printMessage(subject: string, headerHtml: string, bodyHtml: string) {
  const w = window.open('', '_blank', 'noopener=no,width=900,height=700');
  if (!w) return;
  w.document.write(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${subject.replace(/</g, '&lt;')}</title><style>${BASE_CSS} .hdr{border-bottom:1px solid #ccc;margin-bottom:16px;padding-bottom:8px}</style></head><body><div class="hdr">${headerHtml}</div>${bodyHtml}</body></html>`,
  );
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 300);
}
