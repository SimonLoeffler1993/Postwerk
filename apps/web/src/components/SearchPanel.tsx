import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Search } from 'lucide-react';
import { formatSearch, parseSearch, type SearchQuery } from '@postwerk/shared';
import { useAccounts, useMailboxes } from '../api/hooks';
import { useMailRoute } from '../lib/mail';
import { mailboxLabel } from '../lib/format';
import { useUi, type SearchScope } from '../store/ui';

/** Wählbare Suchbereiche in der aktuellen Ansicht */
export function useSearchScopes(): { value: SearchScope; label: string }[] {
  const { t } = useTranslation();
  const { unified, listAccountId, listMailboxId } = useMailRoute();
  const { data: accounts } = useAccounts();
  const { data: mailboxes } = useMailboxes(listAccountId);
  const folder = mailboxes?.find((m) => m.id === listMailboxId);
  return [
    { value: 'folder', label: unified ? t('nav.allInboxes') : folder ? mailboxLabel(folder) : t('search.folder') },
    ...(unified ? [] : [{ value: 'account' as const, label: t('search.account') }]),
    ...((accounts?.length ?? 0) > 1 ? [{ value: 'all' as const, label: t('search.all') }] : []),
  ];
}

/** Suchbereich über der Trefferliste umschalten */
export function SearchScopes() {
  const { t } = useTranslation();
  const scopes = useSearchScopes();
  const scope = useUi((s) => s.searchScope);
  const trash = useUi((s) => s.searchTrash);
  const setScope = useUi((s) => s.setSearchScope);
  return (
    <div className="search-scopes" role="radiogroup" aria-label={t('search.scope')}>
      {scopes.map((s) => (
        <button key={s.value} role="radio" aria-checked={scope === s.value} className={scope === s.value ? 'active' : ''} title={s.label} onClick={() => setScope(s.value)}>
          {s.label}
        </button>
      ))}
      {trash && <span className="muted">{t('search.withTrash')}</span>}
    </div>
  );
}

type Fields = { from: string; to: string; subject: string; words: string; since: string; until: string; attachment: boolean };

const EMPTY: SearchQuery = { words: [], from: [], to: [], subject: [] };
const listToText = (words: string[]) => formatSearch({ ...EMPTY, words });
const textToList = (text: string) => parseSearch(text).words;

/** Suchfilter: liest und schreibt dieselbe Eingabe wie das Suchfeld (von:, an:, betreff: …) */
export function SearchPanel({ value, onSearch, onClose }: { value: string; onSearch: (q: string, scope: SearchScope) => void; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const scopes = useSearchScopes();
  const [scope, setScope] = useState(useUi.getState().searchScope);
  const ref = useRef<HTMLFormElement>(null);
  const [f, setF] = useState<Fields>(() => {
    const q = parseSearch(value);
    return {
      from: listToText(q.from),
      to: listToText(q.to),
      subject: listToText(q.subject),
      words: listToText(q.words),
      since: q.since ?? '',
      until: q.until ?? '',
      attachment: !!q.attachment,
    };
  });

  useEffect(() => {
    // Klicks auf das Suchfeld selbst (samt Filter-Knopf) schließen nicht
    const onDown = (e: MouseEvent) => !ref.current?.parentElement?.contains(e.target as Node) && onClose();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const text = (key: 'from' | 'to' | 'subject' | 'words', autoFocus = false) => (
    <div className="field">
      <label htmlFor={`search-${key}`}>{t(`search.${key}`)}</label>
      <input id={`search-${key}`} className="input" autoFocus={autoFocus} value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} />
    </div>
  );
  const date = (key: 'since' | 'until') => (
    <div className="field">
      <label htmlFor={`search-${key}`}>{t(`search.${key}`)}</label>
      <input id={`search-${key}`} type="date" className="input" value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} />
    </div>
  );

  return (
    <form
      ref={ref}
      className="search-panel"
      aria-label={t('search.filters')}
      onSubmit={(e) => {
        e.preventDefault();
        const q = formatSearch(
          {
            from: textToList(f.from),
            to: textToList(f.to),
            subject: textToList(f.subject),
            words: textToList(f.words),
            since: f.since || undefined,
            until: f.until || undefined,
            attachment: f.attachment,
          },
          i18n.language === 'en' ? 'en' : 'de',
        );
        onSearch(q, scope);
      }}
    >
      <div className="field">
        <label htmlFor="search-scope">{t('search.scope')}</label>
        <select id="search-scope" className="select" value={scope} onChange={(e) => setScope(e.target.value as SearchScope)}>
          {scopes.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </div>
      {text('from', true)}
      {text('to')}
      {text('subject')}
      {text('words')}
      <div className="search-dates">
        {date('since')}
        {date('until')}
      </div>
      <label className="search-check">
        <input type="checkbox" checked={f.attachment} onChange={(e) => setF({ ...f, attachment: e.target.checked })} />
        {t('search.attachment')}
      </label>
      <div className="search-buttons">
        <button type="button" className="btn" onClick={() => onSearch('', 'folder')}>
          {t('search.reset')}
        </button>
        <button type="submit" className="btn primary">
          <Search size={15} /> {t('search.submit')}
        </button>
      </div>
    </form>
  );
}
