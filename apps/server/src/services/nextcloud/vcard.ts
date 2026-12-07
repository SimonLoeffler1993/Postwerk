import { randomUUID } from 'node:crypto';
import ICAL from 'ical.js';
import type { ContactInput, ContactNameDTO, PostalAddressDTO, TypedValue } from '@postwerk/shared';
import { badRequest } from '../../lib/errors.js';
import { PRODID } from './ical.js';

type Component = InstanceType<typeof ICAL.Component>;
type Property = InstanceType<typeof ICAL.Property>;

export interface ParsedContact {
  uid: string;
  fn: string;
  name: ContactNameDTO;
  org: string;
  title: string;
  emails: TypedValue[];
  phones: TypedValue[];
  addresses: PostalAddressDTO[];
  birthday: string | null;
  url: string;
  note: string;
  groups: string[];
  photo: string | null;
  /** Kontaktgruppe (KIND:group) statt Person */
  isGroup: boolean;
}

export function parseVcard(raw: string): Component {
  let comp: Component;
  try {
    comp = new ICAL.Component(ICAL.parse(raw));
  } catch {
    throw badRequest('Kontaktdaten konnten nicht gelesen werden');
  }
  if (comp.name !== 'vcard') throw badRequest('Keine Kontaktdaten');
  return comp;
}

const str = (v: unknown): string => (Array.isArray(v) ? v.map(str).filter(Boolean).join(', ') : v === null || v === undefined ? '' : String(v));

/** TYPE-Parameter ohne technische Werte (internet, pref, voice) */
function typeOf(p: Property): string {
  const raw = p.getParameter('type');
  const list = (Array.isArray(raw) ? raw : raw ? [raw] : []).flatMap((t) => String(t).split(',')).map((t) => t.trim().toLowerCase());
  return list.find((t) => !['internet', 'pref', 'voice', 'x400'].includes(t)) ?? '';
}

function structured(p: Property | null, n: number): string[] {
  const v = p?.getFirstValue();
  const arr = Array.isArray(v) ? v.map(str) : typeof v === 'string' ? v.split(';') : [];
  while (arr.length < n) arr.push('');
  return arr;
}

function photoOf(comp: Component): string | null {
  const p = comp.getFirstProperty('photo');
  if (!p) return null;
  const v = str(p.getFirstValue());
  if (!v) return null;
  if (/^(data:|https?:)/i.test(v)) return v;
  // vCard 3.0: ENCODING=b;TYPE=JPEG
  const type = String(p.getParameter('type') ?? 'jpeg').toLowerCase();
  return `data:image/${type === 'jpg' ? 'jpeg' : type};base64,${v.replace(/\s+/g, '')}`;
}

function birthdayOf(comp: Component): string | null {
  const p = comp.getFirstProperty('bday');
  if (!p) return null;
  const raw = p.toICALString().split(':').slice(1).join(':').trim();
  let m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(raw);
  if (m) return m[1] === '1604' ? `--${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`;
  m = /^--(\d{2})-?(\d{2})/.exec(raw);
  return m ? `--${m[1]}-${m[2]}` : null;
}

export function contactFields(comp: Component): ParsedContact {
  const n = structured(comp.getFirstProperty('n'), 5);
  const name: ContactNameDTO = { family: n[0], given: n[1], additional: n[2], prefix: n[3], suffix: n[4] };
  const fn = str(comp.getFirstPropertyValue('fn')) || [name.prefix, name.given, name.additional, name.family, name.suffix].filter(Boolean).join(' ');
  const org = structured(comp.getFirstProperty('org'), 1).filter(Boolean).join(', ');
  return {
    uid: str(comp.getFirstPropertyValue('uid')),
    fn,
    name,
    org,
    title: str(comp.getFirstPropertyValue('title')),
    emails: comp.getAllProperties('email').map((p) => ({ type: typeOf(p), value: str(p.getFirstValue()).replace(/^mailto:/i, '') })).filter((e) => e.value),
    phones: comp.getAllProperties('tel').map((p) => ({ type: typeOf(p), value: str(p.getFirstValue()).replace(/^tel:/i, '') })).filter((e) => e.value),
    addresses: comp.getAllProperties('adr').map((p) => {
      const a = structured(p, 7);
      // Felder: Postfach; Adresszusatz; Straße; Ort; Region; PLZ; Land
      return { type: typeOf(p), street: [a[2], a[1]].filter(Boolean).join('\n'), city: a[3], region: a[4], postcode: a[5], country: a[6] };
    }),
    birthday: birthdayOf(comp),
    url: str(comp.getFirstPropertyValue('url')),
    note: str(comp.getFirstPropertyValue('note')),
    groups: comp.getAllProperties('categories').flatMap((p) => p.getValues().map(str)).filter(Boolean),
    photo: photoOf(comp),
    isGroup: str(comp.getFirstPropertyValue('kind')).toLowerCase() === 'group' || str(comp.getFirstPropertyValue('x-addressbookserver-kind')).toLowerCase() === 'group',
  };
}

function setText(comp: Component, name: string, value: string) {
  if (value) comp.updatePropertyWithValue(name, value);
  else comp.removeAllProperties(name);
}

function typed(comp: Component, name: string, items: { type: string; value: unknown }[], extraType?: string) {
  // vorhandene Parameter (z.B. PREF) bleiben bei gleichem Wert erhalten
  const old = new Map(comp.getAllProperties(name).map((p) => [JSON.stringify(p.getFirstValue()), p] as const));
  comp.removeAllProperties(name);
  for (const it of items) {
    const key = JSON.stringify(it.value);
    const prev = old.get(key);
    const p = prev && typeOf(prev) === it.type.toLowerCase() ? prev : new ICAL.Property(name, comp);
    if (p !== prev) {
      p.setValue(it.value as string);
      const types = [extraType, it.type.toUpperCase()].filter(Boolean) as string[];
      if (types.length) p.setParameter('type', types.length === 1 ? types[0] : types);
    }
    comp.addProperty(p);
  }
}

/** Eingaben in eine (bestehende) vCard schreiben; unbekannte Eigenschaften bleiben erhalten */
export function applyContact(existing: Component | null, input: ContactInput): { vcard: string; uid: string } {
  const comp = existing ?? new ICAL.Component('vcard');
  if (!existing) {
    comp.updatePropertyWithValue('version', '3.0');
    comp.updatePropertyWithValue('prodid', PRODID);
    comp.updatePropertyWithValue('uid', randomUUID());
  }
  const n = input.name;
  const fn = input.fn || [n.prefix, n.given, n.additional, n.family, n.suffix].filter(Boolean).join(' ') || input.org || input.emails[0]?.value || '';
  if (!fn) throw badRequest('Bitte einen Namen, eine Firma oder eine E-Mail-Adresse angeben');
  comp.updatePropertyWithValue('fn', fn);
  comp.removeAllProperties('n');
  const np = new ICAL.Property('n', comp);
  np.setValue([n.family, n.given, n.additional, n.prefix, n.suffix] as unknown as string);
  comp.addProperty(np);

  if (input.org) {
    comp.removeAllProperties('org');
    const op = new ICAL.Property('org', comp);
    op.setValue([input.org] as unknown as string);
    comp.addProperty(op);
  } else comp.removeAllProperties('org');
  setText(comp, 'title', input.title);
  setText(comp, 'url', input.url);
  setText(comp, 'note', input.note);

  typed(comp, 'email', input.emails, 'INTERNET');
  typed(comp, 'tel', input.phones);
  typed(
    comp,
    'adr',
    input.addresses.map((a) => ({ type: a.type, value: ['', '', a.street, a.city, a.region, a.postcode, a.country] })),
  );

  comp.removeAllProperties('bday');
  if (input.birthday) {
    const p = new ICAL.Property('bday', comp);
    if (input.birthday.startsWith('--')) {
      // Geburtstag ohne Jahr: Nextcloud-Konvention für vCard 3.0
      p.resetType('date');
      p.setValue(ICAL.VCardTime.fromDateAndOrTimeString(`1604-${input.birthday.slice(2).replace(/^-/, '')}`, 'date'));
      p.setParameter('x-apple-omit-year', '1604');
    } else {
      p.resetType('date');
      p.setValue(ICAL.VCardTime.fromDateAndOrTimeString(input.birthday, 'date'));
    }
    comp.addProperty(p);
  }

  comp.removeAllProperties('categories');
  if (input.groups.length) {
    const p = new ICAL.Property('categories', comp);
    p.setValues(input.groups);
    comp.addProperty(p);
  }
  comp.updatePropertyWithValue('rev', new Date().toISOString().replace(/\.\d{3}/, ''));
  return { vcard: comp.toString(), uid: str(comp.getFirstPropertyValue('uid')) };
}
