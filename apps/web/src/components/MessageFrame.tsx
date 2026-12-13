import { useEffect, useMemo, useRef, useState } from 'react';
import { darkenMailHtml } from '../lib/darkMail';
import { useIsDark } from '../lib/theme';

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

const DARK_CSS = `img[data-blocked-src]{background:#2c3036;outline-color:#454b53} body{color:#e7e9ec;background:transparent} a{color:#7cc7cf} .pw-quote{color:#9aa1a9} blockquote{border-color:#454b53;color:#b0b6bd}`;

/** Zeigt bereinigtes Mail-HTML in einem Sandbox-iframe (keine Skripte) und passt die Höhe an. */
export function MessageFrame({
  html,
  plain,
  original = false,
  onMailto,
}: {
  html: string;
  plain: boolean;
  /** Im Dunkelmodus trotzdem in den hellen Originalfarben anzeigen */
  original?: boolean;
  onMailto?: (url: string) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(160);
  const isDark = useIsDark();
  const dark = isDark && !original;
  const body = useMemo(() => (dark && !plain ? darkenMailHtml(html) : html), [html, plain, dark]);

  const doc = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="color-scheme" content="${dark ? 'dark' : 'light'}"><base target="_blank"><style>${BASE_CSS}${dark ? DARK_CSS : ''}${isDark && original ? 'body{padding:16px}' : ''}</style></head><body>${body}</body></html>`;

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
          onMailto(href);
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
      className={`mail-frame${dark ? ' dark' : ''}`}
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
