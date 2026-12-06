// Erzeugt die App-Icons (PNG + SVG) ohne native Abhängigkeiten.
// Motiv: Briefumschlag auf Petrol-Fläche mit Bernstein-Punkt.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/icons');
mkdirSync(outDir, { recursive: true });

const BG_TOP = [0x13, 0x85, 0x90];
const BG_BOTTOM = [0x0b, 0x55, 0x5d];
const WHITE = [0xff, 0xff, 0xff];
const FLAP = [0x0f, 0x6e, 0x78];
const DOT = [0xf5, 0xa5, 0x24];

function crc32(buf) {
  let c,
    crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const inRoundRect = (x, y, x0, y0, x1, y1, r) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

const distSeg = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax,
    dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

/** Farbe an Position (u,v ∈ [0,1]); null = transparent */
function shade(u, v, maskable) {
  const s = maskable ? 0.78 : 1; // Safe-Zone für maskable Icons
  const o = (1 - s) / 2;
  const bgIn = maskable ? true : inRoundRect(u, v, 0.02, 0.02, 0.98, 0.98, 0.22);
  if (!bgIn) return null;
  // Koordinaten in den Inhaltsbereich abbilden
  const x = (u - o) / s,
    y = (v - o) / s;
  // Punkt oben rechts
  if (Math.hypot(x - 0.76, y - 0.27) <= 0.1) return DOT;
  if (Math.hypot(x - 0.76, y - 0.27) <= 0.135) return mix(BG_TOP, BG_BOTTOM, v);
  // Umschlag
  if (inRoundRect(x, y, 0.18, 0.3, 0.82, 0.74, 0.06)) {
    const d = Math.min(distSeg(x, y, 0.2, 0.33, 0.5, 0.55), distSeg(x, y, 0.8, 0.33, 0.5, 0.55));
    if (d < 0.032) return FLAP;
    return WHITE;
  }
  return mix(BG_TOP, BG_BOTTOM, v);
}

function mix(a, b, t) {
  return a.map((c, i) => Math.round(c + (b[i] - c) * t));
}

function render(size, maskable = false) {
  const buf = Buffer.alloc(size * size * 4);
  const SS = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0,
        g = 0,
        b = 0,
        a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = shade((px + (sx + 0.5) / SS) / size, (py + (sy + 0.5) / SS) / size, maskable);
          if (c) {
            r += c[0];
            g += c[1];
            b += c[2];
            a++;
          }
        }
      }
      const i = (py * size + px) * 4;
      if (a) {
        buf[i] = Math.round(r / a);
        buf[i + 1] = Math.round(g / a);
        buf[i + 2] = Math.round(b / a);
      }
      buf[i + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return png(size, buf);
}

const targets = [
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['icon-maskable-512.png', 512, true],
  ['favicon-32.png', 32, false],
];
let generated = 0;
for (const [name, size, maskable] of targets) {
  const file = path.join(outDir, name);
  if (existsSync(file) && !process.argv.includes('--force')) continue;
  writeFileSync(file, render(size, maskable));
  generated++;
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#138590"/><stop offset="1" stop-color="#0b555d"/></linearGradient></defs>
  <rect x="2" y="2" width="96" height="96" rx="22" fill="url(#g)"/>
  <rect x="18" y="30" width="64" height="44" rx="6" fill="#fff"/>
  <path d="M20 33 L50 55 L80 33" fill="none" stroke="#0f6e78" stroke-width="6.4" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="76" cy="27" r="13.5" fill="url(#g)"/>
  <circle cx="76" cy="27" r="10" fill="#f5a524"/>
</svg>
`;
writeFileSync(path.join(outDir, 'icon.svg'), svg);
console.log(`Icons: ${generated} PNG erzeugt, SVG aktualisiert → ${outDir}`);
