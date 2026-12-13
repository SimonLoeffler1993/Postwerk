import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Bell, HelpCircle, LogOut, Search, Settings, Shield, SlidersHorizontal, Users, X, Moon, Sun } from 'lucide-react';
import { SEARCH_MAX_LENGTH } from '@postwerk/shared';
import { api } from '../api/client';
import { useMe, usePrefsMutation } from '../api/hooks';
import { useUi, type SearchScope } from '../store/ui';
import { Avatar, useMenu } from './primitives';
import { useMailRoute } from '../lib/mail';
import { SearchPanel, useSearchScopes } from './SearchPanel';
import { AppSwitcher, type AppSection } from './AppSwitcher';

export type { AppSection };

/** sideSwitch: der Bereichswechsler sitzt (am Desktop) unten in der linken Leiste statt in der Titelleiste */
export function TitleBar({ section, sideSwitch = false }: { section: AppSection; sideSwitch?: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const prefs = usePrefsMutation();
  const menu = useMenu();
  const online = useUi((s) => s.online);
  const search = useUi((s) => s.search);
  const setSearch = useUi((s) => s.setSearch);
  const openSettings = useUi((s) => s.openSettings);
  const setShortcutsOpen = useUi((s) => s.setShortcutsOpen);
  const scope = useUi((s) => s.searchScope);
  const { listKey } = useMailRoute();
  const scopes = useSearchScopes();
  const scopeLabel = (scopes.find((s) => s.value === scope) ?? scopes[0]).label;
  const [filters, setFilters] = useState(false);
  const [value, setValue] = useState(search);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => setValue(search), [search]);
  // Suche beim Ordnerwechsel zurücksetzen
  useEffect(() => setSearch(''), [listKey, setSearch]);

  // Debounce
  useEffect(() => {
    const q = value.trim();
    if (q === search) return;
    // Viele Ordner zu durchsuchen dauert: erst bei einer Tipp-Pause und ab zwei Zeichen (Enter sucht sofort)
    const wide = !!q && scope !== 'folder';
    if (wide && q.length < 2) return;
    const h = setTimeout(() => setSearch(q), wide ? 700 : 350);
    return () => clearTimeout(h);
  }, [value, search, scope, setSearch]);

  const closeFilters = useCallback(() => setFilters(false), []);
  const applyFilters = (q: string, s: SearchScope) => {
    setValue(q);
    setSearch(q, s);
    setFilters(false);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
      if ((e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e')) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const logout = async () => {
    await api.post('/api/auth/logout').catch(() => undefined);
    qc.clear();
    location.href = '/login';
  };

  const isDark = document.documentElement.dataset.theme === 'dark';
  const user = me?.user;

  return (
    <header className="titlebar">
      <div className="brand">
        <img src="/icons/icon.svg" alt="" />
        <span>Postwerk</span>
      </div>
      <AppSwitcher section={section} variant="titlebar" className={sideSwitch ? 'side-hidden' : ''} />
      {section !== 'mail' && <span className="tb-title">{t(`apps.${section}`)}</span>}
      <div className="search" role="search" hidden={section !== 'mail'}>
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              setSearch(value.trim());
              setFilters(false);
            }
            if (e.key === 'Escape') {
              setValue('');
              setSearch('');
              inputRef.current?.blur();
            }
          }}
          placeholder={`${t('search.placeholder')} ${t('search.in', { folder: scopeLabel })}`}
          maxLength={SEARCH_MAX_LENGTH}
          aria-label={t('search.placeholder')}
        />
        <Search size={16} className="s-icon" />
        {value && (
          <button
            className="icon-btn s-clear"
            onClick={() => {
              setValue('');
              setSearch('');
            }}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        )}
        <button
          className={`icon-btn s-filter${filters ? ' active' : ''}`}
          title={t('search.filters')}
          aria-label={t('search.filters')}
          aria-expanded={filters}
          onClick={() => setFilters((v) => !v)}
        >
          <SlidersHorizontal size={16} />
        </button>
        {filters && <SearchPanel value={value} onSearch={applyFilters} onClose={closeFilters} />}
      </div>
      <div className="tb-actions">
        <span className="hide-mobile" title={online ? 'Online' : t('toast.offline')} style={{ padding: '0 8px', display: 'inline-flex' }}>
          <span className={`conn-dot${online ? '' : ' off'}`} />
        </span>
        <button
          className="icon-btn hide-mobile"
          title={isDark ? t('ribbon.light') : t('ribbon.dark')}
          onClick={() => prefs.mutate({ theme: isDark ? 'light' : 'dark' })}
        >
          {isDark ? <Sun size={18} /> : <Moon size={18} />}
        </button>
        <button className="icon-btn hide-mobile" title={t('settings.notifications')} onClick={() => openSettings('notifications')}>
          <Bell size={18} />
        </button>
        <button className="icon-btn" title={t('ribbon.settings')} onClick={() => openSettings('accounts')}>
          <Settings size={18} />
        </button>
        <button
          className="user-btn"
          title={user?.displayName}
          onClick={(e) =>
            menu.open(e.currentTarget, [
              { header: `${user?.displayName ?? ''} (${user?.username ?? ''})` },
              { label: t('settings.security'), icon: <Shield size={16} />, onClick: () => openSettings('security') },
              ...(user?.isAdmin
                ? [{ label: t('settings.users'), icon: <Users size={16} />, onClick: () => openSettings('users') }]
                : []),
              { label: t('ribbon.shortcuts'), icon: <HelpCircle size={16} />, onClick: () => setShortcutsOpen(true) },
              'sep',
              { label: t('auth.logout'), icon: <LogOut size={16} />, onClick: logout },
            ])
          }
        >
          <Avatar name={user?.displayName} email={user?.username} size={30} />
        </button>
      </div>
      {menu.element}
    </header>
  );
}
