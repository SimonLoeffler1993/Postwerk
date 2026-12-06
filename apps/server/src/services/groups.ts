import type { GroupDTO } from '@postwerk/shared';
import type { Db } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';

interface GroupRow {
  id: string;
  name: string;
}

/** Benutzergruppen – Grundlage für Team-Postfächer (Freigaben an Gruppen) */
export class GroupService {
  constructor(private db: Db) {}

  list(): GroupDTO[] {
    const groups = this.db.all<GroupRow>('SELECT id, name FROM groups ORDER BY name COLLATE NOCASE');
    const members = this.db.all<{ group_id: string; user_id: string }>('SELECT group_id, user_id FROM group_members');
    return groups.map((g) => ({
      id: g.id,
      name: g.name,
      memberIds: members.filter((m) => m.group_id === g.id).map((m) => m.user_id),
    }));
  }

  get(id: string): GroupDTO {
    const g = this.list().find((x) => x.id === id);
    if (!g) throw notFound('Gruppe nicht gefunden');
    return g;
  }

  private assertUniqueName(name: string, exceptId?: string) {
    const row = this.db.get<{ id: string }>('SELECT id FROM groups WHERE name = ? COLLATE NOCASE', name);
    if (row && row.id !== exceptId) throw badRequest('Eine Gruppe mit diesem Namen gibt es bereits');
  }

  create(name: string, memberIds: string[] = []): GroupDTO {
    this.assertUniqueName(name);
    const id = newId();
    this.db.tx(() => {
      this.db.run('INSERT INTO groups (id, name) VALUES (?, ?)', id, name);
      this.writeMembers(id, memberIds);
    });
    return this.get(id);
  }

  rename(id: string, name: string): GroupDTO {
    this.get(id);
    this.assertUniqueName(name, id);
    this.db.run('UPDATE groups SET name = ? WHERE id = ?', name, id);
    return this.get(id);
  }

  /** Mitglieder ersetzen. Gibt alle betroffenen Benutzer zurück (vorher ∪ nachher). */
  setMembers(id: string, memberIds: string[]): string[] {
    const before = this.get(id).memberIds;
    this.db.tx(() => this.writeMembers(id, memberIds));
    return [...new Set([...before, ...memberIds])];
  }

  private writeMembers(id: string, memberIds: string[]) {
    this.db.run('DELETE FROM group_members WHERE group_id = ?', id);
    for (const uid of new Set(memberIds)) {
      if (!this.db.get('SELECT 1 FROM users WHERE id = ?', uid)) throw badRequest('Unbekannter Benutzer');
      this.db.run('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)', id, uid);
    }
  }

  /** Gruppe löschen. Gibt die bisherigen Mitglieder zurück. */
  delete(id: string): string[] {
    const members = this.get(id).memberIds;
    this.db.run('DELETE FROM groups WHERE id = ?', id);
    return members;
  }
}
