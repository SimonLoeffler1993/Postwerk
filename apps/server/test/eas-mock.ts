/**
 * In-Process-Mock eines Exchange-ActiveSync-Servers für Tests.
 * Bildet die für Postwerk nötigen Befehle mit echtem SyncKey-Verhalten nach.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { child, children, decode, el, encode, num, text, type WNode } from '../src/mail/eas/wbxml.js';

export interface MockMessage {
  id: string;
  folder: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  read: boolean;
  flagged: boolean;
  verb: number;
  mime: string;
  hasAttachment: boolean;
  cc?: string;
}

interface MockFolder {
  id: string;
  parent: string;
  name: string;
  type: number;
}

interface SyncState {
  folder: string;
  known: Map<string, { read: boolean; flagged: boolean; verb: number }>;
}

export interface MockOptions {
  user?: string;
  pass?: string;
  versions?: string;
  /** maximale Ping-Wartezeit im Mock (ms) */
  pingWaitMs?: number;
  /** Server-IDs nur je Ordner eindeutig (1, 2, 3 … wie IMAP-UIDs) statt mit vorangestellter Ordner-ID */
  idsPerFolder?: boolean;
}

const key = () => randomBytes(6).toString('hex');

export function mimeOf(m: { subject: string; from: string; to: string; date: string; body?: string; attachment?: { name: string; content: string } }) {
  const head = `From: ${m.from}\r\nTo: ${m.to}\r\nSubject: ${m.subject}\r\nDate: ${new Date(m.date).toUTCString()}\r\nMessage-ID: <${key()}@mock>\r\nMIME-Version: 1.0\r\n`;
  if (!m.attachment) return `${head}Content-Type: text/plain; charset=utf-8\r\n\r\n${m.body ?? 'Hallo'}\r\n`;
  const b = 'BOUNDARY42';
  return (
    `${head}Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n` +
    `--${b}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${m.body ?? 'Hallo'}\r\n` +
    `--${b}\r\nContent-Type: text/plain; name="${m.attachment.name}"\r\nContent-Disposition: attachment; filename="${m.attachment.name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
    `${Buffer.from(m.attachment.content).toString('base64')}\r\n--${b}--\r\n`
  );
}

export class MockEasServer {
  app: FastifyInstance;
  url = '';
  readonly user: string;
  readonly pass: string;
  versions: string;
  pingWaitMs: number;

  folders = new Map<string, MockFolder>();
  messages = new Map<string, MockMessage>();
  sent: { cmd: string; mime: string; source?: { folder: string; item: string } }[] = [];
  policyKey = '3021996045';
  tempKey = '1307199584';
  provisionCount = 0;
  commands: string[] = [];
  /** false = Server ohne Search-Befehl */
  searchSupported = true;
  /** letzte Suchanfrage (FreeText) */
  lastSearch = '';

  /** ab so vielen übertragenen Nachrichten antwortet Sync mit Status 5 (Serverfehler) */
  syncFailsAfter = Infinity;

  private hierarchyKey = '';
  private hierarchyStates = new Map<string, Map<string, string>>();
  private syncStates = new Map<string, SyncState>();
  private nextId = 100;
  private readonly idsPerFolder: boolean;
  private folderCounters = new Map<string, number>();
  private events = new EventEmitter();

  constructor(opts: MockOptions = {}) {
    this.user = opts.user ?? 'anna';
    this.pass = opts.pass ?? 'geheim';
    this.versions = opts.versions ?? '12.1,14.0,14.1,16.0,16.1';
    this.pingWaitMs = opts.pingWaitMs ?? 1500;
    this.idsPerFolder = opts.idsPerFolder ?? false;
    this.events.setMaxListeners(100);
    for (const f of [
      { id: '1', parent: '0', name: 'Posteingang', type: 2 },
      { id: '2', parent: '0', name: 'Entwürfe', type: 3 },
      { id: '3', parent: '0', name: 'Gelöschte Elemente', type: 4 },
      { id: '4', parent: '0', name: 'Gesendete Elemente', type: 5 },
      { id: '5', parent: '0', name: 'Kalender', type: 8 },
      { id: '6', parent: '0', name: 'Junk-E-Mail', type: 12 },
      { id: '7', parent: '1', name: 'Projekte', type: 12 },
    ]) {
      this.folders.set(f.id, f);
    }
    this.app = Fastify({ logger: false, bodyLimit: 50 * 1024 * 1024 });
    this.app.addContentTypeParser('application/vnd.ms-sync.wbxml', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    this.routes();
  }

  async start() {
    await this.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = this.app.server.address() as { port: number };
    this.url = `http://127.0.0.1:${addr.port}`;
    return this;
  }

  async stop() {
    this.events.emit('stop');
    await this.app.close();
  }

  /** interne ID: immer `ordner:nummer` */
  private newId(folder: string) {
    if (!this.idsPerFolder) return `${folder}:${this.nextId++}`;
    const n = (this.folderCounters.get(folder) ?? 0) + 1;
    this.folderCounters.set(folder, n);
    return `${folder}:${n}`;
  }

  /** ID, wie sie der Client sieht – und zurück */
  private wire(id: string) {
    return this.idsPerFolder ? id.slice(id.indexOf(':') + 1) : id;
  }
  private local(folder: string | undefined, id: string) {
    return this.idsPerFolder ? `${folder}:${id}` : id;
  }

  /* ---------------- Testhelfer ---------------- */

  deliver(folder: string, m: { subject: string; from?: string; to?: string; cc?: string; date?: string; body?: string; attachment?: { name: string; content: string }; read?: boolean }) {
    const id = this.newId(folder);
    const msg: MockMessage = {
      id,
      folder,
      subject: m.subject,
      from: m.from ?? '"Bernd Beispiel" <bernd@example.org>',
      to: m.to ?? 'anna@example.org',
      date: m.date ?? new Date().toISOString(),
      read: m.read ?? false,
      flagged: false,
      verb: 0,
      mime: '',
      hasAttachment: !!m.attachment,
      cc: m.cc,
    };
    msg.mime = mimeOf({ ...msg, body: m.body, attachment: m.attachment });
    this.messages.set(id, msg);
    this.events.emit('change', folder);
    return msg;
  }

  inFolder(folder: string) {
    return [...this.messages.values()].filter((m) => m.folder === folder);
  }

  /** alle Sync-Zustände vergessen (simuliert Server-Reset → Status 3) */
  forgetSyncStates() {
    this.syncStates.clear();
  }

  touch(folder: string) {
    this.events.emit('change', folder);
  }

  /* ---------------- HTTP ---------------- */

  private routes() {
    const path = '/Microsoft-Server-ActiveSync';
    this.app.addHook('onRequest', async (req, reply) => {
      const auth = req.headers.authorization ?? '';
      const ok = auth === `Basic ${Buffer.from(`${this.user}:${this.pass}`).toString('base64')}`;
      if (!ok) return reply.code(401).header('WWW-Authenticate', 'Basic realm="eas"').send();
    });
    this.app.options(path, async (_req, reply) => {
      reply.header('MS-ASProtocolVersions', this.versions);
      reply.header('MS-ASProtocolCommands', 'Sync,SendMail,SmartReply,FolderSync,FolderCreate,FolderDelete,FolderUpdate,MoveItems,Ping,ItemOperations,Provision');
      return '';
    });
    this.app.post(path, async (req, reply) => {
      const q = req.query as Record<string, string>;
      const cmd = q.Cmd;
      this.commands.push(cmd);
      if (!q.DeviceId || q.DeviceType !== 'Postwerk' || q.User !== this.user) return reply.code(400).send();
      if (cmd !== 'Provision' && req.headers['x-ms-policykey'] !== this.policyKey) return reply.code(449).send();
      const body = Buffer.isBuffer(req.body) && req.body.length ? decode(req.body) : null;
      const out = await this.handle(cmd, body);
      if (!out) return reply.code(200).send();
      return reply.header('Content-Type', 'application/vnd.ms-sync.wbxml').send(encode(out));
    });
  }

  private async handle(cmd: string, b: WNode | null): Promise<WNode | null> {
    switch (cmd) {
      case 'Provision':
        return this.provision(b!);
      case 'FolderSync':
        return this.folderSync(b!);
      case 'FolderCreate':
      case 'FolderUpdate':
      case 'FolderDelete':
        return this.folderChange(cmd, b!);
      case 'Sync':
        return this.sync(b!);
      case 'Search':
        return this.search(b!);
      case 'ItemOperations':
        return this.itemOps(b!);
      case 'MoveItems':
        return this.moveItems(b!);
      case 'SendMail':
      case 'SmartReply':
        return this.compose(cmd, b!);
      case 'Ping':
        return this.ping(b!);
      default:
        return null;
    }
  }

  private provision(b: WNode): WNode {
    this.provisionCount++;
    const sentKey = text(b, 'Provision:Policies', 'Provision:Policy', 'Provision:PolicyKey');
    if (sentKey === this.tempKey) {
      return el(
        'Provision:Provision',
        el('Provision:Status', 1),
        el('Provision:Policies', el('Provision:Policy', el('Provision:PolicyType', 'MS-EAS-Provisioning-WBXML'), el('Provision:Status', 1), el('Provision:PolicyKey', this.policyKey))),
      );
    }
    return el(
      'Provision:Provision',
      el('Settings:DeviceInformation', el('Settings:Status', 1)),
      el('Provision:Status', 1),
      el(
        'Provision:Policies',
        el(
          'Provision:Policy',
          el('Provision:PolicyType', 'MS-EAS-Provisioning-WBXML'),
          el('Provision:Status', 1),
          el('Provision:PolicyKey', this.tempKey),
          el('Provision:Data', el('Provision:EASProvisionDoc')),
        ),
      ),
    );
  }

  private hierarchySnapshot() {
    return new Map([...this.folders.values()].map((f) => [f.id, `${f.parent}|${f.name}|${f.type}`]));
  }

  private newHierarchyKey() {
    this.hierarchyKey = key();
    this.hierarchyStates.set(this.hierarchyKey, this.hierarchySnapshot());
    return this.hierarchyKey;
  }

  private folderNode(tag: string, f: MockFolder) {
    return el(
      tag,
      el('FolderHierarchy:ServerId', f.id),
      el('FolderHierarchy:ParentId', f.parent),
      el('FolderHierarchy:DisplayName', f.name),
      el('FolderHierarchy:Type', f.type),
    );
  }

  private folderSync(b: WNode): WNode {
    const k = text(b, 'FolderHierarchy:SyncKey') ?? '0';
    const before = k === '0' ? new Map<string, string>() : this.hierarchyStates.get(k);
    if (!before) return el('FolderHierarchy:FolderSync', el('FolderHierarchy:Status', 9));
    const now = this.hierarchySnapshot();
    const changes: WNode[] = [];
    for (const [id, sig] of now) {
      if (!before.has(id)) changes.push(this.folderNode('FolderHierarchy:Add', this.folders.get(id)!));
      else if (before.get(id) !== sig) changes.push(this.folderNode('FolderHierarchy:Update', this.folders.get(id)!));
    }
    for (const id of before.keys()) if (!now.has(id)) changes.push(el('FolderHierarchy:Delete', el('FolderHierarchy:ServerId', id)));
    return el(
      'FolderHierarchy:FolderSync',
      el('FolderHierarchy:Status', 1),
      el('FolderHierarchy:SyncKey', this.newHierarchyKey()),
      el('FolderHierarchy:Changes', el('FolderHierarchy:Count', changes.length), changes),
    );
  }

  private folderChange(cmd: string, b: WNode): WNode {
    const tag = `FolderHierarchy:${cmd}`;
    const k = text(b, 'FolderHierarchy:SyncKey');
    if (k !== this.hierarchyKey) return el(tag, el('FolderHierarchy:Status', 9));
    let serverId: string | undefined;
    if (cmd === 'FolderCreate') {
      const name = text(b, 'FolderHierarchy:DisplayName')!;
      const parent = text(b, 'FolderHierarchy:ParentId') ?? '0';
      if ([...this.folders.values()].some((f) => f.parent === parent && f.name === name)) return el(tag, el('FolderHierarchy:Status', 2));
      serverId = String(this.nextId++);
      this.folders.set(serverId, { id: serverId, parent, name, type: num(b, 'FolderHierarchy:Type') ?? 12 });
    } else if (cmd === 'FolderUpdate') {
      const f = this.folders.get(text(b, 'FolderHierarchy:ServerId')!);
      if (!f) return el(tag, el('FolderHierarchy:Status', 4));
      f.name = text(b, 'FolderHierarchy:DisplayName') ?? f.name;
      f.parent = text(b, 'FolderHierarchy:ParentId') ?? f.parent;
    } else {
      const id = text(b, 'FolderHierarchy:ServerId')!;
      if (!this.folders.delete(id)) return el(tag, el('FolderHierarchy:Status', 4));
      for (const m of this.inFolder(id)) this.messages.delete(m.id);
    }
    return el(tag, el('FolderHierarchy:Status', 1), el('FolderHierarchy:SyncKey', this.newHierarchyKey()), serverId && el('FolderHierarchy:ServerId', serverId));
  }

  private appData(m: MockMessage, withBody: boolean, tag = 'AirSync:ApplicationData') {
    const preview = m.mime.split('\r\n\r\n').slice(1).join('\n').replace(/--BOUNDARY42[\s\S]*?\r\n\r\n/, '').slice(0, 255);
    return el(
      tag,
      el('Email:To', m.to),
      m.cc ? el('Email:Cc', m.cc) : null,
      el('Email:From', m.from),
      el('Email:Subject', m.subject),
      el('Email:DateReceived', m.date),
      el('Email:Read', m.read ? 1 : 0),
      m.flagged ? el('Email:Flag', el('Email:FlagStatus', 2)) : el('Email:Flag'),
      withBody && el('AirSyncBase:Body', el('AirSyncBase:Type', 1), el('AirSyncBase:EstimatedDataSize', m.mime.length), el('AirSyncBase:Truncated', 1), el('AirSyncBase:Data', preview)),
      m.hasAttachment &&
        el('AirSyncBase:Attachments', el('AirSyncBase:Attachment', el('AirSyncBase:DisplayName', 'datei.txt'), el('AirSyncBase:FileReference', `${m.id}:0`), el('AirSyncBase:Method', 1))),
      el('Email:MessageClass', 'IPM.Note'),
      m.verb ? el('Email2:LastVerbExecuted', m.verb) : null,
    );
  }

  private sync(b: WNode): WNode | null {
    const coll = child(b, 'AirSync:Collections', 'AirSync:Collection')!;
    const k = text(coll, 'AirSync:SyncKey')!;
    const folder = text(coll, 'AirSync:CollectionId')!;
    const wrap = (...c: (WNode | null)[]) => el('AirSync:Sync', el('AirSync:Collections', el('AirSync:Collection', ...c)));
    if (!this.folders.has(folder)) return wrap(el('AirSync:CollectionId', folder), el('AirSync:Status', 8));

    if (k === '0') {
      const nk = key();
      this.syncStates.set(nk, { folder, known: new Map() });
      return wrap(el('AirSync:SyncKey', nk), el('AirSync:CollectionId', folder), el('AirSync:Status', 1));
    }
    const st = this.syncStates.get(k);
    if (!st || st.folder !== folder) return wrap(el('AirSync:SyncKey', '0'), el('AirSync:CollectionId', folder), el('AirSync:Status', 3));
    const known = new Map(st.known);
    const responses: WNode[] = [];
    const asMoves = text(coll, 'AirSync:DeletesAsMoves') !== '0';

    for (const c of child(coll, 'AirSync:Commands')?.children ?? []) {
      const sid = text(c, 'AirSync:ServerId');
      const m = sid ? this.messages.get(this.local(folder, sid)) : undefined;
      if (c.tag === 'AirSync:Change') {
        if (!m || m.folder !== folder) {
          responses.push(el('AirSync:Change', el('AirSync:ServerId', sid ?? ''), el('AirSync:Status', 8)));
          continue;
        }
        const d = child(c, 'AirSync:ApplicationData');
        if (child(d, 'Email:Read')) m.read = text(d, 'Email:Read') === '1';
        if (child(d, 'Email:Flag')) m.flagged = text(d, 'Email:Flag', 'Email:FlagStatus') === '2';
        known.set(m.id, { read: m.read, flagged: m.flagged, verb: m.verb });
      } else if (c.tag === 'AirSync:Delete') {
        if (!m) continue;
        known.delete(m.id);
        if (asMoves && folder !== '3') {
          this.messages.delete(m.id);
          const nid = this.newId('3');
          this.messages.set(nid, { ...m, id: nid, folder: '3' });
        } else this.messages.delete(m.id);
      } else if (c.tag === 'AirSync:Add') {
        const d = child(c, 'AirSync:ApplicationData');
        const nid = this.newId(folder);
        const html = text(d, 'AirSyncBase:Body', 'AirSyncBase:Data') ?? '';
        const att = child(d, 'AirSyncBase:Attachments', 'AirSyncBase:Add');
        const msg: MockMessage = {
          id: nid,
          folder,
          subject: text(d, 'Email:Subject') ?? '',
          from: 'anna@example.org',
          to: text(d, 'Email:To') ?? '',
          date: new Date().toISOString(),
          read: true,
          flagged: false,
          verb: 0,
          mime: '',
          hasAttachment: !!att,
        };
        msg.mime = mimeOf({
          ...msg,
          body: html,
          attachment: att ? { name: text(att, 'AirSyncBase:DisplayName')!, content: child(att, 'AirSyncBase:Content')!.value!.toString() } : undefined,
        });
        (msg as MockMessage & { bcc?: string }).bcc = text(d, 'Email2:Bcc');
        this.messages.set(nid, msg);
        known.set(nid, { read: true, flagged: false, verb: 0 });
        responses.push(el('AirSync:Add', el('AirSync:ClientId', text(c, 'AirSync:ClientId')!), el('AirSync:ServerId', this.wire(nid)), el('AirSync:Status', 1)));
      }
    }

    const window = num(coll, 'AirSync:WindowSize') ?? 100;
    const withBody = !!child(coll, 'AirSync:Options', 'AirSyncBase:BodyPreference');
    const cmds: WNode[] = [];
    const current = this.inFolder(folder).sort((a, b) => b.date.localeCompare(a.date));
    if (st.known.size >= this.syncFailsAfter && current.some((m) => !known.has(m.id))) {
      return wrap(el('AirSync:CollectionId', folder), el('AirSync:Status', 5));
    }
    let more = false;
    for (const m of current) {
      const prev = known.get(m.id);
      if (!prev) {
        if (cmds.length >= window) {
          more = true;
          break;
        }
        cmds.push(el('AirSync:Add', el('AirSync:ServerId', this.wire(m.id)), this.appData(m, withBody)));
        known.set(m.id, { read: m.read, flagged: m.flagged, verb: m.verb });
      } else if (prev.read !== m.read || prev.flagged !== m.flagged || prev.verb !== m.verb) {
        cmds.push(
          el(
            'AirSync:Change',
            el('AirSync:ServerId', this.wire(m.id)),
            el('AirSync:ApplicationData', el('Email:Read', m.read ? 1 : 0), m.flagged ? el('Email:Flag', el('Email:FlagStatus', 2)) : el('Email:Flag'), m.verb ? el('Email2:LastVerbExecuted', m.verb) : null),
          ),
        );
        known.set(m.id, { read: m.read, flagged: m.flagged, verb: m.verb });
      }
    }
    if (!more) {
      const ids = new Set(current.map((m) => m.id));
      for (const id of [...known.keys()]) {
        if (!ids.has(id)) {
          cmds.push(el('AirSync:Delete', el('AirSync:ServerId', this.wire(id))));
          known.delete(id);
        }
      }
    }

    // Wie Exchange: ohne Änderungen und eigene Befehle eine leere Antwort
    if (!cmds.length && !responses.length && !more) return null;
    const nk = key();
    this.syncStates.set(nk, { folder, known });
    return wrap(
      el('AirSync:SyncKey', nk),
      el('AirSync:CollectionId', folder),
      el('AirSync:Status', 1),
      more ? el('AirSync:MoreAvailable') : null,
      responses.length ? el('AirSync:Responses', responses) : null,
      cmds.length ? el('AirSync:Commands', cmds) : null,
    );
  }

  /** Volltextsuche: alle Wörter müssen irgendwo in der Nachricht stehen; Treffer ohne ServerId wie bei Exchange */
  private search(b: WNode): WNode {
    if (!this.searchSupported) return el('Search:Search', el('Search:Status', 3));
    const store = child(b, 'Search:Store');
    const q = child(store, 'Search:Query', 'Search:And');
    const folder = text(q, 'AirSync:CollectionId');
    this.lastSearch = text(q, 'Search:FreeText') ?? '';
    const words = [...this.lastSearch.matchAll(/"([^"]+)"|\S+/g)].map((m) => (m[1] ?? m[0]).toLowerCase());
    const [from, to] = (text(store, 'Search:Options', 'Search:Range') ?? '0-99').split('-').map(Number);
    const after = text(q, 'Search:GreaterThan', 'Search:Value');
    const before = text(q, 'Search:LessThan', 'Search:Value');
    const hits = [...this.messages.values()]
      .filter((m) => !folder || m.folder === folder)
      .filter((m) => words.every((w) => `${m.mime}\n${m.cc ?? ''}`.toLowerCase().includes(w)))
      .filter((m) => (!after || m.date > after) && (!before || m.date < before))
      .sort((x, y) => y.date.localeCompare(x.date));
    const page = hits.slice(from, to + 1);
    return el(
      'Search:Search',
      el('Search:Status', 1),
      el(
        'Search:Response',
        el(
          'Search:Store',
          el('Search:Status', 1),
          page.length
            ? page.map((m) =>
                el('Search:Result', el('AirSync:Class', 'Email'), el('Search:LongId', `long-${m.id}`), el('AirSync:CollectionId', m.folder), this.appData(m, true, 'Search:Properties')),
              )
            : el('Search:Result'),
          page.length ? [el('Search:Range', `${from}-${from + page.length - 1}`), el('Search:Total', hits.length)] : null,
        ),
      ),
    );
  }

  private itemOps(b: WNode): WNode {
    const f = child(b, 'ItemOperations:Fetch')!;
    const serverId = text(f, 'AirSync:ServerId');
    const sid = serverId !== undefined ? this.local(text(f, 'AirSync:CollectionId'), serverId) : text(f, 'Search:LongId')!.replace(/^long-/, '');
    const m = this.messages.get(sid);
    if (!m) {
      return el('ItemOperations:ItemOperations', el('ItemOperations:Status', 1), el('ItemOperations:Response', el('ItemOperations:Fetch', el('ItemOperations:Status', 6))));
    }
    const type = num(f, 'ItemOperations:Options', 'AirSyncBase:BodyPreference', 'AirSyncBase:Type');
    if (type !== 4) throw new Error('Mock erwartet MIME-Abruf');
    return el(
      'ItemOperations:ItemOperations',
      el('ItemOperations:Status', 1),
      el(
        'ItemOperations:Response',
        el(
          'ItemOperations:Fetch',
          el('ItemOperations:Status', 1),
          el('AirSync:CollectionId', m.folder),
          el('AirSync:ServerId', this.wire(m.id)),
          el('AirSync:Class', 'Email'),
          el('ItemOperations:Properties', el('Email:Read', m.read ? 1 : 0), el('AirSyncBase:Body', el('AirSyncBase:Type', 4), el('AirSyncBase:Data', m.mime))),
        ),
      ),
    );
  }

  private moveItems(b: WNode): WNode {
    const out: WNode[] = [];
    for (const mv of children(b, 'Move:Move')) {
      const src = text(mv, 'Move:SrcMsgId')!;
      const dst = text(mv, 'Move:DstFldId')!;
      const m = this.messages.get(this.local(text(mv, 'Move:SrcFldId'), src));
      if (!m || m.folder !== text(mv, 'Move:SrcFldId')) {
        out.push(el('Move:Response', el('Move:SrcMsgId', src), el('Move:Status', 1)));
        continue;
      }
      if (!this.folders.has(dst)) {
        out.push(el('Move:Response', el('Move:SrcMsgId', src), el('Move:Status', 2)));
        continue;
      }
      this.messages.delete(m.id);
      const nid = this.newId(dst);
      this.messages.set(nid, { ...m, id: nid, folder: dst });
      out.push(el('Move:Response', el('Move:SrcMsgId', src), el('Move:Status', 3), el('Move:DstMsgId', this.wire(nid))));
    }
    return el('Move:MoveItems', out);
  }

  private compose(cmd: string, b: WNode): WNode | null {
    const mime = child(b, 'ComposeMail:Mime')!.value!.toString('utf8');
    const src = child(b, 'ComposeMail:Source');
    const source = src ? { folder: text(src, 'ComposeMail:FolderId')!, item: text(src, 'ComposeMail:ItemId')! } : undefined;
    if (source) {
      const orig = this.messages.get(this.local(source.folder, source.item));
      if (!orig) return el(`ComposeMail:${cmd}`, el('ComposeMail:Status', 150));
      orig.verb = 1;
    }
    this.sent.push({ cmd, mime, source });
    if (child(b, 'ComposeMail:SaveInSentItems')) {
      const subject = /^Subject: (.*)$/m.exec(mime)?.[1] ?? '';
      this.deliver('4', { subject, read: true, to: /^To: (.*)$/m.exec(mime)?.[1] ?? '', from: 'anna@example.org' });
    }
    return null;
  }

  private ping(b: WNode): Promise<WNode> {
    const hb = num(b, 'Ping:HeartbeatInterval') ?? 480;
    const ids = children(child(b, 'Ping:Folders'), 'Ping:Folder').map((f) => text(f, 'Ping:Id')!);
    return new Promise((resolve) => {
      const done = (res: WNode) => {
        clearTimeout(t);
        this.events.off('change', onChange);
        this.events.off('stop', onStop);
        resolve(res);
      };
      const onChange = (folder: string) => {
        if (ids.includes(folder)) done(el('Ping:Ping', el('Ping:Status', 2), el('Ping:Folders', el('Ping:Folder', folder))));
      };
      const onStop = () => done(el('Ping:Ping', el('Ping:Status', 1)));
      const t = setTimeout(() => done(el('Ping:Ping', el('Ping:Status', 1))), Math.min(hb * 1000, this.pingWaitMs));
      this.events.on('change', onChange);
      this.events.on('stop', onStop);
    });
  }
}
