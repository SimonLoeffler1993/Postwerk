import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { registerSW } from 'virtual:pwa-register';
import './i18n';
import './theme/app.css';
import i18n from './i18n';
import { App } from './App';
import { applyStoredTheme } from './lib/theme';
import { captureInstallPrompt } from './lib/install';
import { toast } from './store/ui';
import { ApiError } from './api/client';

applyStoredTheme();
captureInstallPrompt();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: true,
      retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
    },
  },
});

// Service Worker (PWA, Offline-Shell, Push)
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const update = registerSW({
    onNeedRefresh() {
      toast(i18n.t('toast.updateAvailable'), { action: { label: i18n.t('toast.reload'), run: () => void update(true) } });
    },
  });
  // Klick auf Benachrichtigung → Navigation innerhalb der App
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'navigate' && typeof e.data.url === 'string') {
      window.history.pushState({}, '', e.data.url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
