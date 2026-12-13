import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { ArrowLeft, FolderTree, Inbox, SquarePen } from 'lucide-react';
import { useAccounts, useMailboxes, useMe, usePim, usePrefsMutation } from '../api/hooks';
import { parseMailto } from '@postwerk/shared';
import { useMailActions, useMailRoute } from '../lib/mail';
import { toast, useUi } from '../store/ui';
import { TitleBar } from '../components/TitleBar';
import { AppSwitcher } from '../components/AppSwitcher';
import { AutoReplyBanner } from '../components/AutoReplyBanner';
import { MailtoHint } from '../components/MailtoHint';
import { Ribbon } from '../components/Ribbon';
import { NavPane } from '../components/NavPane';
import { MessageList } from '../components/MessageList';
import { ReadingPane } from '../components/ReadingPane';
import { Compose } from '../components/Compose';
import { Splitter } from '../components/primitives';
import { SettingsDialog } from '../components/SettingsDialog';
import { ShortcutsDialog } from '../components/ShortcutsDialog';
import { AgendaPane } from '../components/AgendaPane';
import { useIsMobile } from '../lib/useIsMobile';

/** Ohne Auswahl: erstes Postfach / Posteingang öffnen */
function useDefaultSelection() {
  const { listAccountId: accountId, listMailboxId: mailboxId, unified, go } = useMailRoute();
  const { data: accounts } = useAccounts();
  const target = unified ? undefined : (accountId ?? accounts?.[0]?.id);
  const { data: mailboxes } = useMailboxes(target);
  useEffect(() => {
    if (!accounts?.length) return;
    // „Alle Posteingänge“ gibt es nur bei mehreren Postfächern
    if (unified) {
      if (accounts.length < 2) go(accounts[0].id, undefined, undefined, { replace: true });
      return;
    }
    if (accountId && !accounts.some((a) => a.id === accountId)) {
      go(accounts[0].id, undefined, undefined, { replace: true });
      return;
    }
    if (target && !mailboxId && mailboxes?.length) {
      const inbox = mailboxes.find((m) => m.role === 'inbox') ?? mailboxes[0];
      go(target, inbox.id, undefined, { replace: true });
    }
  }, [accounts, accountId, mailboxId, mailboxes, target, unified, go]);
}

/**
 * PWA-Shortcut (?compose=new&to=) und mailto:-Links aus dem Betriebssystem (?mailto=).
 * Muss vor useDefaultSelection stehen: Beide navigieren, und dessen Ordnerwahl soll gewinnen.
 */
function useComposeLink(accountId?: string) {
  const { t } = useTranslation();
  const { data: accounts } = useAccounts();
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    const mailto = params.get('mailto');
    if ((mailto === null && !params.get('compose')) || !accounts) return;
    const writable = accounts.filter((a) => a.access !== 'read');
    const acc = writable.find((a) => a.id === accountId) ?? writable[0];
    if (acc) {
      const fields = mailto !== null ? parseMailto(mailto) : { to: params.get('to') ?? undefined };
      useUi.getState().openCompose({ mode: 'new', accountId: acc.id, ...fields });
    } else {
      toast(t('contacts.noAccount'), { kind: 'error' });
    }
    const next = new URLSearchParams(params);
    for (const k of ['mailto', 'compose', 'to']) next.delete(k);
    setParams(next, { replace: true });
  }, [params, accounts, accountId, setParams, t]);
}

function useShortcuts() {
  const a = useMailActions();
  const ref = useRef(a);
  ref.current = a;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const ui = useUi.getState();
      if (ui.dialog || ui.settingsOpen || ui.shortcutsOpen) return;
      const act = ref.current;
      const k = e.key;
      const handled = (() => {
        switch (k) {
          case 'n':
          case 'N':
            if (e.shiftKey) return false;
            void act.compose('new');
            return true;
          case 'r':
            void act.compose('reply');
            return true;
          case 'R':
            void act.compose('replyAll');
            return true;
          case 'f':
            void act.compose('forward');
            return true;
          case 'Delete':
          case 'Backspace':
            act.remove(e.shiftKey);
            return true;
          case 'j':
          case 'ArrowDown':
            act.step(1);
            return true;
          case 'k':
          case 'ArrowUp':
            act.step(-1);
            return true;
          case 'u':
            act.toggleSeen();
            return true;
          case 'i':
            act.toggleFlag();
            return true;
          case '?':
            ui.setShortcutsOpen(true);
            return true;
          case 'Escape':
            if (ui.compose?.maximized) ui.setComposeMaximized(false);
            else ui.clearSelection();
            return true;
          default:
            return false;
        }
      })();
      if (handled) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

export function MailPage() {
  const { t } = useTranslation();
  const { data: me } = useMe();
  const prefs = usePrefsMutation();
  const p = me?.prefs;
  const compose = useUi((s) => s.compose);
  const mobileView = useUi((s) => s.mobileView);
  const setMobileView = useUi((s) => s.setMobileView);
  const { messageId, accountId, goList } = useMailRoute();
  const isMobile = useIsMobile();
  const hasCalendars = !!usePim().data?.calendars;
  const actions = useMailActions();
  useComposeLink(accountId);
  useDefaultSelection();
  useShortcuts();

  // lokale Größen während des Ziehens
  const [navW, setNavW] = useState(p?.navWidth ?? 260);
  const [listW, setListW] = useState(p?.listWidth ?? 380);
  const [listH, setListH] = useState(() => Number(localStorage.getItem('pw.listHeight')) || 320);
  useEffect(() => {
    if (p) {
      setNavW(p.navWidth);
      setListW(p.listWidth);
    }
  }, [p?.navWidth, p?.listWidth]); // eslint-disable-line react-hooks/exhaustive-deps

  // Mobile Ansicht an Auswahl koppeln
  useEffect(() => {
    if (isMobile && messageId) setMobileView('message');
  }, [messageId, isMobile, setMobileView]);

  if (!p) return null;
  const pane = p.readingPane;
  const view = isMobile ? (compose ? 'message' : mobileView) : undefined;

  const listPanel = (
    <section
      className="panel list-panel"
      style={pane === 'right' ? { width: listW, flex: 'none' } : pane === 'bottom' ? { height: listH, flex: 'none' } : { flex: 1 }}
      aria-label="Nachrichten"
    >
      <MailtoHint />
      <AutoReplyBanner />
      <MessageList />
    </section>
  );

  const showReader = pane !== 'off' || (isMobile && view === 'message') || (!!compose && !compose.maximized);
  const readerPanel = (
    <section className="panel reader-panel" style={{ flex: 1 }} aria-label="Lesebereich">
      {pane === 'off' && !isMobile && messageId && !compose && (
        <div style={{ padding: '6px 8px 0' }}>
          <button className="btn ghost small" onClick={goList}>
            <ArrowLeft size={16} /> {t('common.back')}
          </button>
        </div>
      )}
      <ReadingPane />
    </section>
  );

  return (
    <div className="app">
      <TitleBar section="mail" sideSwitch={p.showNavPane} />
      <Ribbon />
      <div className="workspace" data-view={view}>
        {(p.showNavPane || isMobile) && (
          <>
            <aside className="panel nav-panel" style={{ width: navW, flex: 'none' }}>
              <NavPane />
              <AppSwitcher section="mail" variant="rail" />
            </aside>
            <Splitter
              onResize={(d, done) => {
                const w = Math.min(600, Math.max(160, p.navWidth + d));
                setNavW(w);
                if (done) prefs.mutate({ navWidth: w });
              }}
            />
          </>
        )}
        <div className={`right-area${pane === 'bottom' ? ' bottom' : ''}`}>
          {pane === 'off' && !isMobile && (compose && !compose.maximized ? readerPanel : messageId ? readerPanel : listPanel)}
          {(pane !== 'off' || isMobile) && (
            <>
              {listPanel}
              {showReader && !isMobile && (
                <Splitter
                  horizontal={pane === 'bottom'}
                  onResize={(d, done) => {
                    if (pane === 'bottom') {
                      const h = Math.min(window.innerHeight - 260, Math.max(140, Number(localStorage.getItem('pw.listHeight') || 320) + d));
                      setListH(h);
                      if (done) localStorage.setItem('pw.listHeight', String(h));
                    } else {
                      const w = Math.min(900, Math.max(240, p.listWidth + d));
                      setListW(w);
                      if (done) prefs.mutate({ listWidth: w });
                    }
                  }}
                />
              )}
              {showReader && readerPanel}
            </>
          )}
        </div>
        {!isMobile && hasCalendars && <AgendaPane />}
      </div>

      {isMobile && (
        <nav className="bottom-nav">
          <button className={view === 'folders' ? 'active' : ''} onClick={() => setMobileView('folders')}>
            <FolderTree size={20} /> {t('settings.accounts')}
          </button>
          <button className="primary" onClick={() => void actions.compose('new')}>
            <SquarePen size={20} /> {t('ribbon.newMail')}
          </button>
          <button className={view === 'list' ? 'active' : ''} onClick={() => setMobileView('list')}>
            <Inbox size={20} /> {t('roles.inbox')}
          </button>
        </nav>
      )}

      {compose?.maximized && (
        <div className="compose-overlay" onMouseDown={(e) => e.target === e.currentTarget && useUi.getState().setComposeMaximized(false)}>
          <div className="panel">
            <Compose key={compose.key} state={compose} />
          </div>
        </div>
      )}
      <SettingsDialog />
      <ShortcutsDialog />
    </div>
  );
}
