import { beforeEach, describe, expect, it } from 'vitest';
import { Db } from '../src/db/index.js';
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
  let accounts: AccountService;
  let groups: GroupService;
  let anna: string, bernd: string, clara: string;
  let infoId: string;

  beforeEach(async () => {
    db = new Db(':memory:');
    db.migrate();
    const users = new UserService(db);
    accounts = new AccountService(db, new SecretBox('test-secret-0123456789-abcdefghij'));
    groups = new GroupService(db);
    anna = (await users.create({ username: 'anna', password: 'geheim123', displayName: 'Anna' })).id;
    bernd = (await users.create({ username: 'bernd', password: 'geheim123' })).id;
    clara = (await users.create({ username: 'clara', password: 'geheim123' })).id;
    infoId = accounts.create(anna, imapInput('Info'), { password: 'pw' }).id;
  });

  it('Rangfolge der Rechte', () => {
    expect(hasAccess('owner', 'full')).toBe(true);
    expect(hasAccess('full', 'read')).toBe(true);
    expect(hasAccess('read', 'full')).toBe(false);
    expect(hasAccess('full', 'owner')).toBe(false);
  });

  it('ohne Freigabe sieht nur der Besitzer das Postfach', () => {
    expect(accounts.list(anna).map((a) => a.id)).toEqual([infoId]);
    expect(accounts.list(bernd)).toEqual([]);
    expect(() => accounts.getRecord(bernd, infoId)).toThrow(/nicht gefunden/);
    expect(accounts.list(anna)[0]).toMatchObject({ access: 'owner', owner: null, shares: [] });
  });

  it('Freigabe an Gruppe mit Lesezugriff', () => {
    const team = groups.create('Team', [bernd]);
    const affected = accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'read' }]);
    expect(affected.sort()).toEqual([anna, bernd].sort());

    const [dto] = accounts.list(bernd);
    expect(dto).toMatchObject({ id: infoId, access: 'read', owner: { id: anna, displayName: 'Anna' } });
    expect(dto.shares).toBeUndefined(); // Freigaben sieht nur der Besitzer
    expect(accounts.list(anna)[0].shares).toEqual([{ groupId: team.id, groupName: 'Team', permission: 'read' }]);

    expect(accounts.getRecord(bernd, infoId, 'read').id).toBe(infoId);
    expect(() => accounts.getRecord(bernd, infoId, 'full')).toThrow(/Lesezugriff/);
    expect(() => accounts.getRecord(bernd, infoId, 'owner')).toThrow(/Besitzer/);
    expect(accounts.list(clara)).toEqual([]);
    expect(accounts.usersWithAccess(infoId).sort()).toEqual([anna, bernd].sort());
  });

  it('bestes Recht gewinnt bei mehreren Gruppen', () => {
    const lesen = groups.create('Lesen', [bernd]);
    const voll = groups.create('Voll', [bernd]);
    accounts.setShares(anna, infoId, [
      { groupId: lesen.id, permission: 'read' },
      { groupId: voll.id, permission: 'full' },
    ]);
    expect(accounts.access(bernd, infoId)).toBe('full');
    expect(accounts.list(bernd)).toHaveLength(1);
  });

  it('nur der Besitzer darf verwalten und freigeben', () => {
    const team = groups.create('Team', [bernd]);
    accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'full' }]);
    expect(() => accounts.setShares(bernd, infoId, [])).toThrow(/Besitzer/);
    expect(() => accounts.delete(bernd, infoId)).toThrow(/Besitzer/);
    expect(() => accounts.update(bernd, infoId, imapInput('X'), { password: 'x' })).toThrow(/Besitzer/);
    const identity = accounts.list(bernd)[0].identities[0];
    // Absenden mit der Identität des Team-Postfachs ist mit Vollzugriff erlaubt
    expect(accounts.getIdentity(bernd, identity.id, 'full').id).toBe(identity.id);
  });

  it('Mitglied entfernen oder Gruppe löschen entzieht den Zugriff', () => {
    const team = groups.create('Team', [bernd, clara]);
    accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'read' }]);
    expect(groups.setMembers(team.id, [clara]).sort()).toEqual([bernd, clara].sort());
    expect(accounts.access(bernd, infoId)).toBeNull();
    expect(accounts.access(clara, infoId)).toBe('read');
    expect(groups.delete(team.id)).toEqual([clara]);
    expect(accounts.access(clara, infoId)).toBeNull();
  });

  it('Gruppennamen sind eindeutig', () => {
    groups.create('Team');
    expect(() => groups.create('team')).toThrow(/gibt es bereits/);
  });

  it('eigene Postfächer zuerst, dann freigegebene nach Name', () => {
    const own = accounts.create(bernd, imapInput('Zeta'), { password: 'pw' }).id;
    const team = groups.create('Team', [bernd]);
    accounts.setShares(anna, infoId, [{ groupId: team.id, permission: 'read' }]);
    expect(accounts.list(bernd).map((a) => a.id)).toEqual([own, infoId]);
  });

  it('Fähigkeiten je Protokoll', () => {
    expect(accounts.capabilities('imap')).toEqual({ drafts: true, folders: true });
    expect(accounts.capabilities('eas', '14.1').drafts).toBe(false);
    expect(accounts.capabilities('eas', '16.1').drafts).toBe(true);
  });
});
