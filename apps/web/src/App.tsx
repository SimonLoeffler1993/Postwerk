import { useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { setCsrfToken, setUnauthorizedHandler } from './api/client';
import { useMe, useSetupStatus } from './api/hooks';
import { AuthPage } from './pages/AuthPage';
import { MailPage } from './pages/MailPage';
import { ContactsPage } from './pages/ContactsPage';
import { CalendarPage } from './pages/CalendarPage';
import { MessageWindowPage } from './pages/MessageWindowPage';
import { isMessageWindow } from './lib/mail';
import { DialogHost, Spinner, Toasts } from './components/primitives';
import { RealtimeConnection } from './lib/realtime';
import { applyTheme } from './lib/theme';
import { setLanguage } from './i18n';
import i18n from './i18n';

function Loading() {
  return (
    <div className="center-fill" style={{ height: '100vh' }}>
      <Spinner large />
    </div>
  );
}

function Authed({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const setup = useSetupStatus();
  const me = useMe(setup.data ? !setup.data.needsSetup : false);
  const location = useLocation();

  useEffect(() => {
    if (me.data) {
      setCsrfToken(me.data.csrfToken);
      applyTheme(me.data.prefs);
      if (me.data.prefs.language !== i18n.language) setLanguage(me.data.prefs.language);
    }
  }, [me.data]);

  // Echtzeit-Verbindung solange angemeldet
  const userId = me.data?.user.id;
  useEffect(() => {
    if (!userId) return;
    const conn = new RealtimeConnection(qc);
    conn.start();
    return () => conn.stop();
  }, [userId, qc]);

  if (setup.isLoading) return <Loading />;
  if (setup.data?.needsSetup) return <Navigate to="/setup" replace />;
  if (me.isLoading) return <Loading />;
  if (!me.data) return <Navigate to={`/login?redirect=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  return <>{children}</>;
}

export function App() {
  const qc = useQueryClient();
  const setup = useSetupStatus();

  useEffect(() => {
    setUnauthorizedHandler(() => {
      qc.setQueryData(['me'], null);
      if (!location.pathname.startsWith('/login')) location.href = `/login?redirect=${encodeURIComponent(location.pathname + location.search)}`;
    });
  }, [qc]);

  return (
    <>
      <Routes>
        <Route path="/setup" element={setup.data && !setup.data.needsSetup ? <Navigate to="/mail" replace /> : <AuthPage mode="setup" />} />
        <Route path="/login" element={setup.data?.needsSetup ? <Navigate to="/setup" replace /> : <AuthPage mode="login" />} />
        <Route path="/register" element={<AuthPage mode="register" />} />
        <Route
          path="/mail/:accountId?/:mailbox?/:messageId?"
          element={
            <Authed>{isMessageWindow() ? <MessageWindowPage /> : <MailPage />}</Authed>
          }
        />
        <Route
          path="/calendar/:view?/:date?"
          element={
            <Authed>
              <CalendarPage />
            </Authed>
          }
        />
        <Route
          path="/contacts/:book?/:contactId?"
          element={
            <Authed>
              <ContactsPage />
            </Authed>
          }
        />
        <Route path="*" element={<Navigate to="/mail" replace />} />
      </Routes>
      <Toasts />
      <DialogHost />
    </>
  );
}
