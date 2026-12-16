import type { AddressbookDTO, ContactDTO, ContactHitDTO, ContactInput, PlaceDTO, PostalAddressDTO } from '@postwerk/shared';
import { badRequest, HttpError } from '../../lib/errors.js';
import { decodeId, decodeSourceId, encodeId, encodeSourceId, text, type DavClient, type DavResource } from './dav.js';
import type { PimSources } from '../dav/sources.js';
import { applyContact, contactFields, parseVcard, type ParsedContact } from './vcard.js';

const REFRESH_MS = 60_000;

interface Book {
  dto: AddressbookDTO;
  href: string;
  ctag: string;
  /** Quelle ('nc' oder ID des DAV-Kontos) */
  source: string;
  dav: DavClient;
}

type Log = { warn: (obj: object, msg: string) => void };

/** Schlüssel eines Adressbuchs im Zwischenspeicher (Pfade sind nur je Quelle eindeutig) */
const bookKey = (b: { source: string; href: string }) => `${b.source}|${b.href}`;

interface CachedContact {
  href: string;
  etag: string;
  raw: string;
  fields: ParsedContact;
}

interface UserCache {
  at: number;
  books: Book[];
  contacts: Map<string, { ctag: string; items: CachedContact[] }>;
}

/** Schreibrecht aus current-user-privilege-set (fehlt die Angabe: beschreibbar) */
export function readOnlyFrom(props: Record<string, unknown>): boolean {
  const set = props['current-user-privilege-set'] as { privilege?: Record<string, unknown>[] } | undefined;
  if (!set?.privilege) return false;
  return !set.privilege.some((p) => 'write' in p || 'all' in p || 'write-content' in p);
}

/** Anschrift einzeilig: „Musterstr. 1, 12345 Berlin“, Land nur im Ausland */
function postalLine(a: PostalAddressDTO): string {
  const country = /^(deutschland|germany|de)$/i.test(a.country.trim()) ? '' : a.country;
  return [a.street.replace(/\s*[\r\n]+\s*/g, ', '), `${a.postcode} ${a.city}`, country]
    .map((s) => s.trim())
    .filter(Boolean)
    .join(', ');
}

const SYSTEM_BOOK = /z-server-generated--system/;

/** Kontakte aus CardDAV – Nextcloud und fremde CardDAV-Konten –, mit Zwischenspeicher pro Benutzer */
export class ContactsService {
  private cache = new Map<string, UserCache>();
  /** laufende Aktualisierungen (verhindert parallele Abrufe) */
  private loading = new Map<string, Promise<UserCache>>();

  constructor(
    private pim: PimSources,
    private log?: Log,
  ) {}

  invalidate(userId: string) {
    const c = this.cache.get(userId);
    if (c) c.at = 0;
  }

  forget(userId: string) {
    this.cache.delete(userId);
  }

  private async load(userId: string, force = false): Promise<UserCache> {
    const cur = this.cache.get(userId);
    if (cur && !force && Date.now() - cur.at < REFRESH_MS) return cur;
    const running = this.loading.get(userId);
    if (running) return running;
    const p = this.refresh(userId, cur).finally(() => this.loading.delete(userId));
    this.loading.set(userId, p);
    return p;
  }

  private async refresh(userId: string, cur: UserCache | undefined): Promise<UserCache> {
    const sources = (await this.pim.sources(userId)).filter((s) => s.card?.addressbookHome);
    if (!sources.length) throw badRequest('Keine Adressbücher verbunden');
    const books: Book[] = [];
    const contacts = new Map<string, { ctag: string; items: CachedContact[] }>();
    const results = await Promise.allSettled(sources.map((s) => this.refreshSource(s.key, s.name, s.card!, cur)));
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        books.push(...r.value.books);
        for (const [k, v] of r.value.contacts) contacts.set(k, v);
        return;
      }
      this.log?.warn({ err: r.reason, source: sources[i].name }, 'Adressbücher konnten nicht geladen werden');
      // nicht erreichbar: bisherigen Stand dieser Quelle behalten
      for (const b of cur?.books ?? []) {
        if (b.source !== sources[i].key) continue;
        books.push(b);
        const old = cur?.contacts.get(bookKey(b));
        if (old) contacts.set(bookKey(b), old);
      }
    });
    if (!books.length && results.every((r) => r.status === 'rejected')) throw (results[0] as PromiseRejectedResult).reason;
    const next: UserCache = { at: Date.now(), books, contacts };
    this.cache.set(userId, next);
    return next;
  }

  private async refreshSource(source: string, sourceName: string, dav: DavClient, cur: UserCache | undefined) {
    const res = await dav.propfind(
      dav.addressbookHome!,
      '1',
      '<d:resourcetype/><d:displayname/><cs:getctag/><d:sync-token/><d:current-user-privilege-set/>',
    );
    const books: Book[] = res
      .filter((r) => r.props.resourcetype && typeof r.props.resourcetype === 'object' && 'addressbook' in (r.props.resourcetype as object))
      .map((r) => {
        const href = r.href.endsWith('/') ? r.href : `${r.href}/`;
        return {
          href,
          source,
          dav,
          ctag: text(r.props.getctag) || text(r.props['sync-token']),
          dto: {
            id: encodeSourceId(source, href),
            name: text(r.props.displayname) || (SYSTEM_BOOK.test(r.href) ? 'System' : decodeURIComponent(r.href.split('/').filter(Boolean).pop() ?? '')),
            readOnly: SYSTEM_BOOK.test(r.href) || readOnlyFrom(r.props),
            source: sourceName,
          },
        };
      });
    const contacts = new Map<string, { ctag: string; items: CachedContact[] }>();
    for (const b of books) {
      const old = cur?.contacts.get(bookKey(b));
      if (old && old.ctag && old.ctag === b.ctag) {
        contacts.set(bookKey(b), old);
        continue;
      }
      contacts.set(bookKey(b), { ctag: b.ctag, items: await this.fetchBook(dav, b.href) });
    }
    return { books, contacts };
  }

  private async fetchBook(dav: DavClient, href: string): Promise<CachedContact[]> {
    const res: DavResource[] = await dav.report(
      href,
      '<card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop><card:filter><card:prop-filter name="FN"/></card:filter></card:addressbook-query>',
    );
    const out: CachedContact[] = [];
    for (const r of res) {
      const raw = text(r.props['address-data']);
      if (!raw) continue;
      try {
        out.push({ href: r.href, etag: text(r.props.getetag), raw, fields: contactFields(parseVcard(raw)) });
      } catch {
        // fehlerhafte vCards überspringen
      }
    }
    return out;
  }

  private toDTO(book: Book, c: CachedContact, withPhoto: boolean): ContactDTO {
    const { isGroup: _g, photo, ...f } = c.fields;
    return { ...f, id: encodeId(c.href), addressbookId: book.dto.id, etag: c.etag, photo: withPhoto ? photo : null, readOnly: book.dto.readOnly };
  }

  async addressbooks(userId: string): Promise<AddressbookDTO[]> {
    const c = await this.load(userId, true);
    return c.books.map((b) => b.dto);
  }

  private book(c: UserCache, bookId: string): Book {
    const { source, href } = decodeSourceId(bookId);
    const b = c.books.find((x) => x.href === href && x.source === source);
    if (!b) throw new HttpError(404, 'Adressbuch nicht gefunden', 'not_found');
    return b;
  }

  async list(userId: string, bookId?: string): Promise<ContactDTO[]> {
    const c = await this.load(userId);
    const books = bookId ? [this.book(c, bookId)] : c.books;
    const out: ContactDTO[] = [];
    for (const b of books) {
      for (const item of c.contacts.get(bookKey(b))?.items ?? []) if (!item.fields.isGroup) out.push(this.toDTO(b, item, false));
    }
    return out.sort((a, b) => a.fn.localeCompare(b.fn, 'de', { sensitivity: 'base' }));
  }

  async get(userId: string, bookId: string, id: string): Promise<ContactDTO> {
    const c = await this.load(userId);
    const b = this.book(c, bookId);
    const href = decodeId(id, b.href);
    const item = c.contacts.get(bookKey(b))?.items.find((x) => x.href === href);
    if (!item) throw new HttpError(404, 'Kontakt nicht gefunden', 'not_found');
    return this.toDTO(b, item, true);
  }

  /** Empfänger-Vorschläge: Name, Firma, E-Mail */
  async search(userId: string, q: string, limit = 10): Promise<ContactHitDTO[]> {
    const needle = q.trim().toLowerCase();
    if (!needle) return [];
    const c = await this.load(userId);
    const hits: (ContactHitDTO & { score: number })[] = [];
    const seen = new Set<string>();
    for (const b of c.books) {
      for (const item of c.contacts.get(bookKey(b))?.items ?? []) {
        const f = item.fields;
        if (f.isGroup) continue;
        const nameMatch = f.fn.toLowerCase().includes(needle) || f.org.toLowerCase().includes(needle);
        for (const e of f.emails) {
          const addr = e.value.toLowerCase();
          if (seen.has(addr) || (!nameMatch && !addr.includes(needle))) continue;
          seen.add(addr);
          const score = f.fn.toLowerCase().startsWith(needle) || addr.startsWith(needle) ? 0 : 1;
          hits.push({ name: f.fn || undefined, address: e.value, contactId: encodeId(item.href), addressbookId: b.dto.id, score });
        }
      }
    }
    return hits
      .sort((a, b) => a.score - b.score || (a.name ?? a.address).localeCompare(b.name ?? b.address, 'de'))
      .slice(0, limit)
      .map(({ score: _s, ...h }) => h);
  }

  /** Orts-Vorschläge für Termine: Anschriften, gesucht über Name, Firma und Anschrift */
  async searchPlaces(userId: string, q: string, limit = 5): Promise<PlaceDTO[]> {
    const words = q.toLowerCase().split(/[\s,]+/).filter(Boolean);
    if (!words.length) return [];
    const c = await this.load(userId);
    const hits = new Map<string, PlaceDTO>();
    for (const b of c.books) {
      for (const { fields: f } of c.contacts.get(bookKey(b))?.items ?? []) {
        if (f.isGroup) continue;
        for (const a of f.addresses) {
          const label = postalLine(a);
          const haystack = `${f.fn} ${f.org} ${label}`.toLowerCase();
          if (!label || hits.has(label) || !words.every((w) => haystack.includes(w))) continue;
          hits.set(label, { label, detail: f.fn || f.org || undefined });
        }
      }
    }
    return [...hits.values()].sort((a, b) => (a.detail ?? '').localeCompare(b.detail ?? '', 'de')).slice(0, limit);
  }

  /** Kontakt zu einer E-Mail-Adresse (für „Kontakt anzeigen“) */
  async findByEmail(userId: string, address: string): Promise<ContactDTO | null> {
    const c = await this.load(userId);
    const needle = address.toLowerCase();
    for (const b of c.books) {
      for (const item of c.contacts.get(bookKey(b))?.items ?? []) {
        if (item.fields.emails.some((e) => e.value.toLowerCase() === needle)) return this.toDTO(b, item, false);
      }
    }
    return null;
  }

  private writableBook(c: UserCache, bookId: string): Book {
    const b = this.book(c, bookId);
    if (b.dto.readOnly) throw new HttpError(403, 'Dieses Adressbuch ist schreibgeschützt', 'forbidden');
    return b;
  }

  async create(userId: string, bookId: string, input: ContactInput): Promise<ContactDTO> {
    const c = await this.load(userId);
    const b = this.writableBook(c, bookId);
    const { vcard, uid } = applyContact(null, input);
    const href = `${b.href}${uid}.vcf`;
    await b.dav.put(href, vcard, 'text/vcard', null);
    this.invalidate(userId);
    return this.get(userId, bookId, encodeId(href));
  }

  async update(userId: string, bookId: string, id: string, input: ContactInput, etag?: string): Promise<ContactDTO> {
    const c = await this.load(userId);
    const b = this.writableBook(c, bookId);
    const href = decodeId(id, b.href);
    const cur = await b.dav.get(href);
    if (etag && cur.etag && etag !== cur.etag) throw new HttpError(409, 'Der Kontakt wurde inzwischen geändert – bitte neu laden', 'conflict');
    const { vcard } = applyContact(parseVcard(cur.body), input);
    await b.dav.put(href, vcard, 'text/vcard', cur.etag || '*');
    this.invalidate(userId);
    return this.get(userId, bookId, id);
  }

  async remove(userId: string, bookId: string, id: string): Promise<void> {
    const c = await this.load(userId);
    const b = this.writableBook(c, bookId);
    await b.dav.delete(decodeId(id, b.href));
    this.invalidate(userId);
  }
}
