import type { WebSocket } from 'ws';
import type { RealtimeEvent } from '@postwerk/shared';

interface Client {
  socket: WebSocket;
  visible: boolean;
}

/** Hält die WebSocket-Verbindungen pro Benutzer */
export class RealtimeHub {
  private clients = new Map<string, Set<Client>>();

  add(userId: string, socket: WebSocket): Client {
    const client: Client = { socket, visible: true };
    if (!this.clients.has(userId)) this.clients.set(userId, new Set());
    this.clients.get(userId)!.add(client);
    return client;
  }

  remove(userId: string, client: Client): number {
    const set = this.clients.get(userId);
    if (!set) return 0;
    set.delete(client);
    if (!set.size) this.clients.delete(userId);
    return set.size;
  }

  count(userId: string): number {
    return this.clients.get(userId)?.size ?? 0;
  }

  /** Ist mindestens ein Fenster des Benutzers sichtbar? */
  hasVisible(userId: string): boolean {
    for (const c of this.clients.get(userId) ?? []) if (c.visible) return true;
    return false;
  }

  send(userId: string, event: RealtimeEvent) {
    const payload = JSON.stringify(event);
    for (const c of this.clients.get(userId) ?? []) {
      if (c.socket.readyState === 1) c.socket.send(payload);
    }
  }

  closeUser(userId: string) {
    for (const c of this.clients.get(userId) ?? []) c.socket.close(4001, 'logout');
    this.clients.delete(userId);
  }

  closeAll() {
    for (const set of this.clients.values()) for (const c of set) c.socket.close(1001, 'shutdown');
    this.clients.clear();
  }
}
