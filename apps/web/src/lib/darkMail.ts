/**
 * Rechnet die Farben einer HTML-Mail für den Dunkelmodus um: helle Flächen werden dunkel,
 * dunkler Text wird hell, der Farbton bleibt. Arbeitet auf dem HTML-Text, bevor er ins
 * iframe kommt, damit nichts weiß aufblitzt. Bilder bleiben unverändert.
 */

type Kind = 'bg' | 'text' | 'border';
type Rgba = [r: number, g: number, b: number, a: number];

/** Helligkeit (HSL) und Buntheit von --surface (#212428) im Dunkelmodus; Weiß wird genau dazu */
const SURFACE = { h: 214, c: 7 / 255, l: 73 / 510 };
/** hellster Text, entspricht --text (#e7e9ec) */
const TEXT_L = 467 / 510;
/** Hintergründe höchstens so hell, dass heller Text darauf einen Kontrast von 4,5 erreicht */
const MAX_BG_LUMINANCE = 0.14;
/** Text mindestens so hell, dass er auf --surface einen Kontrast von 4,5 erreicht */
const MIN_TEXT_LUMINANCE = 0.26;

/** Diese Werte folgen von selbst dem Farbschema oder der Umgebung */
const KEEP =
  /^(transparent|currentcolor|inherit|initial|unset|revert|revert-layer|auto|canvas|canvastext|windowtext|window|linktext|visitedtext|buttontext|buttonface|field|fieldtext|graytext|highlight|highlighttext)$/i;

let ctx: CanvasRenderingContext2D | null = null;

/** Beliebige CSS-Farbe (Name, hex, rgb, hsl …) auflösen; null = nicht anfassen */
function parseColor(value: string): Rgba | null {
  const v = value.trim();
  if (!v || KEEP.test(v) || v.includes('var(') || !CSS.supports('color', v)) return null;
  ctx ??= document.createElement('canvas').getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#000';
  ctx.fillStyle = v;
  const out = ctx.fillStyle;
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(out);
  if (hex) return [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), parseInt(hex[3]!, 16), 1];
  const rgba = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(out);
  return rgba ? [+rgba[1]!, +rgba[2]!, +rgba[3]!, +(rgba[4] ?? 1)] : null;
}

/** Farbton, Buntheit und Helligkeit. Buntheit statt Sättigung, sonst würden fast weiße Töne knallig. */
function toHcl([r, g, b]: Rgba) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d + 6) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return { h: h * 60, c: d / 255, l: (max + min) / 510 };
}

function fromHcl(h: number, chroma: number, l: number): [number, number, number] {
  const c = Math.min(chroma, 1 - Math.abs(2 * l - 1));
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - (c / 2) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [channel(0), channel(8), channel(4)];
}

function luminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function mapRgba(rgba: Rgba, kind: Kind): [number, number, number] {
  let { h, c, l } = toHcl(rgba);
  // Grautöne bekommen den leichten Blaustich der Oberfläche
  if (c < SURFACE.c) ({ h, c } = SURFACE);

  if (kind === 'text') {
    l = Math.min(TEXT_L, Math.max(l, 1 - l));
    let out = fromHcl(h, c, l);
    while (l < TEXT_L && luminance(out) < MIN_TEXT_LUMINANCE) out = fromHcl(h, c, (l += 0.02));
    return out;
  }
  // Weiße Rahmen dienen meist nur als Abstand und sollen unsichtbar bleiben
  if (kind === 'border' && l < 0.97) return fromHcl(h, c, 0.25 + (1 - l) * 0.3);

  l = Math.min(l, SURFACE.l + (1 - l) * 0.6);
  let out = fromHcl(h, c, l);
  while (l > 0 && luminance(out) > MAX_BG_LUMINANCE) out = fromHcl(h, c, (l -= 0.01));
  return out;
}

function mapColor(value: string, kind: Kind): string | null {
  const rgba = parseColor(value);
  if (!rgba || rgba[3] === 0) return null;
  const [r, g, b] = mapRgba(rgba, kind);
  return rgba[3] === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${rgba[3]})`;
}

/** Farben innerhalb zusammengesetzter Werte (Verläufe, Schatten) ersetzen; url(…) bleibt unverändert */
const mapColorsIn = (value: string) =>
  value.replace(/url\((?:"[^"]*"|'[^']*'|[^)]*)\)|#[0-9a-f]{3,8}\b|(?:rgb|hsl)a?\([^()]*\)|[a-z][a-z-]*(?![\w(-])/gi, (m) =>
    /^url\(/i.test(m) ? m : (mapColor(m, 'bg') ?? m),
  );

function kindOf(prop: string): Kind | null {
  if (prop === 'background-color') return 'bg';
  if (/^(color|text-decoration-color|-webkit-text-(fill|stroke)-color)$/.test(prop)) return 'text';
  if (/^(border-.+|outline|column-rule)-color$/.test(prop)) return 'border';
  return null;
}

/** true, wenn sich etwas geändert hat */
function darkenDeclarations(style: CSSStyleDeclaration): boolean {
  let changed = false;
  for (const prop of Array.from(style)) {
    const value = style.getPropertyValue(prop);
    if (prop === 'color-scheme') {
      // Ein „light“ der Mail würde den Hintergrund des iframes wieder weiß machen
      style.removeProperty(prop);
      changed = true;
      continue;
    }
    const kind = kindOf(prop);
    let next: string | null = null;
    if (kind) next = mapColor(value, kind);
    else if (/^(background-image|box-shadow|text-shadow)$/.test(prop)) next = mapColorsIn(value);
    if (next && next !== value) {
      style.setProperty(prop, next, style.getPropertyPriority(prop));
      changed = true;
    }
  }
  return changed;
}

function darkenRules(rules: CSSRuleList) {
  for (const rule of Array.from(rules)) {
    const r = rule as CSSRule & { style?: CSSStyleDeclaration; cssRules?: CSSRuleList };
    if (r.style) darkenDeclarations(r.style);
    if (r.cssRules) darkenRules(r.cssRules);
  }
}

function darkenSheet(css: string): string {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    darkenRules(sheet.cssRules);
    // cssText löst Escapes auf: aus "\3c/style>" würde sonst ein echtes Ende des <style>-Blocks
    return Array.from(sheet.cssRules, (r) => r.cssText).join('\n').replace(/<\//g, '<\\/');
  } catch {
    return css;
  }
}

export function darkenMailHtml(html: string): string {
  // Mit Doctype, damit Styles wie im iframe (Standardmodus) gelesen werden
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html>${html}`, 'text/html');

  doc.querySelectorAll('style').forEach((el) => {
    el.textContent = darkenSheet(el.textContent ?? '');
  });
  doc.querySelectorAll<HTMLElement>('[style]').forEach((el) => {
    if (darkenDeclarations(el.style)) el.setAttribute('style', el.style.cssText);
  });
  for (const [attr, kind] of [['bgcolor', 'bg'], ['color', 'text']] as const) {
    doc.querySelectorAll(`[${attr}]`).forEach((el) => {
      const raw = el.getAttribute(attr)!.trim();
      // Alte Mails lassen das „#“ oft weg
      const rgba = parseColor(/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw) ? `#${raw}` : raw);
      if (!rgba) return;
      el.setAttribute(attr, `#${mapRgba(rgba, kind).map((v) => v.toString(16).padStart(2, '0')).join('')}`);
    });
  }
  // Führende <style>-Blöcke sortiert der Parser in den <head>
  return doc.head.innerHTML + doc.body.innerHTML;
}
