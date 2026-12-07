/**
 * Optionaler Test gegen einen echten ActiveSync-Server (Exchange, grommunio, Kopano, Zimbra, SOGo …).
 *
 *   IT_EAS=1 IT_EAS_URL=https://mail.example.org IT_EAS_USER=anna@example.org IT_EAS_PASS=… \
 *   [IT_EAS_EMAIL=anna@example.org] [IT_EAS_SELF_SIGNED=1] npx vitest run test/integration.eas.test.ts
 *
 * Legt einen Testordner an, sendet sich selbst eine Mail und räumt danach wieder auf.
 */
import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { EasProvider } from '../src/mail/eas/provider.js';
import { memoryStore } from '../src/mail/eas/store.js';
import type { ProviderEvent } from '../src/mail/provider.js';

const enabled = process.env.IT_EAS === '1' && !!process.env.IT_EAS_URL && !!process.env.IT_EAS_USER;
const log = { warn() {}, debug() {}, info() {}, error() {}, child() { return log; } } as unknown as FastifyBaseLogger;

describe.skipIf(!enabled)('ActiveSync gegen echten Server', () => {
  const user = process.env.IT_EAS_USER ?? '';
  const email = process.env.IT_EAS_EMAIL ?? (user.includes('@') ? user : '');
  const store = memoryStore();
  let provider: EasProvider | undefined;
  const make = () => new EasProvider(
    {
      id: 'it-eas',
      userId: 'it',
      name: 'IT',
      email,
      protocol: 'eas',
      config: {
        serverUrl: process.env.IT_EAS_URL ?? '',
        username: user,
        authType: 'basic',
        deviceId: `PWit${randomBytes(6).toString('hex')}`,
        allowSelfSigned: process.env.IT_EAS_SELF_SIGNED === '1',
      },
      color: '',
      sortOrder: 0,
    },
    { password: process.env.IT_EAS_PASS ?? '' },
    store,
    log,
  );
  const prov = () => (provider ??= make());

  it('Anmeldung, Ordner, Liste, Lesen', async () => {
    await prov().verify();
    expect((await store.state()).protocolVersion).toMatch(/^1[46]\./);
    const boxes = await prov().listMailboxes();
    const inbox = boxes.find((b) => b.role === 'inbox');
    expect(inbox).toBeDefined();
    const list = await prov().listMessages(inbox!.id, { offset: 0, limit: 20 });
    if (list.items.length) {
      const m = await prov().getMessage(list.items[0].id);
      expect(m.summary.id).toBe(list.items[0].id);
    }
  }, 120_000);

  it.skipIf(!email)('Senden, Push, Verschieben, Löschen, Ordnerverwaltung', async () => {
    const tag = randomBytes(4).toString('hex');
    const folderName = `Postwerk-Test-${tag}`;
    await prov().createMailbox(folderName, null);
    const folder = (await prov().listMailboxes()).find((b) => b.name === folderName)!;
    expect(folder).toBeDefined();
    const inbox = (await prov().listMailboxes()).find((b) => b.role === 'inbox')!;
    await prov().listMessages(inbox.id, { offset: 0, limit: 1 });

    const events: ProviderEvent[] = [];
    const stop = prov().watch((e) => events.push(e));
    try {
      const subject = `Postwerk EAS-Test ${tag}`;
      await prov().send({ from: { address: email }, to: [{ address: email }], cc: [], bcc: [], subject, html: '<p>Test</p>', attachments: [] });
      const deadline = Date.now() + 90_000;
      let found: string | undefined;
      while (!found && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 3000));
        found = (await prov().listMessages(inbox.id, { offset: 0, limit: 30, search: tag })).items[0]?.id;
      }
      expect(found, 'Testmail ist nicht angekommen').toBeDefined();
      await prov().setFlags([found!], { seen: true, flagged: true });
      await prov().move([found!], folder.id);
      const moved = (await prov().listMessages(folder.id, { offset: 0, limit: 5 })).items;
      expect(moved.map((m) => m.subject)).toContain(subject);
      await prov().delete(moved.map((m) => m.id), true);
    } finally {
      stop();
      await prov().deleteMailbox(folder.id);
    }
    expect((await prov().listMailboxes()).some((b) => b.name === folderName)).toBe(false);
  }, 240_000);
});
