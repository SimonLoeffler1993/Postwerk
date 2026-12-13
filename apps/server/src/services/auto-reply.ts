import type { FastifyBaseLogger } from 'fastify';
import type { z } from 'zod';
import type { AddressDTO, AutoReplyDTO, autoReplyInputSchema, MessageSummaryDTO } from '@postwerk/shared';
import type { Db } from '../db/index.js';
import type { AutoReply } from '../generated/prisma/client';
import { analyzeHeaders } from '../mail/header-analysis.js';
import type { MailManager } from '../mail/manager.js';
import { addressedIdentity, buildRaw, inlineDataImages, newMessageId, wrapHtml, type ParsedMessage } from '../mail/mime.js';
import type { AccountRecord, MailProvider, ProviderEvent } from '../mail/provider.js';
import type { AccountService } from './accounts.js';
import type { UserService } from './users.js';

const PAGE = 100;
const MAX_PAGES = 5;
/** So weit darf das Datum des Absenders vor der Aktivierung liegen, ohne dass die Mail ungeprüft übersprungen wird */
const DATE_TOLERANCE_MS = 2 * 86_400_000;
const RESCAN_MS = 10 * 60_000;

type Period = Pick<AutoReply, 'enabled' | 'startsAt' | 'endsAt'>;

export function isAutoReplyActive(r: Period, now = new Date()): boolean {
  return r.enabled && (!r.startsAt || r.startsAt <= now) && (!r.endsAt || r.endsAt > now);
}

/** Nur Mails ab diesem Zeitpunkt werden beantwortet */
const activeFrom = (r: Pick<AutoReply, 'startsAt' | 'activatedAt'>) =>
  r.startsAt && r.startsAt > r.activatedAt ? r.startsAt : r.activatedAt;

/* ------------------------------ Regeln (RFC 3834) ------------------------------ */

/** Adressen, hinter denen kein Mensch liest */
const MACHINE_LOCAL_PART =
  /(?:^|[-_.+])(?:no|do[-_.]?not|donot)[-_.]?reply|^(?:mailer-daemon|postmaster|listserv|majordomo|owner-.*|.*-request)$|^bounces?(?:[-_.+=]|$)/i;

const isMachine = (address: string) => MACHINE_LOCAL_PART.test(address.slice(0, address.lastIndexOf('@')));

/**
 * Wer bekommt auf diese Nachricht eine Abwesenheitsnotiz? null = niemand.
 * ownAddresses: Adressen des Postfachs, kleingeschrieben.
 */
export function autoReplyTarget(parsed: ParsedMessage, ownAddresses: Set<string>, from: Date): AddressDTO | null {
  const { headers, hops, spam, auth } = analyzeHeaders(parsed.headers, parsed);
  const header = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value.trim().toLowerCase();

  // Eingang laut eigenem Server – das Date-Feld bestimmt der Absender
  const received = new Date([...hops].reverse().find((h) => h.date)?.date ?? parsed.date);
  // Header haben nur Sekundengenauigkeit
  if (received.getTime() < Math.floor(from.getTime() / 1000) * 1000) return null;

  // Automatisch erzeugte Mails, Verteiler und Unzustellbarkeitsmeldungen
  if (!(header('auto-submitted') ?? 'no').startsWith('no')) return null;
  if ((header('x-auto-response-suppress') ?? 'none') !== 'none') return null;
  if (/^(bulk|list|junk)\b/.test(header('precedence') ?? '')) return null;
  if (headers.some((h) => /^list-(id|unsubscribe|post)$/i.test(h.name))) return null;
  if (header('return-path') === '<>') return null;

  if (spam.flagged || (spam.score !== null && spam.threshold !== null && spam.score >= spam.threshold)) return null;
  // gefälschter Absender: die Antwort träfe einen Unbeteiligten
  if (auth.dmarc.result === 'fail') return null;

  // nur, wer direkt an dieses Postfach geschrieben hat
  if (![...parsed.to, ...parsed.cc].some((a) => ownAddresses.has(a.address.toLowerCase()))) return null;

  const sender = parsed.from[0];
  const target = parsed.replyTo[0] ?? sender;
  for (const a of [sender, target]) {
    if (!a?.address.includes('@') || isMachine(a.address) || ownAddresses.has(a.address.toLowerCase())) return null;
  }
  return target;
}

/* ----------------------------------- Dienst ----------------------------------- */

interface ScanState {
  /** fertig bearbeitete Nachrichten (beantwortet oder ausgeschlossen) */
  checked: Set<string>;
  failed: Map<string, { count: number; retryAt: number }>;
  inboxId?: string;
  /** letzter Durchlauf kam bis zum Ende – dann genügt es, bis zur ersten bekannten Seite zu lesen */
  complete: boolean;
}

/**
 * Abwesenheitsassistent: beantwortet eingehende Mails, auch wenn niemand angemeldet ist.
 * Ereignisse der Watcher stoßen nur einen Abgleich des Posteingangs an. So werden auch Mails
 * gefunden, die während eines Neustarts oder Verbindungsabbruchs eingegangen sind.
 */
export class AutoReplyService {
  /** Wartezeiten in ms (in Tests verkürzt) */
  timing = { debounce: 3_000, scanRetry: 5 * 60_000, messageRetry: [60_000, 15 * 60_000] };

  private active = new Map<string, AccountRecord>();
  private states = new Map<string, ScanState>();
  private scheduled = new Map<string, { timer: NodeJS.Timeout; at: number }>();
  private running = new Map<string, Promise<void>>();
  private queue: Promise<void> = Promise.resolve();
  private interval: NodeJS.Timeout | null = null;
  private lastRescan = Date.now();
  private stopped = false;

  constructor(
    private db: Db,
    private accounts: AccountService,
    private users: UserService,
    private manager: MailManager,
    private log: FastifyBaseLogger,
    /** aktiv/inaktiv gewechselt: Clients informieren */
    private changed: (accountId: string) => Promise<void>,
  ) {}

  /* ------------------------------ Einstellungen ------------------------------ */

  async get(userId: string, accountId: string): Promise<AutoReplyDTO> {
    await this.accounts.getRecord(userId, accountId, 'owner');
    const row = await this.db.autoReply.findUnique({ where: { accountId }, include: { _count: { select: { log: true } } } });
    return {
      enabled: row?.enabled ?? false,
      startsAt: row?.startsAt?.toISOString() ?? null,
      endsAt: row?.endsAt?.toISOString() ?? null,
      subject: row?.subject ?? '',
      html: row?.html ?? '',
      active: !!row && isAutoReplyActive(row),
      repliedCount: row?._count.log ?? 0,
    };
  }

  async save(userId: string, accountId: string, input: z.output<typeof autoReplyInputSchema>): Promise<AutoReplyDTO> {
    await this.accounts.getRecord(userId, accountId, 'owner');
    const now = new Date();
    const data = {
      enabled: input.enabled,
      startsAt: input.startsAt ? new Date(input.startsAt) : null,
      endsAt: input.endsAt ? new Date(input.endsAt) : null,
      subject: input.subject,
      html: input.html,
    };
    await this.db.$transaction(async (tx) => {
      const before = await tx.autoReply.findUnique({ where: { accountId } });
      // Neue Abwesenheit: ältere Mails bleiben unbeantwortet, jeder Absender bekommt wieder eine Antwort.
      // Eine bereits abgelaufene zu verlängern zählt ebenfalls als neue.
      const isNew =
        data.enabled &&
        (!before?.enabled ||
          before.startsAt?.getTime() !== data.startsAt?.getTime() ||
          (!!before.endsAt && before.endsAt <= now));
      await tx.autoReply.upsert({
        where: { accountId },
        create: { accountId, ...data, activatedAt: now },
        update: { ...data, ...(isNew ? { activatedAt: now } : {}) },
      });
      if (isNew) {
        await tx.autoReplyLog.deleteMany({ where: { accountId } });
        this.states.delete(accountId);
      }
    });
    await this.refresh();
    return this.get(userId, accountId);
  }

  /* --------------------------------- Ablauf --------------------------------- */

  async start() {
    this.interval = setInterval(() => {
      void this.refresh();
      // Absicherung gegen unbemerkt tote Verbindungen. Nicht bei ActiveSync: der Abgleich nähme
      // dem Ping-Watcher die neuen Mails weg, und deren Push-Benachrichtigung bliebe aus.
      if (Date.now() - this.lastRescan < RESCAN_MS) return;
      this.lastRescan = Date.now();
      for (const a of this.active.values()) if (a.protocol !== 'eas') this.schedule(a.id, this.timing.debounce);
    }, 60_000);
    this.interval.unref();
    await this.refresh();
  }

  async stop() {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    for (const s of this.scheduled.values()) clearTimeout(s.timer);
    this.scheduled.clear();
    await this.queue;
    await Promise.all(this.running.values());
  }

  /** Aktive Abwesenheiten neu ermitteln (Einstellung geändert, Beginn/Ende erreicht, Postfach gelöscht) */
  refresh(): Promise<void> {
    this.queue = this.queue.then(() => this.refreshNow()).catch((err) => this.log.warn({ err }, 'Abwesenheitsassistent: Abgleich fehlgeschlagen'));
    return this.queue;
  }

  private async refreshNow() {
    if (this.stopped) return;
    const rows = (await this.db.autoReply.findMany({ where: { enabled: true } })).filter((r) => isAutoReplyActive(r));
    const before = this.active;
    this.active = new Map((await this.accounts.records(rows.map((r) => r.accountId))).map((a) => [a.id, a]));
    for (const id of before.keys()) if (!this.active.has(id)) this.states.delete(id);
    await this.manager.setPinned(this.active.keys());
    for (const id of new Set([...before.keys(), ...this.active.keys()])) {
      if (before.has(id) === this.active.has(id)) continue;
      if (this.active.has(id)) this.schedule(id, this.timing.debounce);
      await this.changed(id);
    }
  }

  onEvent(account: AccountRecord, ev: ProviderEvent) {
    if (!this.active.has(account.id)) return;
    if (ev.type === 'status' && ev.status !== 'ok') return;
    const inboxId = this.states.get(account.id)?.inboxId;
    if (ev.type === 'changed' && ev.mailboxId && inboxId && ev.mailboxId !== inboxId) return;
    this.schedule(account.id, this.timing.debounce);
  }

  /** Abgleich einplanen; ein früher geplanter bleibt bestehen */
  private schedule(accountId: string, delay: number) {
    if (this.stopped) return;
    const at = Date.now() + delay;
    const cur = this.scheduled.get(accountId);
    if (cur) {
      if (cur.at <= at) return;
      clearTimeout(cur.timer);
    }
    const timer = setTimeout(() => {
      this.scheduled.delete(accountId);
      // pro Postfach immer nur ein Abgleich, sonst gingen Antworten doppelt raus
      if (this.running.has(accountId)) return this.schedule(accountId, this.timing.debounce);
      const run = this.scan(accountId)
        .catch((err) => {
          this.log.warn({ err, account: accountId }, 'Abwesenheitsassistent: Posteingang nicht lesbar');
          this.schedule(accountId, this.timing.scanRetry);
        })
        .finally(() => this.running.delete(accountId));
      this.running.set(accountId, run);
    }, delay);
    timer.unref();
    this.scheduled.set(accountId, { timer, at });
  }

  private async scan(accountId: string) {
    const account = this.active.get(accountId);
    const row = await this.db.autoReply.findUnique({ where: { accountId }, include: { log: { select: { address: true } } } });
    if (!account || !row || !isAutoReplyActive(row)) return;

    let state = this.states.get(accountId);
    if (!state) this.states.set(accountId, (state = { checked: new Set(), failed: new Map(), complete: false }));
    const wasComplete = state.complete;
    state.complete = false;

    const provider = await this.manager.get(account.userId, accountId, 'full');
    state.inboxId ??= (await provider.listMailboxes()).find((m) => m.role === 'inbox')?.id;
    if (!state.inboxId) throw new Error('Kein Posteingang gefunden');

    const oldest = activeFrom(row).getTime() - DATE_TOLERANCE_MS;
    const replied = new Set(row.log.map((l) => l.address));
    for (let page = 0; page < MAX_PAGES; page++) {
      const { items, hasMore } = await provider.listMessages(state.inboxId, { offset: page * PAGE, limit: PAGE });
      const recent = items.filter((m) => Date.parse(m.date) >= oldest);
      const open = recent.filter((m) => !state.checked.has(m.id));
      for (const m of open) {
        // abgelaufen, ausgeschaltet oder neu begonnen, während der Abgleich lief
        if (this.stopped || !isAutoReplyActive(row) || this.states.get(accountId) !== state || !this.active.has(accountId)) return;
        const failed = state.failed.get(m.id);
        const wait = (failed?.retryAt ?? 0) - Date.now();
        if (wait > 0) {
          this.schedule(accountId, wait);
          continue;
        }
        try {
          if (!m.from.some((a) => replied.has(a.address.toLowerCase()))) await this.answer(provider, account, row, m, replied);
          state.checked.add(m.id);
          state.failed.delete(m.id);
        } catch (err) {
          const count = (failed?.count ?? 0) + 1;
          const delay = this.timing.messageRetry[count - 1];
          this.log.warn({ err, account: accountId, attempt: count, final: delay === undefined }, 'Abwesenheitsnotiz konnte nicht gesendet werden');
          if (delay === undefined) {
            state.checked.add(m.id);
            state.failed.delete(m.id);
          } else {
            state.failed.set(m.id, { count, retryAt: Date.now() + delay });
            this.schedule(accountId, delay);
          }
        }
      }
      if (!hasMore || !recent.length || (wasComplete && !open.length)) break;
    }
    state.complete = true;
  }

  private async answer(provider: MailProvider, account: AccountRecord, row: AutoReply, m: MessageSummaryDTO, replied: Set<string>) {
    const { parsed } = await provider.getMessage(m.id);
    const identities = await this.accounts.identities(account.id);
    const own = new Set([account.email, ...identities.map((i) => i.email)].map((a) => a.toLowerCase()));
    const to = autoReplyTarget(parsed, own, activeFrom(row));
    if (!to) return;
    const address = to.address.toLowerCase();
    if (replied.has(address)) return;

    const identity = addressedIdentity(identities, parsed);
    const from = identity ? { name: identity.name || undefined, address: identity.email } : { address: account.email };
    const { language } = await this.users.getPrefs(account.userId);
    const { html, attachments } = inlineDataImages(row.html);
    const raw = await buildRaw(
      {
        from,
        to: [to],
        cc: [],
        bcc: [],
        replyTo: identity?.replyTo ?? [],
        subject: row.subject || `${language === 'en' ? 'Automatic reply' : 'Automatische Antwort'}: ${parsed.subject}`,
        html: wrapHtml(html),
        inReplyTo: parsed.messageId,
        references: [...parsed.references, ...(parsed.messageId ? [parsed.messageId] : [])],
        attachments,
        autoReply: true,
      },
      { messageId: newMessageId(from.address) },
    );

    // Vor dem Senden vermerken: lieber nach einem Absturz keine Antwort als zwei
    const key = { accountId: account.id, address };
    await this.db.autoReplyLog.create({ data: key });
    replied.add(address);
    try {
      await provider.sendRaw(raw, from.address, to.address);
    } catch (err) {
      replied.delete(address);
      await this.db.autoReplyLog.deleteMany({ where: key });
      throw err;
    }
  }
}
