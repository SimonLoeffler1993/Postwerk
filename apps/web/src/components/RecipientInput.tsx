import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { BookUser } from 'lucide-react';
import { parseAddressList, type AddressDTO, type MessageListDTO } from '@postwerk/shared';
import { isValidEmail } from '../lib/format';
import { searchContacts, useNextcloud } from '../api/hooks';

const RECENT_KEY = 'pw.recentRecipients';

export function rememberRecipients(list: AddressDTO[]) {
  try {
    const prev = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as AddressDTO[];
    const map = new Map<string, AddressDTO>();
    for (const a of [...list, ...prev]) if (!map.has(a.address.toLowerCase())) map.set(a.address.toLowerCase(), a);
    localStorage.setItem(RECENT_KEY, JSON.stringify([...map.values()].slice(0, 300)));
  } catch {
    /* egal */
  }
}

/** Adressvorschläge aus zuletzt verwendeten Empfängern und geladenen Nachrichten */
function useAddressBook(): AddressDTO[] {
  const qc = useQueryClient();
  return useMemo(() => {
    const map = new Map<string, AddressDTO>();
    const add = (a: AddressDTO) => {
      const k = a.address.toLowerCase();
      const prev = map.get(k);
      if (!prev || (!prev.name && a.name)) map.set(k, a);
    };
    try {
      (JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as AddressDTO[]).forEach(add);
    } catch {
      /* egal */
    }
    for (const [, data] of qc.getQueriesData<InfiniteData<MessageListDTO>>({ queryKey: ['messages'] })) {
      for (const p of data?.pages ?? []) for (const m of p.items) [...m.from, ...m.to].forEach(add);
    }
    return [...map.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** Treffer aus dem Nextcloud-Adressbuch (verzögert, nur mit verbundener Nextcloud) */
function useContactSuggestions(text: string) {
  const { data: nc } = useNextcloud();
  const [q, setQ] = useState('');
  useEffect(() => {
    const h = setTimeout(() => setQ(text.trim()), 200);
    return () => clearTimeout(h);
  }, [text]);
  const { data } = useQuery({
    queryKey: ['contactSearch', q.toLowerCase()],
    queryFn: ({ signal }) => searchContacts(q, signal),
    enabled: !!nc?.connected && q.length >= 1,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
  return q && text.trim() ? (data ?? []) : [];
}

export function RecipientInput({
  value,
  onChange,
  autoFocus,
  label,
}: {
  value: AddressDTO[];
  onChange: (v: AddressDTO[]) => void;
  autoFocus?: boolean;
  label: string;
}) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const book = useAddressBook();
  const contacts = useContactSuggestions(text);

  // Adressbuch zuerst, danach zuletzt verwendete Adressen (ohne Dubletten)
  const suggestions = useMemo(() => {
    const q = text.trim().toLowerCase();
    if (q.length < 1) return [];
    const taken = new Set(value.map((v) => v.address.toLowerCase()));
    const out: (AddressDTO & { contact?: boolean })[] = [];
    for (const c of contacts) {
      if (taken.has(c.address.toLowerCase())) continue;
      taken.add(c.address.toLowerCase());
      out.push({ name: c.name, address: c.address, contact: true });
    }
    for (const a of book) {
      if (out.length >= 10) break;
      if (taken.has(a.address.toLowerCase()) || !(a.address.toLowerCase().includes(q) || a.name?.toLowerCase().includes(q))) continue;
      taken.add(a.address.toLowerCase());
      out.push(a);
    }
    return out.slice(0, 10);
  }, [text, book, value, contacts]);

  useEffect(() => setActive((a) => (a < suggestions.length ? a : 0)), [suggestions.length]);

  const commit = (raw = text) => {
    const parsed = parseAddressList(raw);
    if (parsed.length) onChange([...value, ...parsed]);
    setText('');
    setActive(0);
  };

  const pick = ({ name, address }: AddressDTO) => {
    onChange([...value, name ? { name, address } : { address }]);
    setText('');
    setActive(0);
    inputRef.current?.focus();
  };

  return (
    <div className="recipients" onClick={() => inputRef.current?.focus()}>
      {value.map((a, i) => (
        <span key={a.address + i} className={`chip${isValidEmail(a.address) ? '' : ' invalid'}`} title={a.address}>
          {a.name || a.address}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onChange(value.filter((_, j) => j !== i));
            }}
            aria-label="Entfernen"
          >
            <X size={12} />
          </button>
        </span>
      ))}
      <input
        ref={inputRef}
        className="plain"
        style={{ flex: 1, minWidth: 120, border: 'none', outline: 'none', background: 'transparent', height: 30 }}
        value={text}
        autoFocus={autoFocus}
        aria-label={label}
        onChange={(e) => {
          const v = e.target.value;
          if (/[,;]\s*$/.test(v)) commit(v.replace(/[,;]\s*$/, ''));
          else setText(v);
        }}
        onKeyDown={(e) => {
          if (suggestions.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
          } else if (e.key === 'Enter' || e.key === 'Tab') {
            if (suggestions.length && text) {
              e.preventDefault();
              pick(suggestions[active]);
            } else if (text.trim()) {
              e.preventDefault();
              commit();
            }
          } else if (e.key === 'Backspace' && !text && value.length) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={() => setTimeout(() => text.trim() && commit(), 150)}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData('text');
          if (/[,;\n]/.test(pasted)) {
            e.preventDefault();
            commit(pasted.replace(/\n/g, ','));
          }
        }}
      />
      {suggestions.length > 0 && (
        <div className="suggestions" role="listbox">
          {suggestions.map((s, i) => (
            <div
              key={s.address}
              role="option"
              aria-selected={i === active}
              className={`suggestion${i === active ? ' active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
            >
              <span>
                {s.contact && <BookUser size={13} className="s-contact" aria-hidden />}
                {s.name || s.address}
              </span>
              {s.name && <small>{s.address}</small>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
