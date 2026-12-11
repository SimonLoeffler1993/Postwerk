import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  BookUser,
  Building2,
  Cake,
  Globe,
  Lock,
  Mail,
  MapPin,
  NotebookText,
  Pencil,
  Phone,
  Plus,
  Search,
  Tag,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type { ContactDTO, ContactInput } from '@postwerk/shared';
import { useAddressbooks, useContact, useContacts, useDeleteContact, usePim, useSaveContact } from '../api/hooks';
import { TitleBar } from '../components/TitleBar';
import { AppSwitcher } from '../components/AppSwitcher';
import { SettingsDialog } from '../components/SettingsDialog';
import { PimNotConnected } from '../components/PimNotConnected';
import { Avatar, Spinner } from '../components/primitives';
import { confirmDialog, toast } from '../store/ui';
import { useIsMobile } from '../lib/useIsMobile';
import { useComposeTo, groupBySource } from '../lib/pim';
import { locale } from '../lib/format';

const ALL = 'all';
const TYPES = ['home', 'work', 'cell', 'fax', 'other'] as const;

function initial(c: ContactDTO) {
  const ch = (c.name.family || c.fn || c.org || c.emails[0]?.value || '#').trim().charAt(0).toLocaleUpperCase();
  return /\p{L}/u.test(ch) ? ch : '#';
}

function sortKey(c: ContactDTO) {
  return (c.name.family || c.fn || c.org || c.emails[0]?.value || '').toLocaleLowerCase();
}

function formatBirthday(b: string, t: (k: string) => string) {
  if (b.startsWith('--')) {
    const [m, d] = b.slice(2).split('-').map(Number);
    return `${new Date(2000, m - 1, d).toLocaleDateString(locale(), { day: 'numeric', month: 'long' })} (${t('contacts.birthdayNoYear')})`;
  }
  return new Date(`${b}T00:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' });
}

export function ContactsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { book = ALL, contactId } = useParams();
  const isMobile = useIsMobile();
  const pim = usePim();
  const connected = !!pim.data?.contacts;
  const books = useAddressbooks(connected);
  const contacts = useContacts(connected);
  const [q, setQ] = useState('');
  const [mobileView, setMobileView] = useState<'folders' | 'list' | 'message'>('list');

  useEffect(() => {
    if (isMobile) setMobileView(contactId ? 'message' : 'list');
  }, [contactId, isMobile]);

  const defaultBook = useMemo(() => {
    const writable = books.data?.filter((b) => !b.readOnly) ?? [];
    return writable.find((b) => b.id === pim.data?.settings.defaultAddressbook) ?? writable[0];
  }, [books.data, pim.data]);

  const visible = useMemo(() => {
    const needle = q.trim().toLocaleLowerCase();
    return (contacts.data ?? [])
      .filter((c) => book === ALL || c.addressbookId === book)
      .filter(
        (c) =>
          !needle ||
          c.fn.toLocaleLowerCase().includes(needle) ||
          c.org.toLocaleLowerCase().includes(needle) ||
          c.emails.some((e) => e.value.toLowerCase().includes(needle)) ||
          c.phones.some((p) => p.value.replace(/\s/g, '').includes(needle.replace(/\s/g, ''))),
      )
      .sort((a, b) => sortKey(a).localeCompare(sortKey(b), locale()));
  }, [contacts.data, book, q]);

  const go = (b: string, id?: string, search?: string) => navigate(`/contacts/${encodeURIComponent(b)}${id ? `/${encodeURIComponent(id)}` : ''}${search ?? ''}`);
  const newContact = () => {
    const target = book !== ALL && books.data?.some((b) => b.id === book && !b.readOnly) ? book : defaultBook?.id;
    if (target) go(target, 'new');
  };

  const view = isMobile ? mobileView : undefined;
  let groupLetter = '';

  return (
    <div className="app">
      <TitleBar section="contacts" sideSwitch={connected} />
      {!pim.data ? (
        <div className="center-fill">
          <Spinner large />
        </div>
      ) : !connected ? (
        <div className="workspace">
          <section className="panel" style={{ flex: 1 }}>
            <PimNotConnected />
          </section>
        </div>
      ) : (
        <div className="workspace" data-view={view}>
          <aside className="panel nav-panel" style={{ width: 240, flex: 'none' }}>
            <nav className="nav">
              <div style={{ padding: '4px 4px 8px' }}>
                <button className="btn primary" style={{ width: '100%' }} onClick={newContact} disabled={!defaultBook}>
                  <UserPlus size={16} /> {t('contacts.newContact')}
                </button>
              </div>
              <div className="nav-section-title">{t('contacts.title')}</div>
              <div
                className={`folder${book === ALL ? ' selected' : ''}`}
                style={{ paddingLeft: 8 }}
                onClick={() => {
                  go(ALL);
                  setMobileView('list');
                }}
              >
                <span className="f-icon">
                  <Users size={16} />
                </span>
                <span className="f-name">{t('contacts.all')}</span>
                <span className="f-count muted">{contacts.data?.length ?? ''}</span>
              </div>
              {groupBySource(books.data ?? []).flatMap(([source, list], _i, all) => [
                ...(all.length > 1 ? [<div key={`src:${source}`} className="nav-section-title">{source}</div>] : []),
                ...list.map((b) => (
                <div
                  key={b.id}
                  className={`folder${book === b.id ? ' selected' : ''}`}
                  style={{ paddingLeft: 8 }}
                  onClick={() => {
                    go(b.id);
                    setMobileView('list');
                  }}
                >
                  <span className="f-icon">
                    <BookUser size={16} />
                  </span>
                  <span className="f-name">{b.name}</span>
                  {b.readOnly && (
                    <span className="f-lock" title={t('pim.readOnly')}>
                      <Lock size={12} />
                    </span>
                  )}
                </div>
                )),
              ])}
            </nav>
          <AppSwitcher section="contacts" variant="rail" />
          </aside>
          <div className="right-area">
            <section className="panel list-panel" style={{ width: isMobile ? undefined : 340, flex: isMobile ? 1 : 'none' }}>
              <div className="list-header">
                <div className="contact-search">
                  <Search size={15} />
                  <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('contacts.search')} aria-label={t('contacts.search')} />
                  {q && (
                    <button className="icon-btn" onClick={() => setQ('')} aria-label={t('common.close')}>
                      <X size={14} />
                    </button>
                  )}
                </div>
              </div>
              <div className="list-scroll">
                {contacts.isLoading && (
                  <div className="center-fill" style={{ padding: 24 }}>
                    <Spinner />
                  </div>
                )}
                {contacts.error && <div className="alert" style={{ margin: 12 }}>{(contacts.error as Error).message}</div>}
                {contacts.data && !visible.length && <p className="muted" style={{ padding: '12px 16px' }}>{t('contacts.empty')}</p>}
                {visible.map((c) => {
                  const letter = initial(c);
                  const header = letter !== groupLetter ? (groupLetter = letter) : null;
                  return (
                    <div key={c.id}>
                      {header && <div className="list-group">{header}</div>}
                      <div className={`contact-row${c.id === contactId ? ' selected' : ''}`} onClick={() => go(book, c.id)}>
                        <Avatar name={c.fn} email={c.emails[0]?.value} size={34} />
                        <div className="c-text">
                          <div className="c-name">{c.fn || c.emails[0]?.value}</div>
                          <div className="c-sub">{c.org || c.emails[0]?.value || c.phones[0]?.value || ''}</div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
            {(!isMobile || view === 'message') && (
              <section className="panel reader-panel" style={{ flex: 1 }}>
                {isMobile && (
                  <div className="mobile-back">
                    <button className="btn ghost small" onClick={() => go(book)}>
                      <ArrowLeft size={16} /> {t('common.back')}
                    </button>
                  </div>
                )}
                {contactId === 'new' ? (
                  <ContactEditor key={`new-${book}`} book={book} onDone={(c) => (c ? go(c.addressbookId, c.id) : go(book))} />
                ) : contactId && book !== ALL ? (
                  <ContactDetail key={contactId} book={book} id={contactId} onDeleted={() => go(book)} />
                ) : contactId ? (
                  <ContactDetail
                    key={contactId}
                    book={contacts.data?.find((c) => c.id === contactId)?.addressbookId ?? ''}
                    id={contactId}
                    onDeleted={() => go(book)}
                  />
                ) : (
                  <div className="center-fill muted">
                    <BookUser size={40} strokeWidth={1.2} />
                    <p>{t('contacts.noSelection')}</p>
                  </div>
                )}
              </section>
            )}
          </div>
        </div>
      )}
      {isMobile && connected && (
        <nav className="bottom-nav">
          <button className={view === 'folders' ? 'active' : ''} onClick={() => setMobileView('folders')}>
            <BookUser size={20} /> {t('contacts.addressbook')}
          </button>
          <button className="primary" onClick={newContact}>
            <Plus size={20} /> {t('contacts.newContact')}
          </button>
          <button className={view === 'list' ? 'active' : ''} onClick={() => go(book)}>
            <Users size={20} /> {t('contacts.title')}
          </button>
        </nav>
      )}
      <SettingsDialog />
    </div>
  );
}

/* ------------------------------ Einzelansicht ------------------------------ */

function ContactDetail({ book, id, onDeleted }: { book: string; id: string; onDeleted: () => void }) {
  const { t } = useTranslation();
  const { data: c, isLoading, error } = useContact(book || undefined, id);
  const [editing, setEditing] = useState(false);
  const del = useDeleteContact();
  const composeTo = useComposeTo();

  if (isLoading || !book)
    return (
      <div className="center-fill">
        <Spinner />
      </div>
    );
  if (error || !c) return <div className="alert" style={{ margin: 16 }}>{(error as Error | null)?.message ?? t('common.error')}</div>;
  if (editing) return <ContactEditor book={book} contact={c} onDone={() => setEditing(false)} />;

  const typeLabel = (type: string) => (type ? (t(`contacts.types.${type}`, { defaultValue: type }) as string) : '');
  const remove = async () => {
    if (!(await confirmDialog({ title: t('common.delete'), message: t('contacts.deleteConfirm', { name: c.fn }), danger: true, confirmLabel: t('common.delete') }))) return;
    try {
      await del.mutateAsync({ book, id: c.id });
      toast(t('contacts.deleted'));
      onDeleted();
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  return (
    <div className="contact-detail">
      <div className="contact-head">
        {c.photo ? <img className="contact-photo" src={c.photo} alt="" /> : <Avatar name={c.fn} email={c.emails[0]?.value} size={72} />}
        <div style={{ minWidth: 0, flex: 1 }}>
          <h1>{c.fn}</h1>
          {(c.title || c.org) && <div className="muted">{[c.title, c.org].filter(Boolean).join(' · ')}</div>}
        </div>
        <div className="contact-actions">
          {c.emails.length > 0 && (
            <button className="btn primary small" onClick={() => composeTo({ name: c.fn, address: c.emails[0].value })}>
              <Mail size={15} /> {t('contacts.writeMail')}
            </button>
          )}
          {!c.readOnly && (
            <>
              <button className="icon-btn" title={t('common.edit')} onClick={() => setEditing(true)}>
                <Pencil size={17} />
              </button>
              <button className="icon-btn" title={t('common.delete')} onClick={() => void remove()}>
                <Trash2 size={17} />
              </button>
            </>
          )}
        </div>
      </div>
      <dl className="contact-fields">
        {c.emails.map((e, i) => (
          <Field key={`e${i}`} icon={<Mail size={16} />} label={typeLabel(e.type) || t('contacts.email')}>
            <a href={`mailto:${e.value}`} onClick={(ev) => (ev.preventDefault(), composeTo({ name: c.fn, address: e.value }))}>
              {e.value}
            </a>
          </Field>
        ))}
        {c.phones.map((p, i) => (
          <Field key={`p${i}`} icon={<Phone size={16} />} label={typeLabel(p.type) || t('contacts.phone')}>
            <a href={`tel:${p.value.replace(/[^\d+]/g, '')}`}>{p.value}</a>
          </Field>
        ))}
        {c.addresses.map((a, i) => (
          <Field key={`a${i}`} icon={<MapPin size={16} />} label={typeLabel(a.type) || t('contacts.address')}>
            <span style={{ whiteSpace: 'pre-line' }}>{[a.street, [a.postcode, a.city].filter(Boolean).join(' '), a.region, a.country].filter(Boolean).join('\n')}</span>
          </Field>
        ))}
        {c.birthday && (
          <Field icon={<Cake size={16} />} label={t('contacts.birthday')}>
            {formatBirthday(c.birthday, t)}
          </Field>
        )}
        {c.org && (
          <Field icon={<Building2 size={16} />} label={t('contacts.org')}>
            {c.org}
          </Field>
        )}
        {c.url && (
          <Field icon={<Globe size={16} />} label={t('contacts.url')}>
            <a href={/^https?:/i.test(c.url) ? c.url : `https://${c.url}`} target="_blank" rel="noreferrer noopener">
              {c.url}
            </a>
          </Field>
        )}
        {c.groups.length > 0 && (
          <Field icon={<Tag size={16} />} label={t('contacts.groups')}>
            {c.groups.join(', ')}
          </Field>
        )}
        {c.note && (
          <Field icon={<NotebookText size={16} />} label={t('contacts.note')}>
            <span style={{ whiteSpace: 'pre-wrap' }}>{c.note}</span>
          </Field>
        )}
      </dl>
    </div>
  );
}

function Field({ icon, label, children }: { icon: React.ReactNode; label: string; children: React.ReactNode }) {
  return (
    <div className="contact-field">
      <dt>
        {icon}
        <span>{label}</span>
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

/* --------------------------------- Editor --------------------------------- */

type Draft = ContactInput;

function toDraft(c?: ContactDTO, prefill?: { name?: string | null; email?: string | null }): Draft {
  if (c) {
    const { fn, name, org, title, emails, phones, addresses, birthday, url, note, groups } = c;
    return { fn, name, org, title, emails, phones, addresses, birthday, url, note, groups };
  }
  const parts = (prefill?.name ?? '').trim().split(/\s+/).filter(Boolean);
  return {
    fn: '',
    name: { given: parts.slice(0, -1).join(' ') || (parts.length === 1 ? parts[0] : ''), family: parts.length > 1 ? parts[parts.length - 1] : '', additional: '', prefix: '', suffix: '' },
    org: '',
    title: '',
    emails: prefill?.email ? [{ type: '', value: prefill.email }] : [],
    phones: [],
    addresses: [],
    birthday: null,
    url: '',
    note: '',
    groups: [],
  };
}

function TypeSelect({ value, onChange, options = TYPES }: { value: string; onChange: (v: string) => void; options?: readonly string[] }) {
  const { t } = useTranslation();
  const opts = value && !options.includes(value) ? [value, ...options] : options;
  return (
    <select className="select" value={value} onChange={(e) => onChange(e.target.value)} aria-label={t('contacts.type')}>
      <option value="">—</option>
      {opts.map((o) => (
        <option key={o} value={o}>
          {t(`contacts.types.${o}`, { defaultValue: o }) as string}
        </option>
      ))}
    </select>
  );
}

function ContactEditor({ book, contact, onDone }: { book: string; contact?: ContactDTO; onDone: (c?: ContactDTO) => void }) {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const books = useAddressbooks();
  const save = useSaveContact();
  const [d, setD] = useState<Draft>(() => toDraft(contact, { name: params.get('name'), email: params.get('email') }));
  const [target, setTarget] = useState(contact?.addressbookId ?? book);
  const [groups, setGroups] = useState((contact?.groups ?? []).join(', '));
  const writable = books.data?.filter((b) => !b.readOnly) ?? [];
  const noYear = d.birthday?.startsWith('--') ?? false;

  useEffect(() => {
    if (!contact && (!target || target === ALL || !writable.some((b) => b.id === target)) && writable[0]) setTarget(writable[0].id);
  }, [contact, target, writable]);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));
  const setName = (k: keyof Draft['name'], v: string) => setD((x) => ({ ...x, name: { ...x.name, [k]: v } }));
  const list = <K extends 'emails' | 'phones' | 'addresses'>(k: K, i: number, patch: Partial<Draft[K][number]>) =>
    setD((x) => ({ ...x, [k]: x[k].map((it, j) => (j === i ? { ...it, ...patch } : it)) }));
  const removeAt = (k: 'emails' | 'phones' | 'addresses', i: number) => setD((x) => ({ ...x, [k]: x[k].filter((_, j) => j !== i) }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const input: Draft = {
      ...d,
      // Anzeigename neu bilden, wenn er dem bisher automatisch erzeugten entsprach
      fn: contact && d.fn === contact.fn && autoName(contact.name) === contact.fn ? '' : d.fn,
      emails: d.emails.filter((x) => x.value.trim()),
      phones: d.phones.filter((x) => x.value.trim()),
      addresses: d.addresses.filter((a) => [a.street, a.city, a.postcode, a.country, a.region].some((v) => v.trim())),
      groups: groups
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean),
    };
    try {
      const saved = await save.mutateAsync({ book: contact ? contact.addressbookId : target, id: contact?.id, input, etag: contact?.etag });
      toast(t('contacts.saved'));
      onDone(saved);
    } catch (err) {
      toast((err as Error).message, { kind: 'error' });
    }
  };

  return (
    <form className="contact-editor" onSubmit={(e) => void submit(e)}>
      <div className="contact-editor-head">
        <h2>{contact ? contact.fn || t('common.edit') : t('contacts.newContact')}</h2>
        <button type="button" className="btn ghost" onClick={() => onDone(contact)}>
          {t('common.cancel')}
        </button>
        <button type="submit" className="btn primary" disabled={save.isPending}>
          {save.isPending ? <Spinner /> : null} {t('common.save')}
        </button>
      </div>
      <div className="contact-editor-body">
        {!contact && writable.length > 1 && (
          <div className="field">
            <label>{t('contacts.addressbook')}</label>
            <select className="select" value={target} onChange={(e) => setTarget(e.target.value)}>
              {writable.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="row">
          <div className="field narrow">
            <label>{t('contacts.prefix')}</label>
            <input className="input" value={d.name.prefix} onChange={(e) => setName('prefix', e.target.value)} />
          </div>
          <div className="field">
            <label>{t('contacts.given')}</label>
            <input className="input" value={d.name.given} onChange={(e) => setName('given', e.target.value)} autoFocus={!contact} />
          </div>
          <div className="field">
            <label>{t('contacts.family')}</label>
            <input className="input" value={d.name.family} onChange={(e) => setName('family', e.target.value)} />
          </div>
        </div>
        <div className="row">
          <div className="field">
            <label>{t('contacts.org')}</label>
            <input className="input" value={d.org} onChange={(e) => set('org', e.target.value)} />
          </div>
          <div className="field">
            <label>{t('contacts.jobTitle')}</label>
            <input className="input" value={d.title} onChange={(e) => set('title', e.target.value)} />
          </div>
        </div>
        <div className="field">
          <label>{t('contacts.displayName')}</label>
          <input className="input" value={d.fn} placeholder={autoName(d.name) || d.org} onChange={(e) => set('fn', e.target.value)} />
        </div>

        <h4>{t('contacts.email')}</h4>
        {d.emails.map((x, i) => (
          <div className="row multi-row" key={i}>
            <div className="field narrow">
              <TypeSelect value={x.type} onChange={(v) => list('emails', i, { type: v })} options={['home', 'work', 'other']} />
            </div>
            <div className="field">
              <input className="input" type="email" value={x.value} onChange={(e) => list('emails', i, { value: e.target.value })} aria-label={t('contacts.email')} />
            </div>
            <button type="button" className="icon-btn" onClick={() => removeAt('emails', i)} aria-label={t('common.delete')}>
              <X size={16} />
            </button>
          </div>
        ))}
        <button type="button" className="btn ghost small" onClick={() => set('emails', [...d.emails, { type: '', value: '' }])}>
          <Plus size={14} /> {t('contacts.addEmail')}
        </button>

        <h4>{t('contacts.phone')}</h4>
        {d.phones.map((x, i) => (
          <div className="row multi-row" key={i}>
            <div className="field narrow">
              <TypeSelect value={x.type} onChange={(v) => list('phones', i, { type: v })} />
            </div>
            <div className="field">
              <input className="input" type="tel" value={x.value} onChange={(e) => list('phones', i, { value: e.target.value })} aria-label={t('contacts.phone')} />
            </div>
            <button type="button" className="icon-btn" onClick={() => removeAt('phones', i)} aria-label={t('common.delete')}>
              <X size={16} />
            </button>
          </div>
        ))}
        <button type="button" className="btn ghost small" onClick={() => set('phones', [...d.phones, { type: 'cell', value: '' }])}>
          <Plus size={14} /> {t('contacts.addPhone')}
        </button>

        <h4>{t('contacts.address')}</h4>
        {d.addresses.map((a, i) => (
          <div className="address-block" key={i}>
            <div className="row">
              <div className="field narrow">
                <TypeSelect value={a.type} onChange={(v) => list('addresses', i, { type: v })} options={['home', 'work', 'other']} />
              </div>
              <div className="field">
                <input className="input" placeholder={t('contacts.street')} value={a.street} onChange={(e) => list('addresses', i, { street: e.target.value })} />
              </div>
              <button type="button" className="icon-btn" onClick={() => removeAt('addresses', i)} aria-label={t('common.delete')}>
                <X size={16} />
              </button>
            </div>
            <div className="row">
              <div className="field narrow">
                <input className="input" placeholder={t('contacts.postcode')} value={a.postcode} onChange={(e) => list('addresses', i, { postcode: e.target.value })} />
              </div>
              <div className="field">
                <input className="input" placeholder={t('contacts.city')} value={a.city} onChange={(e) => list('addresses', i, { city: e.target.value })} />
              </div>
            </div>
            <div className="row">
              <div className="field">
                <input className="input" placeholder={t('contacts.region')} value={a.region} onChange={(e) => list('addresses', i, { region: e.target.value })} />
              </div>
              <div className="field">
                <input className="input" placeholder={t('contacts.country')} value={a.country} onChange={(e) => list('addresses', i, { country: e.target.value })} />
              </div>
            </div>
          </div>
        ))}
        <button
          type="button"
          className="btn ghost small"
          onClick={() => set('addresses', [...d.addresses, { type: 'home', street: '', city: '', region: '', postcode: '', country: '' }])}
        >
          <Plus size={14} /> {t('contacts.addAddress')}
        </button>

        <div className="row" style={{ marginTop: 16 }}>
          <div className="field">
            <label>{t('contacts.birthday')}</label>
            {noYear ? (
              <input
                className="input"
                placeholder="MM-TT"
                value={d.birthday!.slice(2)}
                onChange={(e) => set('birthday', `--${e.target.value}`)}
              />
            ) : (
              <input className="input" type="date" value={d.birthday ?? ''} onChange={(e) => set('birthday', e.target.value || null)} />
            )}
          </div>
          <div className="field">
            <label>{t('contacts.url')}</label>
            <input className="input" value={d.url} onChange={(e) => set('url', e.target.value)} />
          </div>
        </div>
        <div className="field">
          <label>{t('contacts.groups')}</label>
          <input className="input" value={groups} onChange={(e) => setGroups(e.target.value)} />
          <span className="hint">{t('contacts.groupsHint')}</span>
        </div>
        <div className="field">
          <label>{t('contacts.note')}</label>
          <textarea className="textarea" rows={4} value={d.note} onChange={(e) => set('note', e.target.value)} />
        </div>
      </div>
    </form>
  );
}

function autoName(n: ContactInput['name']) {
  return [n.prefix, n.given, n.additional, n.family, n.suffix].filter(Boolean).join(' ');
}
