/* Postwerk Compose-Assistent – läuft komplett im Browser, ohne Abhängigkeiten. */
'use strict';

const IMAGE = 'ghcr.io/simonloeffler1993/postwerk';
const SITE = 'https://simonloeffler1993.github.io/Postwerk/';

const browserTz = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin';
  } catch {
    return 'Europe/Berlin';
  }
})();

const DEFAULTS = {
  image: 'latest',
  version: '',
  container: 'postwerk',
  port: 8080,
  localhost: false,
  dataPath: './data',
  selinux: true,
  publicUrl: 'https://mail.example.home',
  proxy: 'none',
  traefikEntrypoint: 'websecure',
  traefikResolver: 'letsencrypt',
  network: 'proxy',
  proxyPorts: false,
  caddyInternal: true,
  caddyEmail: '',
  secretMode: 'auto',
  secret: '',
  allowRegistration: false,
  proxyAllowPrivate: false,
  tz: browserTz,
  puid: 1000,
  pgid: 1000,
  maxUpload: 25,
  maxCloudUpload: 2048,
  sessionDays: 30,
  logLevel: 'info',
  ispdb: true,
  geocoder: 'https://photon.komoot.io',
  onlyChanged: true,
  envMode: 'inline',
};

/** Felder, die nie in den Link wandern */
const PRIVATE = new Set(['secret']);

let state = { ...DEFAULTS };
let step = 0;
let activeFile = 'docker-compose.yml';

/* ------------------------------------------------------------------ Hilfen */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function host() {
  try {
    return new URL(state.publicUrl).hostname;
  } catch {
    return 'mail.example.home';
  }
}

function newSecret() {
  const bytes = new Uint8Array(48);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/** YAML-Skalar: einfache Werte ohne, alles andere mit doppelten Anführungszeichen */
function yq(v) {
  const s = String(v);
  if (/^[A-Za-z0-9_./@-]+$/.test(s) && !/^(true|false|yes|no|on|off|null|~|[-+]?[0-9.]+(e[0-9]+)?)$/i.test(s)) return s;
  return JSON.stringify(s);
}

/** Wert in der Compose-Datei: `$` muss als `$$` stehen, sonst interpoliert Compose */
const composeValue = (v) => yq(String(v).replace(/\$/g, '$$$$'));

/** Wert in der .env: einfache Werte roh, sonst in einfachen Anführungszeichen (keine Interpolation) */
function envValue(v) {
  const s = String(v);
  if (/^[A-Za-z0-9_./:@+=,-]*$/.test(s)) return s;
  if (!s.includes("'")) return `'${s}'`;
  return JSON.stringify(s);
}

/* ------------------------------------------------------- Umgebungsvariablen */

/** Liste der Container-Variablen: [Name, Wert, Standardwert|undefined, Kommentar, immer ausgeben] */
function envVars() {
  const s = state;
  const trust = s.proxy !== 'none';
  const list = [
    ['APP_SECRET', s.secretMode === 'set' ? s.secret : null, undefined, 'Schlüssel für die Postfach-Passwörter – SICHERN!', true],
    ['PUBLIC_URL', s.publicUrl.replace(/\/+$/, ''), undefined, 'Öffentliche Adresse (Cookies, Push)', true],
    ['TZ', s.tz, undefined, 'Zeitzone', true],
    ['PUID', s.puid, undefined, 'Besitzer der Dateien im Datenverzeichnis', true],
    ['PGID', s.pgid, undefined, null, true],
    ['TRUST_PROXY', trust, true, trust ? 'X-Forwarded-*-Header des direkt vorgeschalteten Proxys vertrauen' : 'Kein Proxy davor: weitergeleitete Header ignorieren', !trust],
    ['ALLOW_REGISTRATION', s.allowRegistration, false, 'Selbstregistrierung (Startwert)', false],
    ['MAX_UPLOAD_MB', s.maxUpload, 25, 'Max. Größe pro Anhang', false],
    ['MAX_CLOUD_UPLOAD_MB', s.maxCloudUpload, 2048, 'Max. Dateigröße für Nextcloud-Links', false],
    ['SESSION_DAYS', s.sessionDays, 30, 'Gültigkeit der Anmeldung in Tagen', false],
    ['AUTOCONFIG_ISPDB', s.ispdb, true, 'Thunderbird-ISPDB für die Server-Erkennung', false],
    ['GEOCODER_URL', s.geocoder.trim(), 'https://photon.komoot.io', 'Photon-Server für Adressvorschläge („off“ = aus)', false],
    ['PROXY_ALLOW_PRIVATE', s.proxyAllowPrivate, false, 'Bild-Proxy darf private Netze abrufen', false],
    ['LOG_LEVEL', s.logLevel, 'info', null, false],
  ];
  return list
    .filter(([, v]) => v !== null && v !== '')
    .filter(([, v, def, , always]) => always || !s.onlyChanged || String(v) !== String(def))
    .map(([name, v, , comment]) => ({ name, value: typeof v === 'boolean' ? String(v) : String(v), comment }));
}

/* ------------------------------------------------------------------ Dateien */

function generate() {
  const s = state;
  const fileMode = s.envMode === 'file';
  const vars = envVars();
  const h = host();
  const extNet = s.proxy === 'traefik' || s.proxy === 'other';
  const publishPorts = s.proxy === 'none' || (extNet && s.proxyPorts);
  const z = s.selinux ? ':Z' : '';
  const files = {};

  // Werte, die die Compose-Datei selbst braucht – im .env-Modus interpoliert
  const ref = (name, value) => (fileMode ? `\${${name}:-${value}}` : String(value));
  const composeVars = [];
  const useVar = (name, value, comment) => {
    composeVars.push({ name, value: String(value), comment });
    return ref(name, value);
  };

  const L = [];
  L.push('# Postwerk – selbst gehosteter Web-Mailer');
  L.push(`# Erzeugt mit dem Compose-Assistenten: ${SITE}`);
  L.push('#');
  L.push(fileMode ? '# Die Einstellungen stehen in der Datei .env im selben Verzeichnis.' : '# Die Einstellungen stehen unten unter "environment".');
  L.push('# Starten:      docker compose up -d');
  L.push('# Aktualisieren: docker compose pull && docker compose up -d');
  L.push('');
  L.push('services:');
  L.push('  postwerk:');
  if (s.image === 'build') {
    L.push('    build: .');
    L.push('    image: postwerk:local');
  } else {
    const tag = s.image === 'version' && s.version.trim() ? s.version.trim().replace(/^v/, '') : 'latest';
    L.push(`    image: ${IMAGE}:${tag}`);
  }
  L.push(`    container_name: ${yq(s.container || 'postwerk')}`);
  L.push('    restart: unless-stopped');
  if (publishPorts) {
    const port = useVar('POSTWERK_PORT', s.port, 'Port auf dem Host');
    L.push('    ports:');
    L.push(`      - ${JSON.stringify(`${s.localhost ? '127.0.0.1:' : ''}${port}:8080`)}`);
  }
  if (fileMode) {
    L.push('    env_file: .env');
  } else if (vars.length) {
    L.push('    environment:');
    for (const v of vars) {
      if (v.comment) L.push(`      # ${v.comment}`);
      L.push(`      ${v.name}: ${composeValue(v.value)}`);
    }
  }
  const data = useVar('POSTWERK_DATA', s.dataPath || './data', 'Datenverzeichnis auf dem Host');
  L.push('    volumes:');
  L.push(`      - ${yq(`${data}:/data${z}`)}`);

  if (s.proxy === 'traefik') {
    const th = useVar('POSTWERK_HOST', h, 'Hostname für Traefik');
    L.push('    labels:');
    L.push('      - traefik.enable=true');
    L.push(`      - ${JSON.stringify(`traefik.http.routers.postwerk.rule=Host(\`${th}\`)`)}`);
    if (s.traefikEntrypoint.trim()) L.push(`      - ${yq(`traefik.http.routers.postwerk.entrypoints=${s.traefikEntrypoint.trim()}`)}`);
    if (s.traefikResolver.trim()) L.push(`      - ${yq(`traefik.http.routers.postwerk.tls.certresolver=${s.traefikResolver.trim()}`)}`);
    L.push('      - traefik.http.services.postwerk.loadbalancer.server.port=8080');
    L.push(`      - ${yq(`traefik.docker.network=${s.network || 'proxy'}`)}`);
  }
  if (extNet) {
    L.push('    networks:');
    L.push(`      - ${yq(s.network || 'proxy')}`);
  }

  if (s.proxy === 'caddy') {
    L.push('');
    L.push('  caddy:');
    L.push('    image: caddy:2');
    L.push('    container_name: postwerk-caddy');
    L.push('    restart: unless-stopped');
    L.push('    ports:');
    L.push('      - "80:80"');
    L.push('      - "443:443"');
    L.push('      - "443:443/udp"');
    L.push('    volumes:');
    L.push(`      - ./Caddyfile:/etc/caddy/Caddyfile:ro${s.selinux ? ',Z' : ''}`);
    L.push(`      - ./caddy/data:/data${z}`);
    L.push(`      - ./caddy/config:/config${z}`);
    L.push('    depends_on:');
    L.push('      - postwerk');
  }

  if (extNet) {
    L.push('');
    L.push('networks:');
    L.push(`  ${yq(s.network || 'proxy')}:`);
    L.push('    external: true');
  }
  files['docker-compose.yml'] = L.join('\n') + '\n';

  if (fileMode) {
    const E = [];
    E.push('# Postwerk – Einstellungen für docker-compose.yml');
    E.push(`# Erzeugt mit dem Compose-Assistenten: ${SITE}`);
    E.push('# Diese Datei enthält ggf. Geheimnisse – nicht ins Git einchecken!');
    if (composeVars.length) {
      E.push('');
      E.push('# --- Für die Compose-Datei ---');
      for (const v of composeVars) {
        E.push(`# ${v.comment}`);
        E.push(`${v.name}=${envValue(v.value)}`);
      }
    }
    E.push('');
    E.push('# --- Für den Postwerk-Container ---');
    for (const v of vars) {
      if (v.comment) E.push(`# ${v.comment}`);
      E.push(`${v.name}=${envValue(v.value)}`);
    }
    files['.env'] = E.join('\n') + '\n';
  }

  if (s.proxy === 'caddy') {
    const C = [`# Caddyfile für Postwerk – erzeugt mit ${SITE}`];
    if (!s.caddyInternal && s.caddyEmail.trim()) C.push('{', `\temail ${s.caddyEmail.trim()}`, '}', '');
    C.push(`${h} {`);
    if (s.caddyInternal) C.push('\ttls internal');
    C.push('\treverse_proxy postwerk:8080', '}');
    files.Caddyfile = C.join('\n') + '\n';
  }
  return files;
}

function warnings() {
  const s = state;
  const w = [];
  let url = null;
  try {
    url = new URL(s.publicUrl);
  } catch {
    w.push(['error', 'Die öffentliche Adresse ist keine gültige URL (z.B. https://mail.example.home).']);
  }
  if (url && url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
    w.push(['warn', 'Ohne HTTPS lassen sich weder die App installieren noch Push-Benachrichtigungen nutzen.']);
  }
  if (url && s.proxy === 'none' && url.protocol === 'https:') {
    w.push(['info', 'HTTPS braucht einen Reverse Proxy davor – ohne Proxy ist Postwerk nur per http:// über den Port erreichbar.']);
  }
  if (url && s.proxy === 'caddy' && url.protocol !== 'https:') {
    w.push(['warn', 'Mit Caddy sollte die öffentliche Adresse mit https:// beginnen.']);
  }
  if (!(s.port >= 1 && s.port <= 65535)) w.push(['error', 'Der Port muss zwischen 1 und 65535 liegen.']);
  if (s.secretMode === 'set' && s.secret.length < 16) w.push(['error', 'Der Schlüssel muss mindestens 16 Zeichen lang sein – sonst wird er ignoriert.']);
  if (s.secretMode === 'set' && s.envMode === 'file' && s.secret.includes("'")) {
    w.push(['error', 'In der .env-Variante darf der Schlüssel kein einfaches Anführungszeichen (\') enthalten – bitte ändern oder neu erzeugen.']);
  }
  if (s.image === 'version' && !s.version.trim()) w.push(['warn', 'Keine Version angegeben – es wird "latest" verwendet.']);
  if (s.image === 'build') w.push(['info', 'Die Dateien müssen im geklonten Repository liegen (dort, wo das Dockerfile ist).']);
  if (s.envMode === 'file') w.push(['info', 'Lädt der Browser die Datei als "env" oder "_env" herunter, bitte in ".env" umbenennen.']);
  return w;
}

function quickstart(files) {
  const s = state;
  const q = [];
  const dir = s.image === 'build' ? 'Postwerk' : 'postwerk';
  if (s.image === 'build') q.push('git clone https://github.com/SimonLoeffler1993/Postwerk.git && cd Postwerk');
  else q.push(`mkdir ${dir} && cd ${dir}`);
  q.push(`# ${Object.keys(files).join(', ')} hier ablegen`);
  const data = s.dataPath || './data';
  q.push(`mkdir -p ${data} && sudo chown ${s.puid}:${s.pgid} ${data}`);
  if (s.proxy === 'caddy') q.push('mkdir -p caddy/data caddy/config');
  if (s.proxy === 'traefik' || s.proxy === 'other') q.push(`docker network create ${s.network || 'proxy'}   # falls noch nicht vorhanden`);
  q.push(s.image === 'build' ? 'docker compose up -d --build' : 'docker compose up -d');
  const target = s.proxy === 'none' ? `http://<server>:${s.port}` : s.publicUrl;
  q.push(`# Danach ${target} öffnen und das Administrator-Konto anlegen`);
  return q.join('\n');
}

/* --------------------------------------------------------------- Oberfläche */

function syncInputs() {
  for (const el of $$('[data-k]')) {
    const k = el.dataset.k;
    if (el.type === 'radio') el.checked = String(state[k]) === el.value;
    else if (el.type === 'checkbox') el.checked = !!state[k];
    else if (document.activeElement !== el) el.value = state[k];
  }
}

function applyVisibility() {
  for (const el of $$('[data-show]')) {
    const [k, vals] = el.dataset.show.split('=');
    el.hidden = !vals.split(',').includes(String(state[k]));
  }
  for (const el of $$('[data-text="upstream"]')) el.textContent = `${state.container || 'postwerk'}:8080`;
}

function showStep(i) {
  step = Math.max(0, Math.min(3, i));
  $$('[data-panel]').forEach((p) => (p.hidden = Number(p.dataset.panel) !== step));
  $$('[data-step]').forEach((b) => {
    const on = Number(b.dataset.step) === step;
    b.setAttribute('aria-selected', String(on));
    b.classList.toggle('active', on);
    b.classList.toggle('done', Number(b.dataset.step) < step);
  });
  $('#prev').disabled = step === 0;
  $('#next').textContent = step === 3 ? 'Fertig ✓' : 'Weiter →';
}

let files = {};
function render() {
  applyVisibility();
  files = generate();
  if (!files[activeFile]) activeFile = 'docker-compose.yml';
  const tabs = $('#tabs');
  tabs.replaceChildren(
    ...Object.keys(files).map((name) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.role = 'tab';
      b.textContent = name;
      b.className = name === activeFile ? 'active' : '';
      b.setAttribute('aria-selected', String(name === activeFile));
      b.addEventListener('click', () => {
        activeFile = name;
        render();
      });
      return b;
    }),
  );
  $('#file-name').textContent = activeFile;
  $('#preview').innerHTML = highlight(files[activeFile], activeFile);
  $('#warnings').replaceChildren(
    ...warnings().map(([lvl, text]) => {
      const li = document.createElement('li');
      li.className = lvl;
      li.textContent = text;
      return li;
    }),
  );
  $('#quick').textContent = quickstart(files);
  saveHash();
}

/** Minimales Syntax-Highlighting (Kommentare, Schlüssel) */
function highlight(text, name) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*#/.test(line)) return `<span class="c">${esc(line)}</span>`;
      if (name === '.env') {
        const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
        if (m) return `<span class="k">${esc(m[1])}</span>=<span class="v">${esc(m[2])}</span>`;
      } else if (name !== 'Caddyfile') {
        const m = /^(\s*)([A-Za-z0-9_.-]+):(\s.*)?$/.exec(line);
        if (m) return `${m[1]}<span class="k">${esc(m[2])}</span>:${m[3] ? `<span class="v">${esc(m[3])}</span>` : ''}`;
      }
      return esc(line);
    })
    .join('\n');
}

/* ------------------------------------------------------------ Link-Zustand */

function saveHash() {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(state)) {
    if (PRIVATE.has(k) || String(v) === String(DEFAULTS[k])) continue;
    p.set(k, String(v));
  }
  const h = p.toString();
  history.replaceState(null, '', h ? `#${h}` : location.pathname + location.search);
}

function loadHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  for (const [k, v] of p) {
    if (!(k in DEFAULTS) || PRIVATE.has(k)) continue;
    const def = DEFAULTS[k];
    state[k] = typeof def === 'boolean' ? v === 'true' : typeof def === 'number' ? Number(v) || def : v;
  }
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 1800);
}

async function copy(text, msg) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(msg);
}

/* ------------------------------------------------------------------- Start */

function init() {
  const tzSelect = $('#f-tz');
  let zones = [];
  try {
    zones = Intl.supportedValuesOf('timeZone');
  } catch {
    zones = ['Europe/Berlin', 'Europe/Vienna', 'Europe/Zurich', 'UTC'];
  }
  if (!zones.includes('UTC')) zones.push('UTC');
  if (!zones.includes(browserTz)) zones.push(browserTz);
  tzSelect.replaceChildren(...zones.map((z) => new Option(z, z)));

  loadHash();
  syncInputs();

  for (const el of $$('[data-k]')) {
    const handler = () => {
      const k = el.dataset.k;
      if (el.type === 'radio') {
        if (!el.checked) return;
        state[k] = el.value;
      } else if (el.type === 'checkbox') state[k] = el.checked;
      else if (el.type === 'number') state[k] = el.value === '' ? DEFAULTS[k] : Number(el.value);
      else state[k] = el.value;
      if (k === 'secretMode' && state.secretMode === 'set' && !state.secret) {
        state.secret = newSecret();
        syncInputs();
      }
      if (k === 'envMode') syncInputs();
      render();
    };
    el.addEventListener(el.type === 'radio' || el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', handler);
  }

  $('#gen-secret').addEventListener('click', () => {
    state.secret = newSecret();
    $('#f-secret').value = state.secret;
    render();
  });
  $$('[data-step]').forEach((b) => b.addEventListener('click', () => showStep(Number(b.dataset.step))));
  $('#prev').addEventListener('click', () => showStep(step - 1));
  $('#next').addEventListener('click', () => {
    if (step === 3) document.querySelector('.output').scrollIntoView({ behavior: 'smooth' });
    else showStep(step + 1);
  });
  $('#reset').addEventListener('click', () => {
    state = { ...DEFAULTS };
    activeFile = 'docker-compose.yml';
    syncInputs();
    showStep(0);
    render();
  });
  $('#copy').addEventListener('click', () => copy(files[activeFile], `${activeFile} kopiert`));
  $('#download').addEventListener('click', () => {
    const blob = new Blob([files[activeFile]], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = activeFile;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('#share').addEventListener('click', () => copy(location.href, 'Link kopiert'));

  showStep(0);
  render();
}

// Für Tests auslesbar
window.postwerkAssistant = { get state() { return state; }, get files() { return files; }, generate };

init();
