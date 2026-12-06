/**
 * Integrationstests gegen einen echten JMAP-Server (Stalwart).
 * Start:  docker compose -f docker-compose.dev.yml up -d stalwart
 * Lauf:   IT_JMAP=1 IT_JMAP_URL=http://127.0.0.1:18081/.well-known/jmap IT_JMAP_USER=admin IT_JMAP_PASS=… npm test
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { JmapProvider } from '../src/mail/jmap/provider.js';
import type { AccountRecord, ProviderEvent } from '../src/mail/provider.js';
import { buildRaw } from '../src/mail/mime.js';

const enabled = process.env.IT_JMAP === '1';
const url = process.env.IT_JMAP_URL ?? 'http://127.0.0.1:18081/.well-known/jmap';
const username = process.env.IT_JMAP_USER ?? 'admin';
const password = process.env.IT_JMAP_PASS ?? '';
const email = process.env.IT_JMAP_EMAIL ?? 'admin@example.org';

const log = { warn() {}, debug() {}, info() {}, error() {} } as unknown as FastifyBaseLogger;

const account: AccountRecord = {
  id: 'jmap-it',
  userId: 'u',
  name: 'JMAP',
  email,
  protocol: 'jmap',
  config: { sessionUrl: url, username, authType: 'basic' },
  color: '',
  sortOrder: 0,
};

async function waitFor<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeout = 15_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Zeitüberschreitung');
}

describe.skipIf(!enabled)('JMAP-Provider (Stalwart)', () => {
  const p = new JmapProvider(account, { password }, log);
  const events: ProviderEvent[] = [];
  let stop: (() => void) | null = null;
  const subject = `JMAP-Test ${Date.now()}`;

  afterAll(() => stop?.());

  it('lädt die Session und Ordner mit Rollen', async () => {
    await p.verify();
    const boxes = await p.listMailboxes();
    expect(boxes[0].role).toBe('inbox');
    expect(boxes.some((b) => b.role === 'trash')).toBe(true);
  });

  it('meldet neue Mails per EventSource-Push', async () => {
    stop = p.watch((e) => events.push(e));
    await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'ok'));
    await new Promise((r) => setTimeout(r, 500));

    // Nachricht direkt in den Posteingang importieren (simuliert Zustellung)
    const inbox = (await p.listMailboxes()).find((b) => b.role === 'inbox')!;
    const raw = await buildRaw({
      from: { name: 'Absender', address: 'sender@example.net' },
      to: [{ address: email }],
      cc: [],
      bcc: [],
      subject,
      html: '<p>Hallo per <i>JMAP</i></p>',
      attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('Daten') }],
    });
    const { blobId } = await p.client.upload(raw, 'message/rfc822');
    const accountId = await p.client.accountId();
    await p.client.call([['Email/import', { accountId, emails: { x: { blobId, mailboxIds: { [inbox.id]: true }, keywords: {} } } }, 'i']]);

    const ev = await waitFor(() => events.find((e) => e.type === 'new'));
    expect(ev.type === 'new' && ev.summary?.subject).toBe(subject);
  });

  it('listet, liest, markiert, sucht, verschiebt und löscht', async () => {
    const boxes = await p.listMailboxes();
    const inbox = boxes.find((b) => b.role === 'inbox')!;
    const list = await p.listMessages(inbox.id, { offset: 0, limit: 20 });
    const item = list.items.find((i) => i.subject === subject)!;
    expect(item).toBeTruthy();
    expect(item.hasAttachments).toBe(true);
    expect(item.seen).toBe(false);

    const { parsed } = await p.getMessage(item.id);
    expect(parsed.html).toContain('<i>JMAP</i>');
    const att = await p.getAttachment(item.id, parsed.attachments[0].id);
    expect(att.content.toString()).toBe('Daten');

    await p.setFlags([item.id], { seen: true, flagged: true });
    const flagged = await p.listMessages(inbox.id, { offset: 0, limit: 20, flaggedOnly: true });
    expect(flagged.items.find((i) => i.id === item.id)).toMatchObject({ seen: true, flagged: true });

    // Volltextsuche: Anfrage muss gültig sein; Treffer hängen vom Suchindex des Servers ab
    // (Stalwart indiziert im Bootstrap-Modus nicht).
    const found = await p.listMessages(inbox.id, { offset: 0, limit: 20, search: 'JMAP-Test' });
    expect(Array.isArray(found.items)).toBe(true);

    const folder = `Projekt ${Date.now()}`;
    await p.createMailbox(folder);
    const target = (await p.listMailboxes()).find((b) => b.name === folder)!;
    await p.move([item.id], target.id);
    expect((await p.listMessages(target.id, { offset: 0, limit: 5 })).total).toBe(1);

    await p.delete([item.id]); // → Papierkorb
    const trash = (await p.listMailboxes()).find((b) => b.role === 'trash')!;
    const inTrash = await p.listMessages(trash.id, { offset: 0, limit: 50 });
    expect(inTrash.items.some((i) => i.id === item.id)).toBe(true);
    await p.delete([item.id]); // aus Papierkorb → endgültig
    const after = await p.listMessages(trash.id, { offset: 0, limit: 50 });
    expect(after.items.some((i) => i.id === item.id)).toBe(false);
    await p.deleteMailbox(target.id);
  });

  it('speichert und ersetzt Entwürfe', async () => {
    const msg = { from: { address: email }, to: [{ address: 'x@example.net' }], cc: [], bcc: [], subject: 'Entwurf', html: '<p>v1</p>', attachments: [] };
    const id1 = await p.saveDraft(msg);
    expect(id1).toBeTruthy();
    const id2 = await p.saveDraft({ ...msg, html: '<p>v2</p>' }, id1);
    const drafts = (await p.listMailboxes()).find((b) => b.role === 'drafts')!;
    const list = await p.listMessages(drafts.id, { offset: 0, limit: 50 });
    expect(list.items.some((i) => i.id === id1)).toBe(false);
    const d = list.items.find((i) => i.id === id2)!;
    expect(d.draft).toBe(true);
    await p.delete([id2!], true);
  });
});
