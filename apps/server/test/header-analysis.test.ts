import { describe, expect, it } from 'vitest';
import { analyzeHeaders, orgDomain, parseHeaderBlock, parseReceived } from '../src/mail/header-analysis.js';
import { extractHeaderBlock, parseRaw } from '../src/mail/mime.js';

const codes = (r: ReturnType<typeof analyzeHeaders>) => r.findings.map((f) => f.code);

const NEWSLETTER = [
  'Return-Path: <bounce-123@mail.shop.example>',
  'Delivered-To: anna@example.org',
  'Received: from mx.example.org (localhost [127.0.0.1])',
  '\tby mx.example.org (Postfix) with ESMTP id ABC',
  '\tfor <anna@example.org>; Tue, 8 Dec 2026 10:00:05 +0100 (CET)',
  'Received: from out.shop.example (out.shop.example [203.0.113.5])',
  '\tby mx.example.org (Postfix) with ESMTPS id DEF; Tue, 8 Dec 2026 10:00:02 +0100',
  'Authentication-Results: mx.example.org; dkim=pass (2048-bit key) header.d=shop.example header.s=s1;',
  '\tspf=pass (mx.example.org: domain of bounce-123@mail.shop.example designates 203.0.113.5 as permitted sender) smtp.mailfrom=bounce-123@mail.shop.example;',
  '\tdmarc=pass (policy=reject) header.from=shop.example',
  'Authentication-Results: evil.example; dkim=fail; spf=fail',
  'X-Spam-Status: No, score=-0.1 required=5.0 tests=DKIM_SIGNED,DKIM_VALID',
  'From: Shop <news@shop.example>',
  'To: anna@example.org',
  'Subject: Angebote',
  'Date: Tue, 8 Dec 2026 10:00:00 +0100',
  'Message-ID: <abc@mail.shop.example>',
  'List-Unsubscribe: <https://shop.example/u>',
  'MIME-Version: 1.0',
  'Content-Type: text/plain',
].join('\r\n');

const PHISHING = [
  'Received: from mx.example.org by mx.example.org with LMTP; Wed, 9 Dec 2026 12:00:10 +0000',
  'Received: from unknown (HELO bad.example) ([198.51.100.7]) by mx.example.org with SMTP; Wed, 9 Dec 2026 12:00:00 +0000',
  'Authentication-Results: mx.example.org; spf=softfail smtp.mailfrom=bad.example; dkim=none; dmarc=fail (p=reject) header.from=bank.example',
  'X-Spam-Status: Yes, score=8.2 required=5.0 tests=SPOOF',
  'From: "service@bank.example" <alert@bad.example>',
  'Reply-To: collect@other.example',
  'Subject: Konto gesperrt',
  'Date: Wed, 9 Dec 2026 12:00:00 +0000',
].join('\r\n');

describe('Header-Analyse', () => {
  it('extrahiert den Header-Block aus der Rohnachricht', async () => {
    const raw = Buffer.from(`Subject: Hi\r\nX-Test: a\r\n b\r\n\r\nKörper\r\n\r\nmehr`);
    expect(extractHeaderBlock(raw)).toBe('Subject: Hi\r\nX-Test: a\r\n b');
    expect((await parseRaw(raw)).headers).toBe('Subject: Hi\r\nX-Test: a\r\n b');
    expect(extractHeaderBlock(Buffer.from('Subject: Hi\n\nText'))).toBe('Subject: Hi');
  });

  it('entfaltet gefaltete Header', () => {
    expect(parseHeaderBlock('Subject: a\r\n\tb\r\nX-A:  c ')).toEqual([
      { name: 'Subject', value: 'a b' },
      { name: 'X-A', value: 'c' },
    ]);
  });

  it('bestimmt die registrierbare Domain', () => {
    expect(orgDomain('mail.shop.example')).toBe('shop.example');
    expect(orgDomain('a.b.example.co.uk')).toBe('example.co.uk');
  });

  it('zerlegt Received-Header', () => {
    const hop = parseReceived('from a.example (a.example [1.2.3.4]) by b.example (Postfix) with ESMTPS id X; Tue, 8 Dec 2026 10:00:00 +0100');
    expect(hop).toMatchObject({ from: 'a.example (a.example [1.2.3.4])', by: 'b.example', with: 'ESMTPS', date: '2026-12-08T09:00:00.000Z' });
  });

  it('bewertet einen sauberen Newsletter als unauffällig', () => {
    const r = analyzeHeaders(NEWSLETTER, { from: [{ name: 'Shop', address: 'news@shop.example' }], replyTo: [] });
    expect(r.auth).toEqual({
      spf: { result: 'pass', domain: 'mail.shop.example' },
      dkim: { result: 'pass', domain: 'shop.example' },
      dmarc: { result: 'pass', domain: 'shop.example' },
    });
    // fremder, unten stehender Authentication-Results-Header wird ignoriert
    expect(codes(r)).not.toContain('spfFail');
    expect(r.spam).toEqual({ score: -0.1, threshold: 5, flagged: false, source: 'X-Spam-Status' });
    expect(codes(r)).toEqual(expect.arrayContaining(['spamScoreLow', 'spfPass', 'dkimPass', 'dmarcPass', 'bulk']));
    expect(codes(r)).not.toContain('returnPathDiffers');
    expect(r.hops).toHaveLength(2);
    expect(r.hops[0].from).toContain('out.shop.example');
    expect(r.hops[1].delaySec).toBe(3);
    expect(r.verdict).toBe('ok');
    expect(r.groups.map((g) => g.category)).toEqual(['sender', 'auth', 'spam', 'route', 'list', 'technical']);
    expect(r.raw).toBe(NEWSLETTER);
  });

  it('erkennt Phishing-Merkmale und Server-Spam-Markierung', () => {
    const r = analyzeHeaders(PHISHING, {
      from: [{ name: 'service@bank.example', address: 'alert@bad.example' }],
      replyTo: [{ address: 'collect@other.example' }],
    });
    expect(codes(r)).toEqual(
      expect.arrayContaining(['spamFlagged', 'spfSoftfail', 'dkimNone', 'dmarcFail', 'displayNameSpoof', 'replyToDiffers', 'messageIdMissing']),
    );
    expect(r.findings[0].level).toBe('bad');
    expect(r.verdict).toBe('spam');
  });

  it('liest Rspamd- und Microsoft-Bewertungen', () => {
    const rspamd = analyzeHeaders('X-Spamd-Result: default: False [3.40 / 15.00];\r\nX-Rspamd-Score: 3.40', { from: [], replyTo: [] });
    expect(rspamd.spam).toEqual({ score: 3.4, threshold: 15, flagged: false, source: 'X-Spamd-Result' });
    const ms = analyzeHeaders(
      'Authentication-Results: spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=x.example; dkim=pass header.d=x.example;dmarc=pass action=none header.from=x.example\r\nX-MS-Exchange-Organization-SCL: 6',
      { from: [{ address: 'a@x.example' }], replyTo: [] },
    );
    expect(ms.auth.dmarc.result).toBe('pass');
    expect(ms.spam).toMatchObject({ score: 6, threshold: 5, flagged: true, source: 'SCL' });
    expect(ms.verdict).toBe('spam');
  });

  it('meldet fehlende Prüfergebnisse nur als Hinweis', () => {
    const r = analyzeHeaders('From: a@x.example\r\nDKIM-Signature: v=1; a=rsa-sha256; d=x.example; s=s\r\nMessage-ID: <1@x.example>\r\nDate: Tue, 8 Dec 2026 10:00:00 +0100', {
      from: [{ address: 'a@x.example' }],
      replyTo: [],
    });
    expect(codes(r)).toEqual(['authMissing', 'dkimUnverified']);
    expect(r.verdict).toBe('ok');
  });

  it('warnt bei Datum in der Zukunft', () => {
    const r = analyzeHeaders('Date: Tue, 8 Dec 2027 10:00:00 +0100\r\nMessage-ID: <1@x.example>', { from: [{ address: 'a@x.example' }], replyTo: [] }, new Date('2026-12-08T10:00:00Z'));
    expect(codes(r)).toContain('dateFuture');
  });
});
