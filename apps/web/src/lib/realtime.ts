import type { QueryClient } from '@tanstack/react-query';
import type { RealtimeEvent } from '@postwerk/shared';
import { keys } from '../api/hooks';
import { useUi, toast } from '../store/ui';
import { displayName } from './format';
import i18n from '../i18n';
import { isPushActive } from './push';

type Listener = (ev: RealtimeEvent) => void;

/** WebSocket-Verbindung mit automatischem Wiederverbinden */
export class RealtimeConnection {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry = 0;
  private timer: number | null = null;
  private pingTimer: number | null = null;
  private listeners = new Set<Listener>();
  private wasOffline = false;

  constructor(private qc: QueryClient) {}

  start() {
    this.stopped = false;
    this.connect();
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('online', this.onOnline);
  }

  stop() {
    this.stopped = true;
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('online', this.onOnline);
    if (this.timer) clearTimeout(this.timer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ws?.close();
    this.ws = null;
  }

  on(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private onVisibility = () => {
    this.send({ type: 'visibility', visible: document.visibilityState === 'visible' });
    if (document.visibilityState === 'visible' && (!this.ws || this.ws.readyState > 1)) this.reconnectNow();
  };

  private onOnline = () => this.reconnectNow();

  private reconnectNow() {
    if (this.timer) clearTimeout(this.timer);
    this.retry = 0;
    this.connect();
  }

  private send(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private connect() {
    if (this.stopped) return;
    if (this.ws && this.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/ws`);
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      useUi.getState().setOnline(true);
      if (this.wasOffline) {
        toast(i18n.t('toast.online'));
        // nach Verbindungsabbruch alles auffrischen
        void this.qc.invalidateQueries({ queryKey: ['mailboxes'] });
        void this.qc.invalidateQueries({ queryKey: ['messages'] });
      }
      this.wasOffline = false;
      this.send({ type: 'visibility', visible: document.visibilityState === 'visible' });
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => this.send({ type: 'ping' }), 30_000);
    };
    ws.onmessage = (e) => {
      try {
        this.handle(JSON.parse(e.data as string) as RealtimeEvent);
      } catch {
        /* ignorieren */
      }
    };
    ws.onclose = (e) => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.stopped || e.code === 4001) return;
      if (this.retry > 1 && !this.wasOffline) {
        this.wasOffline = true;
        useUi.getState().setOnline(false);
      }
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++);
      this.timer = window.setTimeout(() => this.connect(), delay);
    };
  }

  private handle(ev: RealtimeEvent) {
    for (const l of this.listeners) l(ev);
    const qc = this.qc;
    switch (ev.type) {
      case 'mailbox.changed':
        void qc.invalidateQueries({ queryKey: keys.mailboxes(ev.accountId) });
        void qc.invalidateQueries({ queryKey: ['messages', ev.accountId] });
        break;
      case 'message.new': {
        void qc.invalidateQueries({ queryKey: keys.mailboxes(ev.accountId) });
        void qc.invalidateQueries({ queryKey: ['messages', ev.accountId] });
        const s = ev.summary;
        if (!s) break;
        const from = displayName(s.from[0]);
        if (document.visibilityState === 'visible') {
          toast(i18n.t('toast.newMail', { from }) + (s.subject ? ` – ${s.subject}` : ''));
        } else if ('Notification' in window && Notification.permission === 'granted') {
          // Lokale Benachrichtigung, falls kein Push-Abo besteht (sonst kommt die Push-Nachricht vom Server)
          void isPushActive().then((active) => {
            if (active) return;
            void navigator.serviceWorker?.ready.then((reg) =>
              reg.showNotification(from, {
                body: s.subject || i18n.t('common.noSubject'),
                tag: s.id,
                icon: '/icons/icon-192.png',
                data: { url: `/mail/${ev.accountId}` },
              }),
            );
          });
        }
        break;
      }
      case 'account.status':
        useUi.getState().setAccountStatus(ev.accountId, ev.status, ev.error);
        break;
      case 'accounts.changed':
        void qc.invalidateQueries({ queryKey: keys.accounts });
        break;
    }
  }
}
