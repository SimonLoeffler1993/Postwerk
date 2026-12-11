import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface DavCollection {
  displayname: string;
  color?: string;
  readOnly?: boolean;
  /** nur Aufgaben (VTODO) */
  todoOnly?: boolean;
  ctag: number;
  objects: Map<string, { data: string; etag: string }>;
}

/** escapt wie Sabre, also auch CR als &#13; */
const xmlEsc = (s: string) => s.replace(/[<>&\r]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '\r': '&#13;' })[c]!);

/**
 * Minimaler Nextcloud-Server für Tests: Login Flow v2, OCS (Benutzer, Capabilities, Freigaben,
 * App-Passwort), WebDAV (MKCOL, PROPFIND, PUT, DELETE) sowie CalDAV/CardDAV im Speicher.
 */
export class MockNextcloud {
  url = '';
  readonly loginName = 'anna';
  readonly userId = 'anna-id';
  appPassword = 'app-pw-1';

  /** Benutzer hat die Anmeldung im Browser abgeschlossen */
  loginCompleted = false;
  revoked: string[] = [];
  folders = new Set<string>();
  files = new Map<string, { content: Buffer; contentType: string }>();
  shares: { id: string; path: string; form: Record<string, string>; updates: Record<string, string>[] }[] = [];
  policy = { passwordEnforced: false, expireEnforced: false, expireDays: 7 };
  /** nächsten PUT mit diesem Status ablehnen */
  failNextUpload: number | null = null;

  calendars = new Map<string, DavCollection>([
    ['personal', { displayname: 'Persönlich', color: '#795AAB', ctag: 1, objects: new Map() }],
    ['shared_by_bob', { displayname: 'Team (Bob)', color: '#E9322D', readOnly: true, ctag: 1, objects: new Map() }],
    ['tasks', { displayname: 'Aufgaben', todoOnly: true, ctag: 1, objects: new Map() }],
  ]);
  addressbooks = new Map<string, DavCollection>([['contacts', { displayname: 'Kontakte', ctag: 1, objects: new Map() }]]);
  /** Anzahl der REPORT-Anfragen (für Cache-Tests) */
  reports = 0;
  /** PROPFIND-Anfragen an DAV-Wurzel/Principal (Discovery) */
  discoveryRequests = 0;
  private etagSeq = 1;
  private shareSeq = 1;

  private server = http.createServer((req, res) => void this.handle(req, res));

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private authorized(req: http.IncomingMessage) {
    const expected = `Basic ${Buffer.from(`${this.loginName}:${this.appPassword}`).toString('base64')}`;
    return req.headers.authorization === expected;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', this.url);
    const p = decodeURIComponent(url.pathname);
    const form = () => Object.fromEntries(new URLSearchParams(body.toString('utf8')));
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const ocs = (data: unknown, status = 200, message = 'OK') =>
      json(status, { ocs: { meta: { status: status < 300 ? 'ok' : 'failure', statuscode: status, message }, data } });

    // Login Flow v2 (ohne Anmeldung)
    if (req.method === 'POST' && p === '/index.php/login/v2') {
      return json(200, { poll: { token: 'poll-token', endpoint: `${this.url}/index.php/login/v2/poll` }, login: `${this.url}/index.php/login/v2/flow/abc` });
    }
    if (req.method === 'POST' && p === '/index.php/login/v2/poll') {
      if (form().token !== 'poll-token' || !this.loginCompleted) return json(404, []);
      this.loginCompleted = false;
      return json(200, { server: this.url, loginName: this.loginName, appPassword: this.appPassword });
    }

    // Discovery (RFC 6764): wie bei der Nextcloud ohne Anmeldung weitergeleitet
    if (p === '/.well-known/caldav' || p === '/.well-known/carddav') {
      res.writeHead(301, { Location: '/remote.php/dav/' });
      return res.end();
    }

    if (!this.authorized(req)) return json(401, { message: 'Unauthorized' });

    // DAV-Wurzel und Principal: current-user-principal bzw. Home-Sets
    if (req.method === 'PROPFIND' && (p === '/remote.php/dav/' || p === '/remote.php/dav' || p === `/remote.php/dav/principals/users/${this.userId}/`)) {
      this.discoveryRequests++;
      const principal = `/remote.php/dav/principals/users/${this.userId}/`;
      const props =
        p === principal
          ? `<cal:calendar-home-set><d:href>/remote.php/dav/calendars/${this.userId}/</d:href></cal:calendar-home-set>` +
            `<card:addressbook-home-set><d:href>/remote.php/dav/addressbooks/users/${this.userId}/</d:href></card:addressbook-home-set>`
          : `<d:current-user-principal><d:href>${principal}</d:href></d:current-user-principal>`;
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end(
        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:response><d:href>${p}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      );
    }

    if (req.method === 'GET' && p === '/ocs/v2.php/cloud/user') return ocs({ id: this.userId, displayname: 'Anna' });
    if (req.method === 'GET' && p === '/ocs/v2.php/cloud/capabilities') {
      return ocs({
        capabilities: {
          files_sharing: {
            public: {
              enabled: true,
              password: { enforced: this.policy.passwordEnforced },
              expire_date: { enabled: this.policy.expireEnforced, enforced: this.policy.expireEnforced, days: this.policy.expireDays },
            },
          },
        },
      });
    }
    if (req.method === 'DELETE' && p === '/ocs/v2.php/core/apppassword') {
      this.revoked.push(this.appPassword);
      return ocs([]);
    }

    if (p === '/ocs/v2.php/apps/files_sharing/api/v1/shares' && req.method === 'POST') {
      const f = form();
      if (!this.files.has(f.path)) return ocs(null, 404, 'Wrong path, file/folder does not exist');
      if (this.policy.passwordEnforced && !f.password) return ocs(null, 403, 'Passwords are enforced for link and mail shares');
      const id = String(this.shareSeq++);
      this.shares.push({ id, path: f.path, form: f, updates: [] });
      return ocs({ id, url: `${this.url}/s/share${id}`, expiration: f.expireDate ? `${f.expireDate} 00:00:00` : null });
    }
    const upd = /^\/ocs\/v2\.php\/apps\/files_sharing\/api\/v1\/shares\/(\w+)$/.exec(p);
    if (upd && req.method === 'PUT') {
      const share = this.shares.find((s) => s.id === upd[1]);
      if (!share) return ocs(null, 404, 'Wrong share ID');
      share.updates.push(form());
      return ocs({ id: share.id });
    }
    if (upd && req.method === 'DELETE') {
      const i = this.shares.findIndex((s) => s.id === upd[1]);
      if (i < 0) return ocs(null, 404, 'Wrong share ID');
      this.shares.splice(i, 1);
      return ocs([]);
    }

    const pim = /^\/remote\.php\/dav\/(calendars|addressbooks\/users)\/([^/]+)\/(?:([^/]+)\/(?:([^/]+))?)?$/.exec(p);
    if (pim) return this.handlePim(req, res, pim[1] === 'calendars' ? 'cal' : 'card', pim[2], pim[3], pim[4], body);

    const dav = /^\/remote\.php\/dav\/files\/([^/]+)(\/.*)?$/.exec(p);
    if (dav) {
      if (dav[1] !== this.userId) return json(403, {});
      const path = (dav[2] ?? '/').replace(/\/$/, '') || '/';
      const parent = path.slice(0, path.lastIndexOf('/')) || '/';
      const parentOk = parent === '/' || this.folders.has(parent);
      switch (req.method) {
        case 'MKCOL':
          if (this.folders.has(path)) return json(405, {});
          if (!parentOk) return json(409, {});
          this.folders.add(path);
          return json(201, {});
        case 'PROPFIND': {
          const isFolder = path === '/' || this.folders.has(path);
          if (!isFolder && !this.files.has(path)) return json(404, {});
          const entries = [path];
          if (isFolder && req.headers.depth === '1') {
            const childOf = (x: string) => x !== path && (x.slice(0, x.lastIndexOf('/')) || '/') === path;
            entries.push(...[...this.folders].filter(childOf), ...[...this.files.keys()].filter(childOf));
          }
          const href = (x: string) =>
            `/remote.php/dav/files/${encodeURIComponent(this.userId)}/${x.split('/').filter(Boolean).map(encodeURIComponent).join('/')}${x === '/' || this.folders.has(x) ? '/' : ''}`;
          const xml = entries
            .map((x) => {
              const f = this.files.get(x);
              const prop = f
                ? `<d:resourcetype/><d:getcontentlength>${f.content.length}</d:getcontentlength><d:getcontenttype>${f.contentType}</d:getcontenttype>`
                : '<d:resourcetype><d:collection/></d:resourcetype>';
              return `<d:response><d:href>${href(x)}</d:href><d:propstat><d:prop>${prop}<d:getlastmodified>Mon, 07 Dec 2026 10:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
            })
            .join('');
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`);
        }
        case 'GET': {
          const f = this.files.get(path);
          if (!f) return json(404, {});
          res.writeHead(200, { 'Content-Type': f.contentType || 'application/octet-stream', 'Content-Length': String(f.content.length) });
          return res.end(f.content);
        }
        case 'PUT':
          if (this.failNextUpload) {
            const status = this.failNextUpload;
            this.failNextUpload = null;
            return json(status, {});
          }
          if (!parentOk) return json(409, {});
          this.files.set(path, { content: body, contentType: String(req.headers['content-type'] ?? '') });
          return json(201, {});
        case 'DELETE':
          this.files.delete(path);
          return json(204, {});
      }
    }
    json(404, { message: `Mock: ${req.method} ${p}` });
  }

  /** Pfad eines Objekts (wie ihn die Nextcloud in href liefert) */
  davHref(kind: 'cal' | 'card', coll: string, name?: string) {
    const base = kind === 'cal' ? `/remote.php/dav/calendars/${this.userId}/` : `/remote.php/dav/addressbooks/users/${this.userId}/`;
    return `${base}${coll}/${name ?? ''}`;
  }

  private handlePim(req: http.IncomingMessage, res: http.ServerResponse, kind: 'cal' | 'card', user: string, coll?: string, name?: string, body = Buffer.alloc(0)) {
    const send = (status: number, xml = '', headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/xml; charset=utf-8', ...headers });
      res.end(xml);
    };
    if (user !== this.userId) return send(403);
    const store = kind === 'cal' ? this.calendars : this.addressbooks;
    const ms = (inner: string) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:x1="http://apple.com/ns/ical/">${inner}</d:multistatus>`;
    const ok = (href: string, props: string) => `<d:response><d:href>${encodeURI(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;

    // Home: Sammlungen auflisten
    if (!coll) {
      if (req.method !== 'PROPFIND') return send(405);
      const home = kind === 'cal' ? `/remote.php/dav/calendars/${this.userId}/` : `/remote.php/dav/addressbooks/users/${this.userId}/`;
      let inner = ok(home, '<d:resourcetype><d:collection/></d:resourcetype>');
      for (const [id, c] of store) {
        const type = kind === 'cal' ? '<cal:calendar/>' : '<card:addressbook/>';
        const privs = c.readOnly ? '<d:privilege><d:read/></d:privilege>' : '<d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege>';
        const comps = kind === 'cal' ? `<cal:supported-calendar-component-set><cal:comp name="${c.todoOnly ? 'VTODO' : 'VEVENT'}"/></cal:supported-calendar-component-set>` : '';
        inner += ok(
          this.davHref(kind, id),
          `<d:resourcetype><d:collection/>${type}</d:resourcetype><d:displayname>${xmlEsc(c.displayname)}</d:displayname><cs:getctag>ctag-${c.ctag}</cs:getctag>${c.color ? `<x1:calendar-color>${c.color}FF</x1:calendar-color>` : ''}${comps}<d:current-user-privilege-set>${privs}</d:current-user-privilege-set>`,
        );
      }
      return send(207, ms(inner));
    }

    const c = store.get(coll);
    if (!c) return send(404);
    const dataTag = kind === 'cal' ? 'cal:calendar-data' : 'card:address-data';

    if (!name) {
      // eine einzelne Sammlung (z.B. direkt eingegebene Kalender-URL)
      if (req.method === 'PROPFIND') {
        const type = kind === 'cal' ? '<cal:calendar/>' : '<card:addressbook/>';
        const comps = kind === 'cal' ? '<cal:supported-calendar-component-set><cal:comp name="VEVENT"/></cal:supported-calendar-component-set>' : '';
        return send(207, ms(ok(this.davHref(kind, coll), `<d:resourcetype><d:collection/>${type}</d:resourcetype><d:displayname>${xmlEsc(c.displayname)}</d:displayname><cs:getctag>ctag-${c.ctag}</cs:getctag>${comps}`)));
      }
      if (req.method !== 'REPORT') return send(405);
      this.reports++;
      const uid = /<c:text-match[^>]*>([^<]*)<\/c:text-match>/.exec(body.toString('utf8'))?.[1];
      let inner = '';
      for (const [n, o] of c.objects) {
        if (uid && !o.data.includes(`UID:${uid}`)) continue;
        inner += ok(this.davHref(kind, coll, n), `<d:getetag>${xmlEsc(o.etag)}</d:getetag><${dataTag}>${xmlEsc(o.data)}</${dataTag}>`);
      }
      return send(207, ms(inner));
    }

    const obj = c.objects.get(name);
    const ifMatch = req.headers['if-match'];
    const ifNone = req.headers['if-none-match'];
    switch (req.method) {
      case 'GET':
        if (!obj) return send(404);
        res.writeHead(200, { 'Content-Type': kind === 'cal' ? 'text/calendar' : 'text/vcard', ETag: obj.etag });
        return res.end(obj.data);
      case 'PUT': {
        if (c.readOnly) return send(403);
        if (ifNone === '*' && obj) return send(412);
        if (ifMatch && ifMatch !== '*' && (!obj || obj.etag !== ifMatch)) return send(412);
        const etag = `"e${this.etagSeq++}"`;
        c.objects.set(name, { data: body.toString('utf8'), etag });
        c.ctag++;
        return send(obj ? 204 : 201, '', { ETag: etag });
      }
      case 'DELETE':
        if (c.readOnly) return send(403);
        if (!obj) return send(404);
        if (ifMatch && ifMatch !== '*' && obj.etag !== ifMatch) return send(412);
        c.objects.delete(name);
        c.ctag++;
        return send(204);
      case 'MOVE': {
        if (!obj) return send(404);
        const dest = /\/remote\.php\/dav\/(?:calendars|addressbooks\/users)\/[^/]+\/([^/]+)\/([^/]+)$/.exec(decodeURIComponent(new URL(String(req.headers.destination)).pathname));
        const target = dest && store.get(dest[1]);
        if (!dest || !target || target.readOnly) return send(403);
        target.objects.set(dest[2], obj);
        c.objects.delete(name);
        c.ctag++;
        target.ctag++;
        return send(201);
      }
    }
    return send(405);
  }
}
