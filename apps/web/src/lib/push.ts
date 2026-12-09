import { api } from '../api/client';
import type { PushConfigDTO } from '@postwerk/shared';

export function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
}

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  return (await navigator.serviceWorker.getRegistration()) ?? null;
}

export async function isPushActive(): Promise<boolean> {
  if (!pushSupported()) return false;
  const reg = await registration();
  return !!(await reg?.pushManager.getSubscription());
}

export async function enablePush(): Promise<void> {
  if (!pushSupported()) throw new Error('unsupported');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('denied');
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await api.get<PushConfigDTO>('/api/push/config');
  const serverKey = urlBase64ToUint8Array(publicKey);
  let sub = await reg.pushManager.getSubscription();
  // Alte Subscription mit anderem VAPID-Schlüssel (z. B. nach neuem data/-Verzeichnis) verwerfen
  if (sub && !sameKey(sub.options.applicationServerKey, serverKey)) {
    await sub.unsubscribe().catch(() => undefined);
    sub = null;
  }
  if (!sub) sub = await subscribe(reg, serverKey);
  await api.post('/api/push/subscribe', sub.toJSON());
}

function sameKey(a: ArrayBuffer | null, b: Uint8Array): boolean {
  if (!a) return true; // Browser gibt den Schlüssel nicht preis → nicht raten
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

async function subscribe(reg: ServiceWorkerRegistration, key: Uint8Array<ArrayBuffer>): Promise<PushSubscription> {
  const opts = { userVisibleOnly: true, applicationServerKey: key };
  try {
    return await reg.pushManager.subscribe(opts);
  } catch (e) {
    if (e instanceof DOMException && e.name === 'InvalidStateError') {
      // Es existiert noch eine Subscription mit anderem Schlüssel → abmelden und einmal neu versuchen
      await (await reg.pushManager.getSubscription())?.unsubscribe().catch(() => undefined);
      try {
        return await reg.pushManager.subscribe(opts);
      } catch (e2) {
        throw mapError(e2);
      }
    }
    throw mapError(e);
  }
}

/** „Registration failed - push service error“ u. Ä.: Der Browser erreicht seinen Push-Dienst nicht */
function mapError(e: unknown): unknown {
  if (e instanceof DOMException && (e.name === 'AbortError' || e.name === 'NotAllowedError' || e.name === 'InvalidStateError')) {
    return new Error(Notification.permission === 'denied' ? 'denied' : 'service');
  }
  return e;
}

export async function disablePush(): Promise<void> {
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await api.post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => undefined);
  await sub.unsubscribe();
}
