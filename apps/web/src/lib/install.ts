/** Merkt sich das beforeinstallprompt-Event für den "Installieren"-Button */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: BeforeInstallPromptEvent | null = null;

export function captureInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
  });
}

export function getInstallPrompt() {
  return deferred;
}

export function isStandalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: window-controls-overlay)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export const PLATFORMS = ['windows', 'macos', 'linux', 'mobile'] as const;
export type Platform = (typeof PLATFORMS)[number];

/** Betriebssystem für die Anleitungen; iPads geben sich als Mac mit Touchscreen aus */
export function detectPlatform(): Platform {
  const ua = navigator.userAgent;
  if (/Android|iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'mobile';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Macintosh/.test(ua)) return 'macos';
  return 'linux';
}

/** Kann der Browser mailto:-Links an eine Webseite übergeben? (nur HTTPS bzw. localhost) */
export function canRegisterMailto(): boolean {
  return window.isSecureContext && detectPlatform() !== 'mobile' && 'registerProtocolHandler' in navigator;
}

/** Löst die Nachfrage des Browsers aus; ob der Nutzer zustimmt, ist nicht abfragbar */
export function registerMailto() {
  navigator.registerProtocolHandler('mailto', `${location.origin}/mail?mailto=%s`);
}
