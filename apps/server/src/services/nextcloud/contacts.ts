import type { AddressbookDTO, ContactDTO, ContactHitDTO, ContactInput } from '@postwerk/shared';
import { HttpError } from '../../lib/errors.js';
import { DavClient, decodeId, encodeId, text, type DavResource } from './dav.js';
import type { NextcloudService } from './index.js';
import { applyContact, contactFields, parseVcard, type ParsedContact } from './vcard.js';

const REFRESH_MS = 60_000;

interface Book {
  dto: AddressbookDTO;
  href: string;
  ctag: string;
}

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

const SYSTEM_BOOK = /z-server-generated--system/;

/** Kontakte aus den CardDAV-Adressbüchern der Nextcloud, mit Zwischenspeicher pro Benutzer */
export class ContactsService {
  private cache = new Map<string, UserCache>();
  /** laufende Aktualisierungen (verhindert parallele Abrufe) */
  private loading = new Map<string, Promise<UserCache>>();

  constructor(private nc: NextcloudService) {}

  private async dav(userId: string) {
    const l = await this.nc.requireLink(userId);
    return { dav: new DavClient(l.client), settings: l.settings };
  }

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
    const { dav } = await this.dav(userId);
    const res = await dav.propfind(
      dav.addressbookHome,
      '1',
      '<d:resourcetype/><d:displayname/><cs:getctag/><d:sync-token/><d:current-user-privilege-set/>',
    );
    const books: Book[] = res
      .filter((r) => r.props.resourcetype && typeof r.props.resourcetype === 'object' && 'addressbook' in (r.props.resourcetype as object))
      .map((r) => ({
        href: r.href.endsWith('/') ? r.href : `${r.href}/`,
        ctag: text(r.props.getctag) || text(r.props['sync-token']),
        dto: {
          id: encodeId(r.href.endsWith('/') ? r.href : `${r.href}/`),
          name: text(r.props.displayname) || (SYSTEM_BOOK.test(r.href) ? 'System' : decodeURIComponent(r.href.split('/').filter(Boolean).pop() ?? '')),
          readOnly: SYSTEM_BOOK.test(r.href) || readOnlyFrom(r.props),
        },
      }));
    const contacts = new Map<string, { ctag: string; items: CachedContact[] }>();
    for (const b of books) {
      const old = cur?.contacts.get(b.href);
      if (old && old.ctag && old.ctag === b.ctag) {
        contacts.set(b.href, old);
        continue;
      }
      const items = await this.fetchBook(dav, b.href);
      contacts.set(b.href, { ctag: b.ctag, items });
    }
    const next: UserCache = { at: Date.now(), books, contacts };
    this.cache.set(userId, next);
    return next;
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
    const href = decodeId(bookId, '/');
    const b = c.books.find((x) => x.href === href);
    if (!b) throw new HttpError(404, 'Adressbuch nicht gefunden', 'not_found');
    return b;
  }

  async list(userId: string, bookId?: string): Promise<ContactDTO[]> {
    const c = await this.load(userId);
    const books = bookId ? [this.book(c, bookId)] : c.books;
    const out: ContactDTO[] = [];
    for (const b of books) {
      for (const item of c.contacts.get(b.href)?.items ?? []) if (!item.fields.isGroup) out.push(this.toDTO(b, item, false));
    }
    return out.sort((a, b) => a.fn.localeCompare(b.fn, 'de', { sensitivity: 'base' }));
  }

  async get(userId: string, bookId: string, id: string): Promise<ContactDTO> {
    const c = await this.load(userId);
    const b = this.book(c, bookId);
    const href = decodeId(id, b.href);
    const item = c.contacts.get(b.href)?.items.find((x) => x.href === href);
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
      for (const item of c.contacts.get(b.href)?.items ?? []) {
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

  /** Kontakt zu einer E-Mail-Adresse (für „Kontakt anzeigen“) */
  async findByEmail(userId: string, address: string): Promise<ContactDTO | null> {
    const c = await this.load(userId);
    const needle = address.toLowerCase();
    for (const b of c.books) {
      for (const item of c.contacts.get(b.href)?.items ?? []) {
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
    const { dav } = await this.dav(userId);
    const c = await this.load(userId);
    const b = this.writableBook(c, bookId);
    const { vcard, uid } = applyContact(null, input);
    const href = `${b.href}${uid}.vcf`;
    await dav.put(href, vcard, 'text/vcard', null);
    this.invalidate(userId);
    return this.get(userId, bookId, encodeId(href));
  }

  async update(userId: string, bookId: string, id: string, input: ContactInput, etag?: string): Promise<ContactDTO> {
    const { dav } = await this.dav(userId);
    const c = await this.load(userId);
    const b = this.writableBook(c, bookId);
    const href = decodeId(id, b.href);
    const cur = await dav.get(href);
    if (etag && cur.etag && etag !== cur.etag) throw new HttpError(409, 'Der Kontakt wurde inzwischen geändert – bitte neu laden', 'conflict');
    const { vcard } = applyContact(parseVcard(cur.body), input);
    await dav.put(href, vcard, 'text/vcard', cur.etag || '*');
    this.invalidate(userId);
    return this.get(userId, bookId, id);
  }

  async remove(userId: string, bookId: string, id: string): Promise<void> {
    const { dav } = await this.dav(userId);
    const c = await this.load(userId);
    const b = this.writableBook(c, bookId);
    await dav.delete(decodeId(id, b.href));
    this.invalidate(userId);
  }
}
