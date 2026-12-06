import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { MeDTO, SetupStatusDTO } from '@postwerk/shared';
import { api, setCsrfToken } from '../api/client';
import { keys, useSetupStatus } from '../api/hooks';
import { Spinner } from '../components/primitives';

export function AuthPage({ mode: initial }: { mode: 'login' | 'setup' | 'register' }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const [mode, setMode] = useState(initial);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode !== 'login') {
      if (password.length < 8) return setError(t('auth.passwordTooShort'));
      if (password !== password2) return setError(t('auth.passwordMismatch'));
    }
    setBusy(true);
    try {
      const url = mode === 'login' ? '/api/auth/login' : mode === 'setup' ? '/api/setup' : '/api/auth/register';
      const body = mode === 'login' ? { username, password } : { username, password, displayName: displayName || undefined };
      const me = await api.post<MeDTO>(url, body);
      setCsrfToken(me.csrfToken);
      qc.setQueryData(keys.me, me);
      qc.setQueryData<SetupStatusDTO>(keys.setup, (s) => (s ? { ...s, needsSetup: false } : s));
      // Navigate first: refetching setup status while still on /setup would
      // trigger the route's <Navigate to="/login"> before we leave.
      const redirect = new URLSearchParams(location.search).get('redirect');
      navigate(redirect && redirect.startsWith('/') ? redirect : '/mail', { replace: true });
      void qc.invalidateQueries({ queryKey: keys.setup });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const title = mode === 'setup' ? t('auth.setupTitle') : mode === 'register' ? t('auth.register') : t('auth.welcome');

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand">
          <img src="/icons/icon.svg" alt="" />
          <div>
            <h1>{title}</h1>
            <p>{t('auth.tagline')}</p>
          </div>
        </div>
        {mode === 'setup' && (
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
            {t('auth.setupText')}
          </p>
        )}
        <div className="field">
          <label htmlFor="u">{t('auth.username')}</label>
          <input id="u" className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus required />
        </div>
        {mode !== 'login' && (
          <div className="field">
            <label htmlFor="d">
              {t('auth.displayName')} <span className="muted">({t('common.optional')})</span>
            </label>
            <input id="d" className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} autoComplete="name" />
          </div>
        )}
        <div className="field">
          <label htmlFor="p">{t('auth.password')}</label>
          <input
            id="p"
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
          />
        </div>
        {mode !== 'login' && (
          <div className="field">
            <label htmlFor="p2">{t('auth.passwordRepeat')}</label>
            <input id="p2" className="input" type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} autoComplete="new-password" required />
          </div>
        )}
        {error && <div className="alert">{error}</div>}
        <button className="btn primary" type="submit" disabled={busy}>
          {busy && <Spinner />}
          {mode === 'login' ? t('auth.login') : mode === 'setup' ? t('auth.createAdmin') : t('auth.register')}
        </button>
        {mode === 'login' && setup.data?.allowRegistration && (
          <div className="switch-link">
            {t('auth.noAccount')}{' '}
            <button type="button" onClick={() => setMode('register')}>
              {t('auth.register')}
            </button>
          </div>
        )}
        {mode === 'register' && (
          <div className="switch-link">
            {t('auth.haveAccount')}{' '}
            <button type="button" onClick={() => setMode('login')}>
              {t('auth.login')}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
