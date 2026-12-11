import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/index.js';
import { SecretBox } from '../src/lib/crypto.js';
import { AccountService, hasAccess } from '../src/services/accounts.js';
import { GroupService } from '../src/services/groups.js';
import { UserService } from '../src/services/users.js';
import type { AccountInput } from '@postwerk/shared';

const imapInput = (name: string): AccountInput => ({
  protocol: 'imap',
  name,
  email: `${name.toLowerCase()}@example.org`,
  config: {
    imapHost: 'imap.example.org',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtp.example.org',
    smtpPort: 465,
    smtpSecurity: 'tls',
    username: name,
  },
  password: 'pw',
});

describe('Team-Postfächer: Zugriffsrechte', () => {
  let db: Db;
  let users: UserService;
  let accounts: AccountService;
  let groups: GroupService;
  let anna: string, bernd: string, clara: string;
  let infoId: string;

  beforeEach(async () => {
    db = openDb(':memory:');
    users = new UserService(db);
    accounts = new AccountService(db, new SecretBox('test-secret-0123456789-abcdefghij'));
    groups = new GroupService(db);
    anna = (await users.create({ username: 'anna', password: 'geheim123', displayName: 'Anna' })).id;
    bernd = (await users.create({ username: 'bernd', password: 'geheim123' })).id;
    clara = (await users.create({ username: 'clara', password: 'geheim123' })).id;
    infoId = (await accounts.create(anna, imapInput('Info'), { password: 'pw' })).id;
  });

  it('Reihenfolge der Postfächer pro Benutzer, auch mit freigegebenen', async () => {
    const team = await groups.create('Team', [bernd]);
    await accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'read' }]);
    const privat = (await accounts.create(bernd, imapInput('Privat'), { password: 'pw' })).id;
    const zeta = (await accounts.create(bernd, imapInput('Zeta'), { password: 'pw' })).id;
    const names = async (u: string) => (await accounts.list(u)).map((a) => a.name);
    // ohne Festlegung: eigene vor freigegebenen
    expect(await names(bernd)).toEqual(['Privat', 'Zeta', 'Info']);
    await users.setPrefs(bernd, { accountOrder: [infoId, zeta, 'unbekannt', privat] });
    expect(await names(bernd)).toEqual(['Info', 'Zeta', 'Privat']);
    // neue Postfächer erscheinen hinten
    await accounts.create(bernd, imapInput('Alpha'), { password: 'pw' });
    expect(await names(bernd)).toEqual(['Info', 'Zeta', 'Privat', 'Alpha']);
    // Reihenfolge gilt nur für bernd
    expect(await names(anna)).toEqual(['Info']);
  });

  it('Rangfolge der Rechte', () => {
    expect(hasAccess('owner', 'full')).toBe(true);
    expect(hasAccess('full', 'read')).toBe(true);
    expect(hasAccess('read', 'full')).toBe(false);
    expect(hasAccess('full', 'owner')).toBe(false);
  });

  it('ohne Freigabe sieht nur der Besitzer das Postfach', async () => {
    expect((await accounts.list(anna)).map((a) => a.id)).toEqual([infoId]);
    expect(await accounts.list(bernd)).toEqual([]);
    await expect(accounts.getRecord(bernd, infoId)).rejects.toThrow(/nicht gefunden/);
    expect((await accounts.list(anna))[0]).toMatchObject({ access: 'owner', owner: null, shares: [] });
  });

  it('Freigabe an Gruppe mit Lesezugriff', async () => {
    const team = await groups.create('Team', [bernd]);
    const affected = await accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'read' }]);
    expect(affected.sort()).toEqual([anna, bernd].sort());

    const [dto] = await accounts.list(bernd);
    expect(dto).toMatchObject({ id: infoId, access: 'read', owner: { id: anna, displayName: 'Anna' } });
    expect(dto.shares).toBeUndefined(); // Freigaben sieht nur der Besitzer
    expect((await accounts.list(anna))[0].shares).toEqual([{ groupId: team.id, groupName: 'Team', permission: 'read' }]);

    expect((await accounts.getRecord(bernd, infoId, 'read')).id).toBe(infoId);
    await expect(accounts.getRecord(bernd, infoId, 'full')).rejects.toThrow(/Lesezugriff/);
    await expect(accounts.getRecord(bernd, infoId, 'owner')).rejects.toThrow(/Besitzer/);
    expect(await accounts.list(clara)).toEqual([]);
    expect((await accounts.usersWithAccess(infoId)).sort()).toEqual([anna, bernd].sort());
  });

  it('bestes Recht gewinnt bei mehreren Gruppen', async () => {
    const lesen = await groups.create('Lesen', [bernd]);
    const voll = await groups.create('Voll', [bernd]);
    await accounts.setShares(anna, infoId, [
      { groupId: lesen.id, permission: 'read' },
      { groupId: voll.id, permission: 'full' },
    ]);
    expect(await accounts.access(bernd, infoId)).toBe('full');
    expect(await accounts.list(bernd)).toHaveLength(1);
  });

  it('nur der Besitzer darf verwalten und freigeben', async () => {
    const team = await groups.create('Team', [bernd]);
    await accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'full' }]);
    await expect(accounts.setShares(bernd, infoId, [])).rejects.toThrow(/Besitzer/);
    await expect(accounts.delete(bernd, infoId)).rejects.toThrow(/Besitzer/);
    await expect(accounts.update(bernd, infoId, imapInput('X'), { password: 'x' })).rejects.toThrow(/Besitzer/);
    const identity = (await accounts.list(bernd))[0].identities[0];
    // Absenden mit der Identität des Team-Postfachs ist mit Vollzugriff erlaubt
    expect((await accounts.getIdentity(bernd, identity.id, 'full')).id).toBe(identity.id);
  });

  it('Mitglied entfernen oder Gruppe löschen entzieht den Zugriff', async () => {
    const team = await groups.create('Team', [bernd, clara]);
    await accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'read' }]);
    expect((await groups.setMembers(team.id, [clara])).sort()).toEqual([bernd, clara].sort());
    expect(await accounts.access(bernd, infoId)).toBeNull();
    expect(await accounts.access(clara, infoId)).toBe('read');
    expect(await groups.delete(team.id)).toEqual([clara]);
    expect(await accounts.access(clara, infoId)).toBeNull();
  });

  it('Gruppennamen sind eindeutig', async () => {
    await groups.create('Team');
    await expect(groups.create('team')).rejects.toThrow(/gibt es bereits/);
  });

  it('eigene Postfächer zuerst, dann freigegebene nach Name', async () => {
    const own = (await accounts.create(bernd, imapInput('Zeta'), { password: 'pw' })).id;
    const team = await groups.create('Team', [bernd]);
    await accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'read' }]);
    expect((await accounts.list(bernd)).map((a) => a.id)).toEqual([own, infoId]);
  });

  it('Fähigkeiten je Protokoll', () => {
    expect(accounts.capabilities('imap')).toEqual({ drafts: true, folders: true, dsn: true });
    expect(accounts.capabilities('eas', '14.1').drafts).toBe(false);
    expect(accounts.capabilities('eas', '16.1').drafts).toBe(true);
  });
});
