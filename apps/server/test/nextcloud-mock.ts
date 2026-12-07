import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Minimaler Nextcloud-Server für Tests: Login Flow v2, OCS (Benutzer, Capabilities, Freigaben,
 * App-Passwort) und WebDAV (MKCOL, PROPFIND, PUT, DELETE).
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

    if (!this.authorized(req)) return json(401, { message: 'Unauthorized' });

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
      const id = String(this.shares.length + 1);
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
        case 'PROPFIND':
          return json(this.folders.has(path) || this.files.has(path) ? 207 : 404, {});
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
}
