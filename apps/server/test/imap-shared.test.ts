import { describe, expect, it } from 'vitest';
import { classifySharedPath, rightsReadOnly, sharedNamespaces } from '../src/mail/imap.js';

describe('IMAP-Namespaces (RFC 2342)', () => {
  // Dovecot-typisch: Other Users mit Trenner "/", öffentliche Ordner unter "Public/"
  const ns = sharedNamespaces({
    other: [{ prefix: 'Other Users/', delimiter: '/' }],
    shared: [{ prefix: 'Public', delimiter: '/' }, { prefix: '', delimiter: '/' }],
  });

  it('normalisiert Präfixe und ignoriert leere', () => {
    expect(ns).toEqual([
      { kind: 'other', prefix: 'Other Users/', delimiter: '/' },
      { kind: 'public', prefix: 'Public/', delimiter: '/' },
    ]);
    expect(sharedNamespaces(undefined)).toEqual([]);
    expect(sharedNamespaces({ other: false, shared: false })).toEqual([]);
  });

  it('leitet Besitzer und Wurzel aus dem Pfad ab', () => {
    expect(classifySharedPath('INBOX', ns)).toBeNull();
    expect(classifySharedPath('Other Users/anna/INBOX', ns)).toMatchObject({
      owner: 'anna',
      rootPath: 'Other Users/anna',
      ns: { kind: 'other' },
    });
    expect(classifySharedPath('Other Users/anna', ns)).toMatchObject({ owner: 'anna', rootPath: 'Other Users/anna' });
    expect(classifySharedPath('Other Users', ns)).toMatchObject({ owner: undefined, rootPath: 'Other Users' });
    expect(classifySharedPath('Public/Vertrieb/2026', ns)).toMatchObject({ rootPath: 'Public', ns: { kind: 'public' } });
  });

  it('funktioniert mit Punkt-Trenner (Courier/Cyrus)', () => {
    const dot = sharedNamespaces({ other: [{ prefix: 'user.', delimiter: '.' }], shared: false });
    expect(classifySharedPath('user.bernd.Sent', dot)).toMatchObject({ owner: 'bernd', rootPath: 'user.bernd' });
    expect(classifySharedPath('INBOX.user', dot)).toBeNull();
  });

  it('bewertet MYRIGHTS', () => {
    expect(rightsReadOnly(null)).toBe(false);
    expect(rightsReadOnly('lrs')).toBe(true);
    expect(rightsReadOnly('lrswi')).toBe(false);
    expect(rightsReadOnly('lrswipkxtecda')).toBe(false);
  });
});
