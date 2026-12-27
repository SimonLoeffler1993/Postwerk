import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  createMailboxSchema,
  deleteSchema,
  draftSchema,
  flagsSchema,
  mdnSchema,
  isEmptySearch,
  MESSAGE_SORT_FIELDS,
  moveSchema,
  parseSearch,
  saveAttachmentsSchema,
  SEARCH_MAX_LENGTH,
  UNIFIED_MAX,
  type AccountAccess,
  type DraftInput,
  type HeaderAnalysisDTO,
  type MessageDTO,
  type SavedAttachmentsDTO,
  type UnifiedMessageListDTO,
} from '@postwerk/shared';
import { authGuard, requireUser, type AppContext } from '../context.js';
import { parse } from '../lib/validate.js';
import { badRequest, HttpError, mailServerError } from '../lib/errors.js';
import { sanitizeEmailHtml, textToHtml } from '../lib/sanitize.js';
import type { AttachmentContent, MailProvider, OutgoingAttachment, OutgoingMessage } from '../mail/provider.js';
import type { UploadStore } from '../services/uploads.js';
import type { NextcloudService } from '../services/nextcloud/index.js';
import { findCalendarPart } from '../services/nextcloud/invitations.js';
import { cloudLinksHtml, cloudPlaceholderHtml, insertCloudBlock } from '../services/nextcloud/linkBlock.js';
import { config } from '../config.js';
import { addressedIdentity, buildMdn, inlineDataImages, wrapHtml } from '../mail/mime.js';
import { analyzeHeaders } from '../mail/header-analysis.js';
import { mergeLists, mergePage } from '../mail/unified.js';

const SAFE_INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'application/pdf', 'text/plain']);

function contentDisposition(type: 'inline' | 'attachment', filename: string) {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** Fehler eines Providers in verständliche HTTP-Fehler übersetzen */
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw mailServerError(err);
  }
}

export default async function mailRoutes(
  app: FastifyInstance,
  { ctx, uploads, nextcloud }: { ctx: AppContext; uploads: UploadStore; nextcloud: NextcloudService },
) {
  app.addHook('preHandler', authGuard);

  type P = { Params: { accountId: string } };
  /**
   * Provider mit Rechteprüfung. Team-Postfächer: 'read' erlaubt Lesen und den
   * Gelesen-Status, alles Weitere (verschieben, löschen, senden, Ordner) braucht 'full'.
   */
  const provider = (req: FastifyRequest<P>, need: AccountAccess = 'read'): Promise<MailProvider> =>
    ctx.manager.get(requireUser(req).id, req.params.accountId, need);
  /** Änderung an alle Benutzer mit Zugriff melden (Team-Postfächer) */
  const notifyChanged = async (req: FastifyRequest<P>, mailboxId: string | null = null) => {
    for (const uid of await ctx.accounts.usersWithAccess(req.params.accountId)) {
      ctx.hub.send(uid, { type: 'mailbox.changed', accountId: req.params.accountId, mailboxId });
    }
  };

  /* ------------------------------ Ordner ------------------------------ */

  app.get<P>('/api/accounts/:accountId/mailboxes', async (req) => run(async () => (await provider(req)).listMailboxes()));

  app.post<P>('/api/accounts/:accountId/mailboxes', async (req) => {
    const { name, parentId } = parse(createMailboxSchema, req.body);
    await run(async () => (await provider(req, 'full')).createMailbox(name, parentId));
    await notifyChanged(req);
    return { ok: true };
  });

  app.post<P>('/api/accounts/:accountId/mailboxes/rename', async (req) => {
    const { id, name } = parse(z.object({ id: z.string().min(1), name: z.string().trim().min(1).max(200) }), req.body);
    await run(async () => (await provider(req, 'full')).renameMailbox(id, name));
    await notifyChanged(req);
    return { ok: true };
  });

  app.post<P>('/api/accounts/:accountId/mailboxes/delete', async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1) }), req.body);
    await run(async () => (await provider(req, 'full')).deleteMailbox(id));
    await notifyChanged(req);
    return { ok: true };
  });

  /* ---------------------------- Nachrichten ---------------------------- */

  const listQuery = z.object({
    mailbox: z.string().min(1),
    offset: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    q: z.string().trim().max(SEARCH_MAX_LENGTH).optional(),
    unread: z.enum(['0', '1']).optional(),
    flagged: z.enum(['0', '1']).optional(),
    sort: z.enum(MESSAGE_SORT_FIELDS).default('date'),
    dir: z.enum(['asc', 'desc']).default('desc'),
  });

  app.get<P>('/api/accounts/:accountId/messages', async (req) => {
    const q = parse(listQuery, req.query);
    return run(async () =>
      (await provider(req)).listMessages(q.mailbox, {
        offset: q.offset,
        limit: q.limit,
        search: q.q || undefined,
        unreadOnly: q.unread === '1',
        flaggedOnly: q.flagged === '1',
        sort: { field: q.sort, dir: q.dir },
      }),
    );
  });

  /**
   * „Alle Posteingänge“: src = accountId:mailboxId (mehrfach). Account-IDs enthalten kein ':'.
   * pos = Position je src in gleicher Reihenfolge (aus `next` der vorigen Seite), ohne Angabe von vorne.
   */
  const unifiedQuery = listQuery.omit({ mailbox: true }).extend({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    src: z
      .union([z.string(), z.array(z.string())])
      .transform((v) => (Array.isArray(v) ? v : [v]))
      .pipe(z.array(z.string().regex(/^[^:]+:.+$/)).min(1).max(50)),
    pos: z
      .union([z.string(), z.array(z.string())])
      .transform((v) => (Array.isArray(v) ? v : [v]))
      .pipe(z.array(z.string().regex(/^\d{1,9}$/).transform(Number)).max(50))
      .optional(),
  });

  app.get('/api/messages/unified', async (req) => {
    const user = requireUser(req);
    const q = parse(unifiedQuery, req.query);
    // Vor der Umstellung auf pos geladene Oberfläche: Seite 1 wäre die falsche Antwort
    if (q.offset > 0) throw badRequest('Postwerk wurde aktualisiert – bitte die Seite neu laden');
    const positions = q.pos ?? q.src.map(() => 0);
    if (positions.length !== q.src.length) throw badRequest('pos und src müssen gleich viele Werte haben');
    const sources = q.src.map((s) => {
      const i = s.indexOf(':');
      return { accountId: s.slice(0, i), mailboxId: s.slice(i + 1) };
    });
    const results = await Promise.allSettled(
      sources.map(async ({ accountId, mailboxId }, i) =>
        (await ctx.manager.get(user.id, accountId)).listMessages(mailboxId, {
          offset: positions[i],
          limit: q.limit,
          search: q.q || undefined,
          unreadOnly: q.unread === '1',
          flaggedOnly: q.flagged === '1',
          sort: { field: q.sort, dir: q.dir },
        }),
      ),
    );
    results.forEach((r, i) => {
      if (r.status === 'rejected' && !(r.reason instanceof HttpError)) req.log.warn({ err: r.reason, accountId: sources[i].accountId }, 'gemeinsame Liste: Postfach nicht erreichbar');
    });
    return mergePage(
      sources.map((s, i) => ({ accountId: s.accountId, result: results[i] })),
      positions,
      q.limit,
      { field: q.sort, dir: q.dir },
    );
  });

  /** Ordnerübergreifende Suche: in den Postfächern `account` (mehrfach), ohne Angabe in allen zugänglichen */
  const searchQuery = unifiedQuery.omit({ src: true, pos: true }).extend({
    q: z.string().trim().min(1).max(SEARCH_MAX_LENGTH),
    account: z
      .union([z.string(), z.array(z.string())])
      .transform((v) => (Array.isArray(v) ? v : [v]))
      .pipe(z.array(z.string().min(1)).max(50))
      .optional(),
    trash: z.enum(['0', '1']).optional(),
  });

  app.get('/api/messages/search', async (req, reply) => {
    const user = requireUser(req);
    const q = parse(searchQuery, req.query);
    if (q.offset + q.limit > UNIFIED_MAX) throw badRequest(`Die Suche reicht höchstens ${UNIFIED_MAX} Treffer zurück`);
    if (isEmptySearch(parseSearch(q.q))) return mergeLists([], q.offset, q.limit);
    const accountIds = [...new Set(q.account ?? (await ctx.accounts.listRecords(user.id)).map((a) => a.id))];
    // Tippt der Benutzer weiter, bricht der Browser die Anfrage ab – dann nicht weitersuchen
    const abort = new AbortController();
    reply.raw.on('close', () => abort.abort());
    const sort = { field: q.sort, dir: q.dir };
    const search = async (accountId: string, offset: number, limit: number) =>
      (await ctx.manager.get(user.id, accountId)).searchMessages({
        offset,
        limit,
        search: q.q,
        unreadOnly: q.unread === '1',
        flaggedOnly: q.flagged === '1',
        sort,
        includeTrash: q.trash === '1',
        signal: abort.signal,
      });
    // Nur ein Postfach: direkt blättern und den eigentlichen Fehler zeigen statt einer leeren Liste
    if (accountIds.length === 1) {
      const [accountId] = accountIds;
      const r = await run(() => search(accountId, q.offset, q.limit));
      return {
        ...r,
        items: r.items.map((m) => ({ ...m, accountId })),
        failed: [],
        ...(r.incomplete ? { incompleteAccounts: [accountId] } : {}),
      } satisfies UnifiedMessageListDTO;
    }
    const results = await Promise.allSettled(accountIds.map((id) => search(id, 0, q.offset + q.limit)));
    results.forEach((r, i) => {
      if (r.status === 'rejected' && !abort.signal.aborted && !(r.reason instanceof HttpError)) {
        req.log.warn({ err: r.reason, accountId: accountIds[i] }, 'Suche: Postfach nicht erreichbar');
      }
    });
    return mergeLists(
      accountIds.map((accountId, i) => ({ accountId, result: results[i] })),
      q.offset,
      q.limit,
      sort,
    );
  });

  app.get<{ Params: { accountId: string; messageId: string }; Querystring: { remote?: string } }>(
    '/api/accounts/:accountId/messages/:messageId',
    async (req): Promise<MessageDTO> => {
      const user = requireUser(req);
      const { accountId, messageId } = req.params;
      const { summary, parsed } = await run(async () => (await ctx.manager.get(user.id, accountId)).getMessage(messageId));
      const prefs = await ctx.users.getPrefs(user.id);
      const allowRemote = req.query.remote === '1' || (req.query.remote !== '0' && prefs.loadRemoteImages);
      const base = `/api/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/attachments/`;
      const byCid = new Map(parsed.attachments.filter((a) => a.cid).map((a) => [a.cid!, a]));
      const usedCids = new Set<string>();

      let html: string | null = null;
      let hasRemoteContent = false;
      if (parsed.html) {
        const r = sanitizeEmailHtml(parsed.html, {
          allowRemote,
          cidUrl: (cid) => {
            const att = byCid.get(cid);
            if (!att) return null;
            usedCids.add(cid);
            return base + encodeURIComponent(att.id);
          },
          proxyUrl: (url) => `/api/proxy/image?url=${encodeURIComponent(url)}`,
        });
        html = r.html;
        hasRemoteContent = r.hasRemoteContent;
      } else if (parsed.text) {
        html = textToHtml(parsed.text);
      }

      return {
        ...summary,
        from: parsed.from.length ? parsed.from : summary.from,
        to: parsed.to,
        cc: parsed.cc,
        bcc: parsed.bcc,
        replyTo: parsed.replyTo,
        subject: parsed.subject || summary.subject,
        messageIdHeader: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
        html,
        text: parsed.text,
        hasRemoteContent,
        // im Text eingebettete Bilder nicht als Anhang anzeigen
        attachments: parsed.attachments
          .filter((a) => !(a.cid && usedCids.has(a.cid)))
          .map(({ content: _c, ...a }) => a),
        calendarPartId: findCalendarPart(parsed.attachments)?.id ?? null,
        mdnRequestedBy: parsed.mdnRequestedBy,
        mdnSuspicious: parsed.mdnSuspicious,
        mdnSent: !!summary.mdnSent,
      };
    },
  );

  // Header-Ansicht: roher Header-Block, gruppiert und mit einfacher Spam-/Phishing-Analyse
  app.get<{ Params: { accountId: string; messageId: string } }>(
    '/api/accounts/:accountId/messages/:messageId/headers',
    async (req): Promise<HeaderAnalysisDTO> => {
      const user = requireUser(req);
      const { accountId, messageId } = req.params;
      const { parsed } = await run(async () => (await ctx.manager.get(user.id, accountId)).getMessage(messageId));
      return analyzeHeaders(parsed.headers, parsed);
    },
  );

  app.get<{
    Params: { accountId: string; messageId: string; attachmentId: string };
    Querystring: { download?: string };
  }>('/api/accounts/:accountId/messages/:messageId/attachments/:attachmentId', async (req, reply) => {
    const user = requireUser(req);
    const { accountId, messageId, attachmentId } = req.params;
    const att = await run(async () => (await ctx.manager.get(user.id, accountId)).getAttachment(messageId, attachmentId));
    const type = att.contentType.toLowerCase().split(';')[0].trim();
    const inline = req.query.download !== '1' && SAFE_INLINE.has(type);
    reply
      .header('Content-Type', inline ? (type === 'text/plain' ? 'text/plain; charset=utf-8' : type) : 'application/octet-stream')
      .header('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', att.filename))
      .header('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=3600');
    return reply.send(att.content);
  });

  // Anhänge direkt vom Mailserver in die Nextcloud des Benutzers legen
  app.post<{ Params: { accountId: string; messageId: string } }>(
    '/api/accounts/:accountId/messages/:messageId/attachments/save',
    async (req): Promise<SavedAttachmentsDTO> => {
      const user = requireUser(req);
      const { accountId, messageId } = req.params;
      const { attachmentIds, folder } = parse(saveAttachmentsSchema, req.body);
      // vorab prüfen, damit ohne Verbindung nichts vom Mailserver geladen wird
      await nextcloud.requireLink(user.id);
      const files: AttachmentContent[] = [];
      await run(async () => {
        const p = await ctx.manager.get(user.id, accountId);
        for (const id of new Set(attachmentIds)) files.push(await p.getAttachment(messageId, id));
      });
      return nextcloud.saveFiles(user.id, folder, files);
    },
  );

  app.post<P>('/api/accounts/:accountId/messages/flags', async (req) => {
    const { ids, seen, flagged } = parse(flagsSchema, req.body);
    // Gelesen-Status darf auch Lesezugriff ändern, Kennzeichnen nur mit Vollzugriff
    await run(async () => (await provider(req, flagged === undefined ? 'read' : 'full')).setFlags(ids, { seen, flagged }));
    await notifyChanged(req);
    return { ok: true };
  });

  // Angeforderte Lesebestätigung senden oder ablehnen – beides markiert die Nachricht ($MDNSent)
  app.post<{ Params: { accountId: string; messageId: string } }>(
    '/api/accounts/:accountId/messages/:messageId/mdn',
    async (req) => {
      const user = requireUser(req);
      const { accountId, messageId } = req.params;
      const { action, automatic } = parse(mdnSchema, req.body);
      const p = await run(() => ctx.manager.get(user.id, accountId, 'full'));
      if (action === 'send') {
        const { summary, parsed } = await run(() => p.getMessage(messageId));
        if (!parsed.mdnRequestedBy) throw badRequest('Für diese Nachricht wurde keine Lesebestätigung angefordert');
        if (summary.mdnSent) return { ok: true };
        // automatisch nur bei unverdächtigen Anforderungen (RFC 8098 2.1)
        if (automatic && parsed.mdnSuspicious) throw badRequest('Diese Lesebestätigung muss manuell bestätigt werden');
        // Absender: die Identität, an die die Nachricht ging – sonst die Standard-Identität
        const account = await ctx.accounts.getRecord(user.id, accountId, 'full');
        const identities = await ctx.accounts.identities(accountId);
        const identity = addressedIdentity(identities, parsed) ?? identities[0];
        const from = identity ? { name: identity.name || undefined, address: identity.email } : { address: account.email };
        const prefs = await ctx.users.getPrefs(user.id);
        const raw = await buildMdn({ original: parsed, from, to: parsed.mdnRequestedBy, automatic: !!automatic, language: prefs.language });
        await run(() => p.sendRaw(raw, from.address, parsed.mdnRequestedBy!.address));
      }
      await run(() => p.markMdnSent(messageId));
      await notifyChanged(req);
      return { ok: true };
    },
  );

  app.post<P>('/api/accounts/:accountId/messages/move', async (req) => {
    const { ids, targetMailboxId } = parse(moveSchema, req.body);
    await run(async () => (await provider(req, 'full')).move(ids, targetMailboxId));
    await notifyChanged(req);
    return { ok: true };
  });

  app.post<P>('/api/accounts/:accountId/messages/delete', async (req) => {
    const { ids, permanent } = parse(deleteSchema, req.body);
    await run(async () => (await provider(req, 'full')).delete(ids, permanent));
    await notifyChanged(req);
    return { ok: true };
  });

  /* ------------------------------ Verfassen ------------------------------ */

  /**
   * Ausgehende Nachricht zusammenbauen. `cloudUploads` werden nur beim Senden in die Nextcloud
   * geladen und als Link eingefügt – ein Entwurf bekommt nur einen Platzhalter. `rollback`
   * entfernt die hochgeladenen Dateien wieder, falls der Versand danach scheitert.
   */
  const buildOutgoing = async (
    req: FastifyRequest<P>,
    d: DraftInput,
    mode: 'send' | 'draft',
  ): Promise<{ msg: OutgoingMessage; rollback: () => Promise<void> }> => {
    const user = requireUser(req);
    const account = await ctx.accounts.getRecord(user.id, req.params.accountId, 'full');
    const identity = d.identityId
      ? await ctx.accounts.getIdentity(user.id, d.identityId, 'full')
      : await ctx.accounts.defaultIdentity(account.id);
    if (identity && identity.accountId !== account.id) throw badRequest('Identität gehört nicht zu diesem Postfach');
    const from = identity ? { name: identity.name || undefined, address: identity.email } : { address: account.email };

    const attachments: OutgoingAttachment[] = [];
    for (const id of d.uploads) {
      const info = await uploads.info(user.id, id);
      if (info.size > config.maxUploadMb * 1024 * 1024) {
        throw new HttpError(413, `„${info.filename}“ ist zu groß für einen Anhang (max. ${config.maxUploadMb} MB) – bitte als Nextcloud-Link senden`, 'too_large');
      }
      const u = await uploads.read(user.id, id);
      attachments.push({ filename: u.filename, contentType: u.contentType, content: u.content });
    }
    if (d.forwardAttachments?.attachmentIds.length) {
      const p = await provider(req, 'full');
      for (const attId of d.forwardAttachments.attachmentIds) {
        const a = await run(async () => p.getAttachment(d.forwardAttachments!.messageId, attId));
        attachments.push({ filename: a.filename, contentType: a.contentType, content: a.content });
      }
    }
    // Eingebettete Bilder (data:-URIs aus dem Editor) als CID-Anhänge versenden
    const embedded = inlineDataImages(d.html);
    let html = embedded.html;
    let n = embedded.attachments.length;
    attachments.push(...embedded.attachments);
    // Bilder aus vorhandenen Nachrichten (wieder geöffneter Entwurf, Zitat beim Antworten/Weiterleiten)
    // stehen als Postwerk-URL im Text – Empfänger und andere Programme können die nicht laden
    const ownPrefix = `/api/accounts/${encodeURIComponent(req.params.accountId)}/messages/`;
    const inlineRe = /src="(\/api\/accounts\/[^"/]+\/messages\/([^"/]+)\/attachments\/([^"/?]+))"/g;
    const refs = new Map<string, { messageId: string; attachmentId: string }>();
    for (const m of html.matchAll(inlineRe)) {
      if (!m[1].startsWith(ownPrefix)) continue;
      refs.set(m[1], { messageId: decodeURIComponent(m[2]), attachmentId: decodeURIComponent(m[3]) });
    }
    if (refs.size) {
      const p = await provider(req, 'full');
      const cids = new Map<string, string>();
      for (const [url, ref] of refs) {
        let a: Awaited<ReturnType<MailProvider['getAttachment']>>;
        try {
          a = await run(async () => p.getAttachment(ref.messageId, ref.attachmentId));
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new HttpError((err as HttpError).statusCode ?? 502, `Ein eingebettetes Bild konnte nicht übernommen werden: ${reason}`, 'inline_image');
        }
        const cid = `img${++n}.${Date.now()}@postwerk`;
        attachments.push({ filename: a.filename || `bild-${n}`, contentType: a.contentType, content: a.content, cid, inline: true });
        cids.set(url, cid);
      }
      html = html.replace(inlineRe, (all, url: string) => (cids.has(url) ? `src="cid:${cids.get(url)}"` : all));
    }
    // Über den Bild-Proxy geladene externe Bilder wieder auf die Original-Adresse setzen
    html = html.replace(/src="\/api\/proxy\/image\?url=([^"]+)"/g, (all, enc: string) => {
      try {
        const url = decodeURIComponent(enc.replace(/&amp;/g, '&'));
        return /^https?:\/\//i.test(url) ? `src="${url.replace(/"/g, '%22')}"` : all;
      } catch {
        return all;
      }
    });

    let rollback = async () => {};
    if (d.cloudUploads.length || d.cloudFiles.length) {
      const lang = (await ctx.users.getPrefs(user.id)).language;
      if (mode === 'send') {
        // Hochgeladene Dateien in die Nextcloud laden, vorhandene Dateien direkt freigeben
        const fromUploads = d.cloudUploads.length ? await nextcloud.shareUploads(user.id, d.cloudUploads, d.cloudShare) : null;
        let fromFiles: Awaited<ReturnType<typeof nextcloud.shareFiles>> | null = null;
        try {
          if (d.cloudFiles.length) fromFiles = await nextcloud.shareFiles(user.id, d.cloudFiles, d.cloudShare);
        } catch (err) {
          await fromUploads?.rollback();
          throw err;
        }
        rollback = async () => {
          await fromUploads?.rollback();
          await fromFiles?.rollback();
        };
        html = insertCloudBlock(html, cloudLinksHtml([...(fromUploads?.links ?? []), ...(fromFiles?.links ?? [])], lang));
      } else {
        const files = [
          ...(await Promise.all(d.cloudUploads.map((id) => uploads.info(user.id, id)))),
          ...(await Promise.all(d.cloudFiles.map((p) => nextcloud.fileInfo(user.id, p)))).map((f) => ({ filename: f.name, size: f.size })),
        ];
        html = insertCloudBlock(html, cloudPlaceholderHtml(files, lang));
      }
    } else {
      // Vorschau-Markierung ohne Cloud-Dateien (z. B. aus einem alten Entwurf) entfernen
      html = insertCloudBlock(html, null);
    }

    const msg: OutgoingMessage = {
      from,
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      replyTo: d.replyTo ?? identity?.replyTo ?? [],
      subject: d.subject,
      html: wrapHtml(html),
      text: d.text,
      inReplyTo: d.inReplyTo ?? null,
      references: d.references,
      attachments,
      readReceiptTo: d.requestReadReceipt ? from : undefined,
      dsn: mode === 'send' && !!d.requestDeliveryReceipt,
    };
    return { msg, rollback };
  };

  app.post<P>('/api/accounts/:accountId/send', { bodyLimit: 60 * 1024 * 1024 }, async (req) => {
    const user = requireUser(req);
    const d = parse(draftSchema, req.body);
    if (!d.to.length && !d.cc.length && !d.bcc.length) throw badRequest('Mindestens ein Empfänger ist erforderlich');
    const { msg, rollback } = await buildOutgoing(req, d, 'send');
    try {
      await run(async () => (await provider(req, 'full')).send(msg, { replyToMessageId: d.replyToMessageId, draftId: d.draftId }));
    } catch (err) {
      await rollback();
      throw err;
    }
    for (const id of [...d.uploads, ...d.cloudUploads]) await uploads.remove(user.id, id);
    await notifyChanged(req);
    return { ok: true };
  });

  app.post<P>('/api/accounts/:accountId/drafts', { bodyLimit: 60 * 1024 * 1024 }, async (req) => {
    const d = parse(draftSchema, req.body);
    const { msg } = await buildOutgoing(req, d, 'draft');
    const p = await provider(req, 'full');
    const id = await run(async () => p.saveDraft(msg));
    const warnings: string[] = [];
    // Vorversion erst nach erfolgreichem Speichern entfernen; scheitert das, nicht still schlucken
    if (d.draftId && d.draftId !== id) {
      try {
        await run(async () => p.delete([d.draftId!], true));
      } catch (err) {
        req.log.warn({ err, accountId: req.params.accountId }, 'Entwurf: Vorversion nicht gelöscht');
        warnings.push(`Die vorherige Version konnte nicht gelöscht werden (${err instanceof Error ? err.message : String(err)}) – im Entwurfsordner liegt jetzt eine Kopie.`);
      }
    }
    if (!id) warnings.push('Der Mailserver meldet keine ID für den Entwurf – weiteres Speichern legt jeweils eine neue Kopie an.');
    await notifyChanged(req);
    return { id, ...(warnings.length ? { warning: warnings.join(' ') } : {}) };
  });
}

/** Minimales HTML-Gerüst für ausgehende Mails */
