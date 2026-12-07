import type { GroupDTO } from '@postwerk/shared';
import type { Db, Tx } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';

/** Benutzergruppen – Grundlage für Team-Postfächer (Freigaben an Gruppen) */
export class GroupService {
  constructor(private db: Db) {}

  async list(): Promise<GroupDTO[]> {
    const groups = await this.db.group.findMany({ include: { members: { select: { userId: true } } } });
    return groups
      .map((g) => ({ id: g.id, name: g.name, memberIds: g.members.map((m) => m.userId) }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  async get(id: string): Promise<GroupDTO> {
    const g = await this.db.group.findUnique({ where: { id }, include: { members: { select: { userId: true } } } });
    if (!g) throw notFound('Gruppe nicht gefunden');
    return { id: g.id, name: g.name, memberIds: g.members.map((m) => m.userId) };
  }

  /** Spalte name hat COLLATE NOCASE – der Vergleich ignoriert Groß-/Kleinschreibung */
  private async assertUniqueName(name: string, exceptId?: string) {
    const row = await this.db.group.findUnique({ where: { name }, select: { id: true } });
    if (row && row.id !== exceptId) throw badRequest('Eine Gruppe mit diesem Namen gibt es bereits');
  }

  async create(name: string, memberIds: string[] = []): Promise<GroupDTO> {
    await this.assertUniqueName(name);
    const id = newId();
    await this.db.$transaction(async (tx) => {
      await tx.group.create({ data: { id, name } });
      await this.writeMembers(tx, id, memberIds);
    });
    return this.get(id);
  }

  async rename(id: string, name: string): Promise<GroupDTO> {
    await this.get(id);
    await this.assertUniqueName(name, id);
    await this.db.group.update({ where: { id }, data: { name } });
    return this.get(id);
  }

  /** Mitglieder ersetzen. Gibt alle betroffenen Benutzer zurück (vorher ∪ nachher). */
  async setMembers(id: string, memberIds: string[]): Promise<string[]> {
    const before = (await this.get(id)).memberIds;
    await this.db.$transaction((tx) => this.writeMembers(tx, id, memberIds));
    return [...new Set([...before, ...memberIds])];
  }

  private async writeMembers(tx: Tx, id: string, memberIds: string[]) {
    const ids = [...new Set(memberIds)];
    const known = await tx.user.count({ where: { id: { in: ids } } });
    if (known !== ids.length) throw badRequest('Unbekannter Benutzer');
    await tx.groupMember.deleteMany({ where: { groupId: id } });
    if (ids.length) await tx.groupMember.createMany({ data: ids.map((userId) => ({ groupId: id, userId })) });
  }

  /** Gruppe löschen. Gibt die bisherigen Mitglieder zurück. */
  async delete(id: string): Promise<string[]> {
    const members = (await this.get(id)).memberIds;
    await this.db.group.delete({ where: { id } });
    return members;
  }
}
