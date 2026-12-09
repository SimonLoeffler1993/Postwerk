import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Bell, CalendarDays, Contact, HelpCircle, LogOut, Mail, Search, Settings, Shield, Users, X, Moon, Sun } from 'lucide-react';
import { NavLink } from 'react-router-dom';
import { api } from '../api/client';
import { useMe, usePrefsMutation, useMailboxes } from '../api/hooks';
import { useUi } from '../store/ui';
import { Avatar, useMenu } from './primitives';
import { useMailRoute } from '../lib/mail';
import { mailboxLabel } from '../lib/format';

export type AppSection = 'mail' | 'calendar' | 'contacts';

export function TitleBar({ section }: { section: AppSection }) {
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
  const { accountId, mailboxId, listKey, unified } = useMailRoute();
  const { data: mailboxes } = useMailboxes(unified ? undefined : accountId);
  const folder = unified ? undefined : mailboxes?.find((m) => m.id === mailboxId);
  const [value, setValue] = useState(search);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => setValue(search), [search]);
  // Suche beim Ordnerwechsel zurücksetzen
  useEffect(() => setSearch(''), [listKey, setSearch]);

  // Debounce
  useEffect(() => {
    const h = setTimeout(() => value !== search && setSearch(value.trim()), 350);
    return () => clearTimeout(h);
  }, [value, search, setSearch]);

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
      <nav className="app-switch" aria-label={t('apps.mail')}>
        <NavLink to="/mail" className={section === 'mail' ? 'active' : ''} title={t('apps.mail')} aria-label={t('apps.mail')}>
          <Mail size={18} />
        </NavLink>
        <NavLink to="/calendar" className={section === 'calendar' ? 'active' : ''} title={t('apps.calendar')} aria-label={t('apps.calendar')}>
          <CalendarDays size={18} />
        </NavLink>
        <NavLink to="/contacts" className={section === 'contacts' ? 'active' : ''} title={t('apps.contacts')} aria-label={t('apps.contacts')}>
          <Contact size={18} />
        </NavLink>
      </nav>
      {section !== 'mail' && <span className="tb-title">{t(`apps.${section}`)}</span>}
      <div className="search" role="search" hidden={section !== 'mail'}>
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') setSearch(value.trim());
            if (e.key === 'Escape') {
              setValue('');
              setSearch('');
              inputRef.current?.blur();
            }
          }}
          placeholder={
            unified
              ? `${t('search.placeholder')} ${t('search.in', { folder: t('nav.allInboxes') })}`
              : folder
                ? `${t('search.placeholder')} ${t('search.in', { folder: mailboxLabel(folder) })}`
                : t('search.placeholder')
          }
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
