/// <reference lib="webworker" />
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { clientsClaim } from 'workbox-core';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string | null }> };

// App-Shell vorab cachen
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

// SPA-Navigation offline auf index.html umleiten (API ausgenommen)
registerRoute(new NavigationRoute(createHandlerBoundToURL('/index.html'), { denylist: [/^\/api\//] }));

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') void self.skipWaiting();
});
clientsClaim();

interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

self.addEventListener('push', (event) => {
  let data: PushPayload = { title: 'Postwerk', body: 'Neue E-Mail' };
  try {
    data = event.data?.json() as PushPayload;
  } catch {
    data.body = event.data?.text() ?? data.body;
  }
  event.waitUntil(
    (async () => {
      // Nicht benachrichtigen, wenn ein Fenster sichtbar und fokussiert ist
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (windows.some((w) => w.visibilityState === 'visible' && w.focused)) return;
      await self.registration.showNotification(data.title, {
        body: data.body,
        tag: data.tag,
        icon: '/icons/icon-192.png',
        badge: '/icons/favicon-32.png',
        data: { url: data.url ?? '/mail' },
      });
      // App-Badge (installierte PWA)
      const nav = self.navigator as WorkerNavigator & { setAppBadge?: () => Promise<void> };
      await nav.setAppBadge?.().catch(() => undefined);
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data as { url?: string })?.url ?? '/mail';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (existing) {
        await existing.focus();
        existing.postMessage({ type: 'navigate', url });
      } else {
        await self.clients.openWindow(url);
      }
      const nav = self.navigator as WorkerNavigator & { clearAppBadge?: () => Promise<void> };
      await nav.clearAppBadge?.().catch(() => undefined);
    })(),
  );
});
