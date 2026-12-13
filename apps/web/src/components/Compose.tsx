import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useEditor, EditorContent, type Editor } from '@tiptap/react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Cloud,
  CloudDownload,
  File as FileIcon,
  MailCheck,
  Maximize2,
  Minimize2,
  Paperclip,
  Save,
  Settings,
  Signature,
  SlidersHorizontal,
  Send,
  TextQuote,
  Trash2,
  X,
} from 'lucide-react';
import {
  applyPolicy,
  parseAddressList,
  previewCloudLinks,
  type AccountDTO,
  type AddressDTO,
  type AttachmentDTO,
  type CloudShareSettings,
  type DraftInput,
  type IdentityDTO,
  type MessageDTO,
  type NextcloudFileDTO,
  type SignatureDTO,
  type SnippetDTO,
  type UploadDTO,
} from '@postwerk/shared';
import { api, uploadFile, type ApiError } from '../api/client';
import { accountUrl, invalidateMessages, keys, useAccounts, useMe, useNextcloud, useSnippets, useSnippetUsed } from '../api/hooks';
import { choiceDialog, confirmDialog, toast, useUi, type ComposeState } from '../store/ui';
import { escapeHtml, formatFullDate, formatSize, isValidEmail } from '../lib/format';
import { RecipientInput, rememberRecipients } from './RecipientInput';
import { Spinner, useMenu, type MenuEntry } from './primitives';
import { ShareOptionsFields } from './NextcloudSettings';
import {
  baseExtensions,
  CLOUD_SYNC_META,
  EditorToolbar,
  readAsDataUrl,
  signatureToHtml,
  syncCloudLinks,
  ToolbarBtn,
} from './RichEditor';
import { NextcloudFilePicker } from './NextcloudFilePicker';

/** So viele häufig benutzte Textbausteine stehen oben im Menü */
const SNIPPETS_FREQUENT = 5;

/** Teilt die (nach Name sortierten) Textbausteine in die häufig benutzten und den Rest */
function rankSnippets(list: SnippetDTO[]): { frequent: SnippetDTO[]; rest: SnippetDTO[] } {
  const frequent = list
    .filter((s) => s.useCount > 0)
    .sort((a, b) => b.useCount - a.useCount || (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''))
    .slice(0, SNIPPETS_FREQUENT);
  return { frequent, rest: list.filter((s) => !frequent.includes(s)) };
}

interface PendingUpload {
  key: string;
  name: string;
  size: number;
  progress: number;
  upload?: UploadDTO;
  error?: string;
  /** wird beim Senden in die Nextcloud geladen und als Link eingefügt */
  cloud: boolean;
  /** Datei liegt bereits in der Nextcloud (Pfad) – als Link wird das Original freigegeben */
  ncPath?: string;
  /** Nextcloud-Datei wird gerade als Anhang geholt */
  importing?: boolean;
}

/** Anhang ist versandbereit (hochgeladen bzw. Nextcloud-Datei als Link) */
interface SaveState {
  status: 'idle' | 'saving' | 'saved' | 'warning' | 'error';
  at?: Date;
  /** automatisch gespeichert */
  auto?: boolean;
  message?: string;
}

const isReady = (u: PendingUpload) => !u.importing && (!!u.upload || (!!u.ncPath && u.cloud));

const MB = 1024 * 1024;

function addrLine(list: AddressDTO[]) {
  return escapeHtml(list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', '));
}

/** Entfernt Bilder, die nur über diese Postwerk-Instanz erreichbar wären */
function cleanQuotedHtml(html: string): string {
  return (
    html
      .replace(/<img[^>]+(src="\/api\/[^"]*"|data-blocked-src="[^"]*")[^>]*>/gi, '')
      // Signatur im Zitat nicht mit der eigenen verwechseln
      .replace(/(<div\b[^>]*?)\sdata-signature(?:="[^"]*")?/gi, '$1')
  );
}

/** Beim Verfassen vorausgewählte Signatur: die der Identität, sonst der Standard des Postfachs */
function defaultSignature(account?: AccountDTO, identity?: IdentityDTO): SignatureDTO | undefined {
  return (
    account?.signatures.find((s) => s.id === identity?.signatureId) ?? account?.signatures.find((s) => s.isDefault)
  );
}

const sigBlock = (sig: SignatureDTO) => `<div data-signature="">${signatureToHtml(sig.html)}</div>`;

/** Signatur-Block; der Trenner "-- " steht außerhalb (siehe insertBeforeSignature im Server) */
function sigHtml(sig?: SignatureDTO) {
  return sig ? `<p></p><p>-- </p>${sigBlock(sig)}` : '';
}

/** Signatur-Block im Editor suchen */
function findSignature(editor: Editor) {
  let found: { pos: number; size: number; text: string } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (!found && node.type.name === 'signature') found = { pos, size: node.nodeSize, text: node.textContent.trim() };
    return !found;
  });
  return found as { pos: number; size: number; text: string } | null;
}

/**
 * Position für eine neue Signatur: vor dem Zitat einer Antwort („… schrieb X:“ + Zitatblock)
 * bzw. vor dem Kopf einer Weiterleitung („-------- …“), sonst am Ende.
 */
function signatureInsertPos(doc: Editor['state']['doc'], quoted: boolean): number {
  if (!quoted) return doc.content.size;
  let offset = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const node = doc.child(i);
    const text = node.type.name === 'paragraph' ? node.textContent.trim() : '';
    const replyHead = text.endsWith(':') && doc.maybeChild(i + 1)?.type.name === 'blockquote';
    if (replyHead || text.startsWith('-------- ')) {
      // Leerzeile über dem Zitat stehen lassen
      const before = i > 1 ? doc.child(i - 1) : null;
      return before?.type.name === 'paragraph' && !before.content.size ? offset - before.nodeSize : offset;
    }
    offset += node.nodeSize;
  }
  return doc.content.size;
}

/**
 * Setzt die Signatur im Editor: ersetzt den vorhandenen Block, fügt ihn ein oder entfernt ihn
 * (`sig` fehlt). `quoted`: Der Text kann eine zitierte Nachricht enthalten.
 */
function applySignature(editor: Editor, sig: SignatureDTO | undefined, quoted: boolean) {
  const { doc } = editor.state;
  const block = findSignature(editor);
  // Der Cursor bleibt, wo er ist, statt in die Signatur zu springen
  const options = { updateSelection: false, parseOptions: { preserveWhitespace: false as const } };
  if (!block) {
    if (!sig) return;
    const pos = signatureInsertPos(doc, quoted);
    const before = doc.resolve(pos).nodeBefore;
    const hasGap = before?.type.name === 'paragraph' && !before.content.size && before !== doc.firstChild;
    editor.commands.insertContentAt(pos, `${hasGap ? '' : '<p></p>'}<p>-- </p>${sigBlock(sig)}`, options);
    return;
  }
  const { pos, size } = block;
  if (sig) {
    editor.commands.insertContentAt({ from: pos, to: pos + size }, sigBlock(sig), options);
    return;
  }
  // Keine Signatur: Block samt Trenner "-- " entfernen
  const before = doc.resolve(pos).nodeBefore;
  const from =
    before?.type.name === 'paragraph' && before.textContent.trim() === '--' ? pos - before.nodeSize : pos;
  // Die vom Editor angehängte Leerzeile am Textende mitnehmen, sonst sammeln sie sich beim Umschalten an
  const end = pos + size;
  const after = doc.resolve(end).nodeAfter;
  const trailing = from > 0 && after && after === doc.lastChild && after.type.name === 'paragraph' && !after.content.size;
  editor.commands.deleteRange({ from, to: trailing ? end + after.nodeSize : end });
}

/** Sichtbarer Text einer Signatur, vergleichbar mit dem Block im Editor */
function signatureText(sig: SignatureDTO): string {
  const body = new DOMParser().parseFromString(signatureToHtml(sig.html), 'text/html').body;
  return (body.textContent ?? '').replace(/\s+/g, '');
}

function sameAddresses(a: AddressDTO[], b: AddressDTO[]) {
  const norm = (l: AddressDTO[]) => l.map((x) => x.address.toLowerCase()).sort().join(',');
  return norm(a) === norm(b);
}

function prefixed(subject: string, prefix: string) {
  const re = /^(re|aw|fwd?|wg|antw)\s*:\s*/i;
  const base = subject.trim();
  if (prefix.toLowerCase().startsWith('re') || prefix.toLowerCase().startsWith('aw')) {
    return /^(re|aw|antw)\s*:/i.test(base) ? base : prefix + base;
  }
  return re.test(base) && /^(fwd?|wg)\s*:/i.test(base) ? base : prefix + base;
}

export function Compose({ state }: { state: ComposeState }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { data: accounts } = useAccounts();
  const closeCompose = useUi((s) => s.closeCompose);
  const setMax = useUi((s) => s.setComposeMaximized);
  const src = state.source;

  // Identitäten aller Postfächer, aus denen gesendet werden darf
  // (Team-Postfächer mit reinem Lesezugriff ausgenommen)
  const sendable = useMemo(() => (accounts ?? []).filter((a) => a.access !== 'read'), [accounts]);
  const identities = useMemo(
    () => sendable.flatMap((a) => a.identities.map((i) => ({ ...i, accountName: a.name }))),
    [sendable],
  );
  const ownAddresses = useMemo(
    () =>
      new Set(
        (accounts ?? [])
          .flatMap((a) => [a.email, ...a.identities.map((i) => i.email)])
          .map((x) => x.toLowerCase()),
      ),
    [accounts],
  );

  const initialIdentity = useMemo(() => {
    const accId = sendable.some((a) => a.id === state.accountId) ? state.accountId : sendable[0]?.id;
    const list = identities.filter((i) => i.accountId === accId);
    // Beim Antworten die Identität wählen, an die die Mail ging
    if (src) {
      const rcpts = [...src.to, ...src.cc].map((a) => a.address.toLowerCase());
      const match = list.find((i) => rcpts.includes(i.email.toLowerCase()));
      if (match) return match;
      if (state.mode === 'draft') {
        const f = list.find((i) => i.email.toLowerCase() === src.from[0]?.address.toLowerCase());
        if (f) return f;
      }
    }
    return list.find((i) => i.isDefault) ?? list[0];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identities.length]);

  const [identityId, setIdentityId] = useState<string | undefined>(initialIdentity?.id);
  useEffect(() => {
    if (!identityId && initialIdentity) setIdentityId(initialIdentity.id);
  }, [initialIdentity, identityId]);
  const identity = identities.find((i) => i.id === identityId);
  const accountOf = (i?: IdentityDTO) => sendable.find((a) => a.id === i?.accountId);
  const initialSignature = defaultSignature(accountOf(initialIdentity), initialIdentity);
  const accountId =
    identity?.accountId ??
    (sendable.some((a) => a.id === state.accountId) ? state.accountId : sendable[0]?.id);
  // ActiveSync < 16 kann keine Entwürfe auf dem Server speichern
  const canDraft = (accounts ?? []).find((a) => a.id === accountId)?.capabilities.drafts !== false;
  // ActiveSync kennt keine Empfangsbestätigung (SMTP-DSN)
  const canDsn = (accounts ?? []).find((a) => a.id === accountId)?.capabilities.dsn !== false;

  /* ------------------------- Initiale Felder ------------------------- */
  const init = useMemo(() => {
    const notMe = (a: AddressDTO) => !ownAddresses.has(a.address.toLowerCase());
    const sig = sigHtml(initialSignature);
    if (!src) {
      return {
        to: state.to ? parseAddressList(state.to) : [],
        cc: state.cc ? parseAddressList(state.cc) : [],
        bcc: state.bcc ? parseAddressList(state.bcc) : [],
        subject: state.subject ?? '',
        // Text aus einem mailto:-Link ist fremd und darf kein HTML einschleusen
        html: `<p>${escapeHtml(state.body ?? '').replace(/\r\n|\r|\n/g, '<br>')}</p>${sig}`,
        forward: [] as AttachmentDTO[],
      };
    }
    const quoteHeader = (date: string) =>
      escapeHtml(
        t('compose.wrote', {
          date: formatFullDate(date),
          name: src.from[0]?.name || src.from[0]?.address || '',
        }),
      );
    const original = cleanQuotedHtml(src.html ?? '');
    switch (state.mode) {
      case 'reply':
      case 'replyAll': {
        const primary = src.replyTo.length ? src.replyTo : src.from;
        let to = primary;
        let cc: AddressDTO[] = [];
        if (state.mode === 'replyAll') {
          to = [...primary, ...src.to.filter(notMe)];
          cc = src.cc.filter(notMe);
        }
        // Duplikate entfernen
        const seen = new Set<string>();
        const uniq = (l: AddressDTO[]) =>
          l.filter((a) =>
            seen.has(a.address.toLowerCase()) ? false : (seen.add(a.address.toLowerCase()), true),
          );
        return {
          to: uniq(to.length ? to : primary),
          cc: uniq(cc),
          bcc: [],
          subject: prefixed(src.subject, t('compose.replyPrefix')),
          html: `<p></p>${sig}<p></p><p>${quoteHeader(src.date)}</p><blockquote>${original}</blockquote>`,
          forward: [],
        };
      }
      case 'forward':
        return {
          to: [],
          cc: [],
          bcc: [],
          subject: prefixed(src.subject, t('compose.forwardPrefix')),
          html: `<p></p>${sig}<p></p><p>-------- ${escapeHtml(t('compose.originalMessage'))} --------<br>${escapeHtml(t('compose.from'))}: ${addrLine(src.from)}<br>Datum: ${escapeHtml(formatFullDate(src.date))}<br>${escapeHtml(t('compose.to'))}: ${addrLine(src.to)}${src.cc.length ? `<br>Cc: ${addrLine(src.cc)}` : ''}<br>${escapeHtml(t('compose.subject'))}: ${escapeHtml(src.subject)}</p>${original}`,
          forward: src.attachments,
        };
      case 'draft':
        return {
          to: src.to,
          cc: src.cc,
          bcc: src.bcc,
          subject: src.subject,
          html: src.html ?? '',
          forward: src.attachments,
        };
      default:
        return { to: [], cc: [], bcc: [], subject: '', html: `<p></p>${sig}`, forward: [] };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [to, setTo] = useState<AddressDTO[]>(init.to);
  const [cc, setCc] = useState<AddressDTO[]>(init.cc);
  const [bcc, setBcc] = useState<AddressDTO[]>(init.bcc);
  const [showCc, setShowCc] = useState(init.cc.length > 0 || init.bcc.length > 0);
  // Antworten an: aus dem Entwurf oder als Vorgabe der Identität
  const [replyTo, setReplyTo] = useState<AddressDTO[]>(
    state.mode === 'draft' && src ? src.replyTo : (initialIdentity?.replyTo ?? []),
  );
  const [showReplyTo, setShowReplyTo] = useState(replyTo.length > 0);
  const [subject, setSubject] = useState(init.subject);
  // Bestätigungen: Vorgabe aus den Einstellungen, im Entwurf steckt die Lesebestätigung im Header
  const { data: me } = useMe();
  const [readReceipt, setReadReceipt] = useState(
    state.mode === 'draft' && src ? !!src.mdnRequestedBy : !!me?.prefs.requestReadReceipt,
  );
  const [deliveryReceipt, setDeliveryReceipt] = useState(!!me?.prefs.requestDeliveryReceipt);
  const optionsMenu = useMenu();
  const [forward, setForward] = useState<AttachmentDTO[]>(init.forward);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const { data: nc } = useNextcloud();
  /** Abweichende Freigabe-Optionen nur für diese Nachricht (null = Voreinstellungen) */
  const [shareOverride, setShareOverride] = useState<CloudShareSettings | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  /**
   * Geöffneter Entwurf bleibt erhalten, bis das Fenster geschlossen wird: Anhänge und eingebettete
   * Bilder werden beim Speichern/Senden aus ihm übernommen. draftId = in dieser Sitzung gespeicherte Kopie.
   */
  const originalDraft = useRef<{ accountId: string; id: string } | null>(
    state.mode === 'draft' && src ? { accountId: state.accountId, id: src.id } : null,
  );
  const [draft, setDraft] = useState<{ accountId: string; id: string } | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [saveState, setSaveState] = useState<SaveState>({ status: 'idle' });
  const dirty = useRef(false);
  /** zählt jede Änderung – Änderungen während eines laufenden Speicherns bleiben „ungespeichert“ */
  const version = useRef(0);
  const markDirty = () => {
    dirty.current = true;
    version.current++;
  };
  const saving = useRef<Promise<boolean> | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);

  const editor = useEditor({
    extensions: baseExtensions(t('compose.bodyPlaceholder'), { cloudLinks: true }),
    content: init.html,
    autofocus: state.mode === 'new' && !state.to ? false : 'start',
    onUpdate: ({ transaction }) => {
      if (!transaction.getMeta(CLOUD_SYNC_META)) markDirty();
    },
    editorProps: {
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
        if (!files.length) return false;
        event.preventDefault();
        files.forEach((f) => void insertImage(f));
        return true;
      },
    },
  });

  /** Text kann eine zitierte Nachricht enthalten (auch ein Entwurf kann eine Antwort sein) */
  const quoted = state.mode !== 'new';
  /** zuletzt eingefügte Signatur; in geöffneten Entwürfen zunächst unbekannt */
  const signatureId = useRef(state.mode === 'draft' ? undefined : initialSignature?.id);
  const signatures = accountOf(identity)?.signatures ?? [];

  /** Signatur im Text: ID, null = keine, undefined = nicht zuzuordnen (z. B. bearbeiteter Entwurf) */
  const currentSignature = (): string | null | undefined => {
    const block = editor && findSignature(editor);
    if (!block) return null;
    if (signatureId.current) return signatureId.current;
    const text = block.text.replace(/\s+/g, '');
    const matches = signatures.filter((s) => signatureText(s) === text);
    return matches.length === 1 ? matches[0].id : undefined;
  };

  const chooseSignature = (sig: SignatureDTO | undefined) => {
    if (!editor) return;
    applySignature(editor, sig, quoted);
    signatureId.current = sig?.id;
  };
  /** Auswahl im Menü: danach direkt weiterschreiben können */
  const pickSignature = (sig?: SignatureDTO) => {
    chooseSignature(sig);
    editor?.commands.focus();
  };

  // Waren die Konten beim Öffnen noch nicht geladen, fehlt die Signatur → nachreichen
  const sigApplied = useRef(!!initialIdentity);
  useEffect(() => {
    if (sigApplied.current || !editor || !initialIdentity) return;
    sigApplied.current = true;
    if (state.mode === 'draft' || dirty.current) return;
    applySignature(editor, initialSignature, quoted);
    signatureId.current = initialSignature?.id;
    dirty.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, initialIdentity, state.mode]);

  // Dasselbe für die Antwortadresse der Identität
  const replyToApplied = useRef(!!initialIdentity);
  useEffect(() => {
    if (replyToApplied.current || !initialIdentity) return;
    replyToApplied.current = true;
    if (state.mode === 'draft' || dirty.current || !initialIdentity.replyTo.length) return;
    setReplyTo(initialIdentity.replyTo);
    setShowReplyTo(true);
  }, [initialIdentity, state.mode]);

  const insertImage = async (file: File) => {
    if (file.size > 5 * 1024 * 1024) {
      addFiles([file]);
      return;
    }
    const src = await readAsDataUrl(file);
    editor?.chain().focus().setImage({ src, alt: file.name }).run();
  };

  /* ----------------------------- Anhänge ----------------------------- */
  /** Größer als ein normaler Anhang sein darf → nur als Nextcloud-Link möglich */
  const forcedCloud = (size: number) => !!nc && size > nc.maxUploadMb * MB;

  const addFiles = useCallback(
    (files: File[]) => {
      markDirty();
      for (const file of files) {
        let cloud = false;
        if (nc) {
          if (!nc.connected && file.size > nc.maxUploadMb * MB) {
            toast(t('compose.tooLargeConnect', { name: file.name, max: nc.maxUploadMb }), { kind: 'error' });
            continue;
          }
          const max = Math.max(nc.maxUploadMb, nc.maxCloudUploadMb);
          if (nc.connected && file.size > max * MB) {
            toast(t('compose.tooLarge', { name: file.name, max }), { kind: 'error' });
            continue;
          }
          cloud =
            nc.connected && (file.size > nc.settings.thresholdMb * MB || file.size > nc.maxUploadMb * MB);
        }
        const key = `${file.name}-${file.size}-${Math.random()}`;
        setUploads((u) => [...u, { key, name: file.name, size: file.size, progress: 0, cloud }]);
        uploadFile<UploadDTO>('/api/uploads', file, (p) =>
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: p } : x))),
        )
          .then((upload) =>
            setUploads((u) => u.map((x) => (x.key === key ? { ...x, upload, progress: 1 } : x))),
          )
          .catch((e: Error) =>
            setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: e.message } : x))),
          );
      }
    },
    [nc, t],
  );

  /* ------------------------ Dateien aus der Nextcloud ------------------------ */
  const [pickerOpen, setPickerOpen] = useState(false);
  const attachMenu = useMenu();
  const snippetMenu = useMenu();
  const signatureMenu = useMenu();
  const snippets = useSnippets();
  const snippetUsed = useSnippetUsed();

  const patchUpload = (key: string, patch: Partial<PendingUpload>) =>
    setUploads((list) => list.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  /** Nextcloud-Datei serverseitig in den Upload-Speicher holen (für einen normalen Anhang) */
  const importFromCloud = (key: string, path: string) => {
    patchUpload(key, { importing: true, error: undefined });
    api
      .post<UploadDTO>('/api/nextcloud/files/import', { path })
      .then((upload) => patchUpload(key, { upload, importing: false, progress: 1 }))
      .catch((e: Error) => patchUpload(key, { importing: false, error: e.message }));
  };

  const addCloudFiles = (files: NextcloudFileDTO[]) => {
    setPickerOpen(false);
    if (!nc?.connected) return;
    markDirty();
    for (const f of files) {
      const cloud = f.size > nc.settings.thresholdMb * MB || f.size > nc.maxUploadMb * MB;
      const key = `nc-${f.path}-${Math.random()}`;
      setUploads((u) => [...u, { key, name: f.name, size: f.size, progress: 0, cloud, ncPath: f.path }]);
      if (!cloud) importFromCloud(key, f.path);
    }
  };

  const toggleCloud = (key: string) => {
    const x = uploads.find((u) => u.key === key);
    if (!x || forcedCloud(x.size)) return;
    markDirty();
    const cloud = !x.cloud;
    if (!x.ncPath) return patchUpload(key, { cloud });
    // Nextcloud-Datei: als Link braucht es keine Kopie, als Anhang wird sie geholt
    if (cloud && x.upload) void api.del(`/api/uploads/${x.upload.id}`).catch(() => undefined);
    patchUpload(key, { cloud, error: undefined, upload: cloud ? undefined : x.upload });
    if (!cloud && !x.upload && !x.importing) importFromCloud(key, x.ncPath);
  };

  const removeUpload = (key: string) => {
    const u = uploads.find((x) => x.key === key);
    if (u?.upload) void api.del(`/api/uploads/${u.upload.id}`).catch(() => undefined);
    setUploads((list) => list.filter((x) => x.key !== key));
  };

  /* ------------------------------ Payload ------------------------------ */
  const payload = (): DraftInput => {
    const html = editor?.getHTML() ?? '';
    return {
      identityId,
      to,
      cc,
      bcc,
      replyTo,
      subject,
      html,
      uploads: uploads.filter((u) => u.upload && !u.cloud).map((u) => u.upload!.id),
      cloudUploads: uploads.filter((u) => u.upload && u.cloud && !u.ncPath).map((u) => u.upload!.id),
      cloudFiles: uploads.filter((u) => u.ncPath && u.cloud && !u.error).map((u) => u.ncPath!),
      cloudShare: shareOverride ?? undefined,
      forwardAttachments:
        src && forward.length ? { messageId: src.id, attachmentIds: forward.map((a) => a.id) } : null,
      inReplyTo:
        state.mode === 'reply' || state.mode === 'replyAll'
          ? (src?.messageIdHeader ?? null)
          : state.mode === 'draft'
            ? (src?.inReplyTo ?? null)
            : null,
      references:
        (state.mode === 'reply' || state.mode === 'replyAll') && src
          ? [...src.references, ...(src.messageIdHeader ? [src.messageIdHeader] : [])].slice(-20)
          : state.mode === 'draft'
            ? src?.references
            : undefined,
      replyToMessageId: state.mode === 'reply' || state.mode === 'replyAll' ? (src?.id ?? null) : null,
      draftId: draftRef.current && draftRef.current.accountId === accountId ? draftRef.current.id : null,
      requestReadReceipt: readReceipt,
      requestDeliveryReceipt: canDsn && deliveryReceipt,
    };
  };

  /* ------------------- Vorschau der Nextcloud-Links ------------------- */
  // Der Block steht schon beim Verfassen im Text – so, wie er beim Empfänger ankommt
  // (syncCloudLinks ändert das Dokument nur, wenn sich die Vorschau tatsächlich unterscheidet)
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const share = nc?.connected ? applyPolicy(shareOverride ?? nc.settings.share, nc.policy) : null;
    const files = uploads.filter((u) => u.cloud && !u.error).map((u) => ({ filename: u.name, size: u.size }));
    syncCloudLinks(
      editor,
      share ? previewCloudLinks(files, share) : [],
      i18n.language === 'en' ? 'en' : 'de',
      t('compose.cloudPreview'),
    );
  }, [editor, uploads, shareOverride, nc, i18n.language, t]);

  const pendingUploads = uploads.some((u) => !isReady(u) && !u.error);
  const hasCloud = uploads.some((u) => u.cloud && isReady(u));

  /** Kopie in einem anderen Postfach (Absender gewechselt) entfernen – sie würde sonst liegen bleiben */
  const dropForeignDraft = async (targetAccountId: string) => {
    const d = draftRef.current;
    if (!d || d.accountId === targetAccountId) return;
    await api
      .post(`${accountUrl(d.accountId)}/messages/delete`, { ids: [d.id], permanent: true })
      .catch((e: Error) => toast(t('compose.oldDraftNotDeleted', { reason: e.message }), { kind: 'error' }));
    setDraft(null);
    draftRef.current = null;
  };

  const doSave = async (silent: boolean): Promise<boolean> => {
    if (!accountId) return false;
    const started = version.current;
    setSaveState((s) => ({ ...s, status: 'saving', auto: silent }));
    try {
      await dropForeignDraft(accountId);
      const res = await api.post<{ id: string | null; warning?: string }>(
        `${accountUrl(accountId)}/drafts`,
        payload(),
      );
      const next = res.id ? { accountId, id: res.id } : null;
      setDraft(next);
      draftRef.current = next;
      if (version.current === started) dirty.current = false;
      setSaveState({
        status: res.warning ? 'warning' : 'saved',
        at: new Date(),
        auto: silent,
        message: res.warning,
      });
      if (!silent)
        toast(
          res.warning ? t('compose.draftSavedWarning', { reason: res.warning }) : t('compose.draftSaved'),
          res.warning ? { kind: 'error' } : undefined,
        );
      void qc.invalidateQueries({ queryKey: keys.mailboxes(accountId) });
      return true;
    } catch (e) {
      const err = e as ApiError;
      const reason = err.status === 0 ? t('compose.draftOffline') : err.message;
      setSaveState({ status: 'error', at: new Date(), auto: silent, message: reason });
      if (!silent) toast(t('compose.draftFailed', { reason }), { kind: 'error' });
      return false;
    }
  };

  /** Speichern nacheinander ausführen – nie zwei Entwürfe gleichzeitig anlegen */
  const saveDraft = async (silent = false): Promise<boolean> => {
    if (!accountId) return false;
    if (!canDraft) {
      if (!silent) toast(t('eas.noDrafts'));
      return false;
    }
    const prev = saving.current;
    const run = (async () => {
      if (prev) await prev;
      return doSave(silent);
    })();
    saving.current = run;
    setSavingDraft(true);
    try {
      return await run;
    } finally {
      if (saving.current === run) {
        saving.current = null;
        setSavingDraft(false);
      }
    }
  };

  // Auto-Speichern alle 60 s (nach einem Fehler beim nächsten Durchlauf erneut)
  useEffect(() => {
    const h = setInterval(() => {
      if (
        dirty.current &&
        !sending &&
        !saving.current &&
        canDraft &&
        (to.length || subject || (editor?.getText().trim().length ?? 0) > 20)
      ) {
        void saveDraft(true);
      }
    }, 60_000);
    return () => clearInterval(h);
  });

  /** Ursprünglich geöffneten Entwurf entfernen, sobald eine neuere Fassung existiert bzw. gesendet wurde */
  const dropOriginal = async () => {
    const o = originalDraft.current;
    if (!o) return;
    originalDraft.current = null;
    await api
      .post(`${accountUrl(o.accountId)}/messages/delete`, { ids: [o.id], permanent: true })
      .catch((e: Error) => toast(t('compose.originalNotDeleted', { reason: e.message }), { kind: 'error' }));
  };

  const send = async () => {
    if (!accountId || sending) return;
    const all = [...to, ...cc, ...bcc];
    if (!all.length) return toast(t('compose.noRecipients'), { kind: 'error' });
    const invalid = all.find((a) => !isValidEmail(a.address));
    if (invalid) return toast(t('compose.invalidRecipient', { addr: invalid.address }), { kind: 'error' });
    if (pendingUploads) return toast(t('compose.uploading'));
    if (
      !subject.trim() &&
      !(await confirmDialog({ title: t('compose.send'), message: t('compose.emptySubject') }))
    )
      return;
    setSending(true);
    try {
      // Ein laufendes Speichern abwarten, damit der Server die richtige Kopie entfernt
      if (saving.current) await saving.current;
      await dropForeignDraft(accountId);
      await api.post(`${accountUrl(accountId)}/send`, payload());
      setDraft(null);
      draftRef.current = null;
      await dropOriginal();
      rememberRecipients(all);
      toast(t('compose.sent'));
      dirty.current = false;
      closeCompose();
      invalidateMessages(qc, accountId);
      void qc.invalidateQueries({ queryKey: keys.mailboxes(accountId) });
    } catch (e) {
      toast(t('compose.sendFailed', { reason: (e as Error).message }), { kind: 'error' });
      setSending(false);
    }
  };

  const discard = async () => {
    if (
      dirty.current &&
      !(await confirmDialog({
        title: t('compose.discard'),
        message: t('compose.discardConfirm'),
        danger: true,
        confirmLabel: t('compose.discard'),
      }))
    )
      return;
    if (saving.current) await saving.current;
    const d = draftRef.current;
    if (state.mode === 'draft') {
      // Bearbeiteter Entwurf: die zuletzt gespeicherte Fassung bleibt, das Original wird durch sie ersetzt
      if (d) void dropOriginal();
    } else if (d) {
      // in dieser Sitzung gespeicherte Entwürfe wieder entfernen
      void api
        .post(`${accountUrl(d.accountId)}/messages/delete`, { ids: [d.id], permanent: true })
        .catch(() => undefined);
    }
    uploads.forEach((u) => u.upload && void api.del(`/api/uploads/${u.upload.id}`).catch(() => undefined));
    closeCompose();
  };

  /** Fenster schließen, gespeicherte Entwürfe behalten – bei ungespeicherten Änderungen nachfragen */
  const close = async () => {
    if (saving.current) await saving.current;
    if (dirty.current) {
      const uploadHint = pendingUploads ? ` ${t('compose.closeUploading')}` : '';
      if (canDraft) {
        const choice = await choiceDialog({
          title: t('compose.closeTitle'),
          message: t('compose.closeMessage') + uploadHint,
          confirmLabel: t('compose.closeSave'),
          altLabel: t('compose.closeDontSave'),
        });
        if (!choice) return;
        // Scheitert das Speichern, bleibt das Fenster offen – die Statuszeile zeigt den Grund
        if (choice === 'confirm' && !(await saveDraft())) return;
      } else if (
        !(await confirmDialog({
          title: t('compose.closeTitle'),
          message: t('compose.closeNoDrafts') + uploadHint,
          confirmLabel: t('compose.closeDontSave'),
          danger: true,
        }))
      ) {
        return;
      }
    }
    // Bearbeiteter Entwurf: Gibt es eine neuere gespeicherte Fassung, ersetzt sie das Original
    if (draftRef.current) await dropOriginal();
    uploads.forEach((u) => u.upload && void api.del(`/api/uploads/${u.upload.id}`).catch(() => undefined));
    dirty.current = false;
    closeCompose();
    if (accountId) {
      invalidateMessages(qc, accountId);
      void qc.invalidateQueries({ queryKey: keys.mailboxes(accountId) });
    }
  };

  // Strg+Enter = Senden, Esc im maximierten Modus = verkleinern
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void sendRef.current();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveDraft();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Warnung beim Schließen des Tabs
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (dirty.current) e.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  return (
    <div
      className={`compose${dragOver ? ' compose-dropzone' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragOver(false);
        addFiles([...e.dataTransfer.files]);
      }}
    >
      <div className="compose-toolbar">
        {/* Aktionen dürfen umbrechen – die Fensterknöpfe rechts bleiben immer oben rechts */}
        <div className="compose-actions">
          <button className="btn primary" onClick={() => void send()} disabled={sending}>
            {sending ? <Spinner /> : <Send size={16} />}{' '}
            {sending ? t(hasCloud ? 'compose.uploadingCloud' : 'compose.sending') : t('compose.send')}
          </button>
          <button
            className="btn ghost"
            title={t('compose.attach')}
            aria-haspopup={nc?.connected ? 'menu' : undefined}
            onClick={(e) => {
              // Mit Nextcloud: Quelle im Menü wählen, sonst direkt der Dateidialog
              if (!nc?.connected) return fileInput.current?.click();
              attachMenu.open(e.currentTarget, [
                {
                  label: t('compose.attachLocal'),
                  icon: <Paperclip size={16} />,
                  onClick: () => fileInput.current?.click(),
                },
                {
                  label: t('compose.fromNextcloud'),
                  icon: <CloudDownload size={16} />,
                  onClick: () => setPickerOpen(true),
                },
              ]);
            }}
          >
            <Paperclip size={16} /> <span className="hide-mobile">{t('compose.attach')}</span>
            {nc?.connected && <ChevronDown size={14} />}
          </button>
          <button
            className="btn ghost"
            onClick={() => void saveDraft()}
            disabled={savingDraft || !canDraft}
            title={canDraft ? t('compose.saveDraft') : t('eas.noDrafts')}
          >
            {savingDraft ? <Spinner /> : <Save size={16} />}{' '}
            <span className="hide-mobile">{t('compose.saveDraft')}</span>
          </button>
          <button
            className={`btn ghost${readReceipt || (canDsn && deliveryReceipt) ? ' active' : ''}`}
            title={t('compose.receipts')}
            aria-haspopup="menu"
            onClick={(e) =>
              optionsMenu.open(e.currentTarget, [
                {
                  label: t('compose.requestReadReceipt'),
                  checked: readReceipt,
                  onClick: () => {
                    setReadReceipt((v) => !v);
                    markDirty();
                  },
                },
                {
                  label: t('compose.requestDeliveryReceipt'),
                  checked: canDsn && deliveryReceipt,
                  disabled: !canDsn,
                  hint: canDsn ? undefined : t('compose.deliveryReceiptUnsupported'),
                  onClick: () => setDeliveryReceipt((v) => !v),
                },
              ])
            }
          >
            <MailCheck size={16} /> <span className="hide-mobile">{t('compose.receipts')}</span>
            <ChevronDown size={14} />
          </button>
          {optionsMenu.element}
        </div>
        <div className="compose-window">
          <button
            className="icon-btn"
            title={state.maximized ? t('compose.restore') : t('compose.maximize')}
            onClick={() => setMax(!state.maximized)}
          >
            {state.maximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
          <button className="icon-btn" title={t('compose.discard')} onClick={() => void discard()}>
            <Trash2 size={16} />
          </button>
          <button
            className="icon-btn"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={() => void close()}
          >
            <X size={16} />
          </button>
        </div>
        {attachMenu.element}
        {pickerOpen && <NextcloudFilePicker onPick={addCloudFiles} onClose={() => setPickerOpen(false)} />}
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ''))}
        />
        <input
          ref={imageInput}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            [...(e.target.files ?? [])].forEach((f) => void insertImage(f));
            e.target.value = '';
          }}
        />
      </div>

      <DraftStatus state={saveState} canDraft={canDraft} onRetry={() => void saveDraft()} />

      <div className="compose-fields">
        <div className="compose-row">
          <span className="lbl">{t('compose.from')}</span>
          <select
            className="plain"
            value={identityId ?? ''}
            onChange={(e) => {
              const next = identities.find((i) => i.id === e.target.value);
              setIdentityId(e.target.value);
              // Im selben Postfach bleibt eine von Hand gewählte (oder entfernte) Signatur erhalten
              const previous = defaultSignature(accountOf(identity), identity)?.id ?? null;
              if (next?.accountId !== identity?.accountId || currentSignature() === previous) {
                chooseSignature(defaultSignature(accountOf(next), next));
              }
              // Vorgabe der neuen Identität übernehmen, solange das Feld nicht von Hand geändert wurde
              if (sameAddresses(replyTo, identity?.replyTo ?? [])) {
                const r = next?.replyTo ?? [];
                setReplyTo(r);
                if (r.length) setShowReplyTo(true);
              }
              markDirty();
            }}
          >
            {identities.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name ? `${i.name} <${i.email}>` : i.email}
                {sendable.length > 1 ? ` – ${i.accountName}` : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="compose-row">
          <span className="lbl">{t('compose.to')}</span>
          <RecipientInput
            label={t('compose.to')}
            value={to}
            onChange={(v) => (markDirty(), setTo(v))}
            autoFocus={(state.mode === 'new' && !state.to) || state.mode === 'forward'}
          />
          {!showCc && (
            <button className="btn ghost small" onClick={() => setShowCc(true)}>
              Cc/Bcc
            </button>
          )}
          {!showReplyTo && (
            <button className="btn ghost small" onClick={() => setShowReplyTo(true)}>
              {t('compose.replyTo')}
            </button>
          )}
        </div>
        {showCc && (
          <>
            <div className="compose-row">
              <span className="lbl">{t('compose.cc')}</span>
              <RecipientInput label={t('compose.cc')} value={cc} onChange={(v) => (markDirty(), setCc(v))} />
            </div>
            <div className="compose-row">
              <span className="lbl">{t('compose.bcc')}</span>
              <RecipientInput
                label={t('compose.bcc')}
                value={bcc}
                onChange={(v) => (markDirty(), setBcc(v))}
              />
            </div>
          </>
        )}
        {showReplyTo && (
          <div className="compose-row">
            <span className="lbl">{t('compose.replyTo')}</span>
            <RecipientInput
              label={t('compose.replyTo')}
              value={replyTo}
              onChange={(v) => (markDirty(), setReplyTo(v))}
            />
          </div>
        )}
        <div className="compose-row">
          <input
            className="plain subject"
            placeholder={t('compose.subjectPlaceholder')}
            value={subject}
            onChange={(e) => {
              markDirty();
              setSubject(e.target.value);
            }}
            aria-label={t('compose.subject')}
          />
        </div>
      </div>

      {(uploads.length > 0 || forward.length > 0) && (
        <div className="attachments" style={{ paddingBottom: 8 }}>
          {forward.map((a) => (
            <div key={`f-${a.id}`} className="attachment">
              <FileIcon size={18} className="a-icon" />
              <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                <span className="a-name">{a.filename}</span>
                <span className="a-size">{formatSize(a.size)}</span>
              </span>
              <button
                className="icon-btn a-remove"
                onClick={() => (markDirty(), setForward((f) => f.filter((x) => x.id !== a.id)))}
                aria-label={t('common.delete')}
              >
                <X size={14} />
              </button>
            </div>
          ))}
          {uploads.map((u) => {
            const forced = forcedCloud(u.size);
            return (
              <div
                key={u.key}
                className={`attachment${u.cloud ? ' cloud' : ''}`}
                title={
                  u.error ??
                  (forced ? t('compose.tooLargeForAttachment', { max: nc?.maxUploadMb }) : undefined)
                }
              >
                {isReady(u) || u.error ? (
                  u.cloud ? (
                    <Cloud size={18} className="a-icon" />
                  ) : (
                    <FileIcon size={18} className="a-icon" />
                  )
                ) : (
                  <Spinner />
                )}
                <span className="a-body">
                  <span className="a-name" style={u.error ? { color: 'var(--danger)' } : undefined}>
                    {u.name}
                  </span>
                  <span className="a-size">
                    {u.error
                      ? u.error
                      : isReady(u) || u.ncPath
                        ? formatSize(u.size)
                        : `${Math.round(u.progress * 100)} %`}
                    {nc?.connected &&
                      !u.error &&
                      ` · ${u.cloud ? t('compose.cloudLink') : t('compose.attachmentLabel')}`}
                  </span>
                  {nc?.connected && forced && (
                    <span className="a-mode">
                      <Cloud size={12} /> {t('compose.linkOnly')}
                    </span>
                  )}
                </span>
                <button
                  className="icon-btn a-remove"
                  onClick={() => removeUpload(u.key)}
                  aria-label={t('common.delete')}
                >
                  <X size={14} />
                </button>
              </div>
            );
          })}
          {nc?.connected && uploads.length > 0 && (
            <button
              className={`btn ghost small share-options-btn${shareOverride ? ' active' : ''}`}
              onClick={() => setShareOpen((o) => !o)}
              aria-expanded={shareOpen}
            >
              <SlidersHorizontal size={14} /> {t('compose.sendOptions')}
            </button>
          )}
        </div>
      )}
      {shareOpen && nc?.connected && uploads.length > 0 && (
        <div className="share-options-panel">
          <div className="share-options-head">
            <strong>{t('compose.sendOptions')}</strong>
            <span className="muted">{t('compose.shareOptionsHint')}</span>
            <span className="grow" />
            <button className="icon-btn" onClick={() => setShareOpen(false)} aria-label={t('common.close')}>
              <X size={14} />
            </button>
          </div>
          {/* Versandart pro Datei */}
          <div className="send-modes">
            {uploads.map((u) => (
              <div key={u.key} className="send-mode-row">
                <span className="send-mode-name" title={u.name}>
                  {u.name}
                </span>
                {forcedCloud(u.size) ? (
                  <span className="muted">
                    <Cloud size={12} /> {t('compose.linkOnly')}
                  </span>
                ) : u.error && !u.ncPath ? (
                  <span className="muted">{u.error}</span>
                ) : (
                  <div className="segmented small" role="radiogroup" aria-label={u.name}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!u.cloud}
                      className={u.cloud ? '' : 'active'}
                      disabled={u.importing}
                      onClick={() => u.cloud && toggleCloud(u.key)}
                    >
                      <Paperclip size={13} /> {t('compose.attachmentLabel')}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={u.cloud}
                      className={u.cloud ? 'active' : ''}
                      disabled={u.importing}
                      onClick={() => !u.cloud && toggleCloud(u.key)}
                    >
                      <Cloud size={13} /> {t('compose.cloudLink')}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          {uploads.some((u) => u.cloud && !u.error) && (
            <>
              <div className="share-options-head share-links-head">
                <strong>{t('compose.shareOptions')}</strong>
                <span className="grow" />
                {shareOverride && (
                  <button className="btn ghost small" onClick={() => setShareOverride(null)}>
                    {t('compose.shareDefaults')}
                  </button>
                )}
              </div>
              <ShareOptionsFields
                value={shareOverride ?? nc.settings.share}
                onChange={(patch) => {
                  markDirty();
                  setShareOverride((cur) => ({ ...(cur ?? nc.settings.share), ...patch }));
                }}
                policy={nc.policy}
              />
            </>
          )}
        </div>
      )}

      <EditorToolbar editor={editor} onImage={() => imageInput.current?.click()}>
        <span className="sep" />
        <ToolbarBtn
          title={t('snippets.insert')}
          onClick={(e) => {
            // Der Editor behält Fokus und Auswahl (ToolbarBtn verhindert mousedown), focus() setzt sie wieder
            const list = snippets.data ?? [];
            const { frequent, rest } = rankSnippets(list);
            const item = (s: SnippetDTO): MenuEntry => ({
              label: s.name,
              icon: <TextQuote size={16} />,
              onClick: () => {
                editor?.chain().focus().insertContent(s.html).run();
                snippetUsed.mutate(s.id);
              },
            });
            // Abschnitte erst ab einer gewissen Länge, sonst reicht die sortierte Liste
            const sections = frequent.length > 0 && list.length > SNIPPETS_FREQUENT;
            snippetMenu.open(e.currentTarget, [
              ...(!list.length
                ? [{ label: t('snippets.empty'), onClick: () => {}, disabled: true }]
                : sections
                  ? [
                      { header: t('snippets.frequent') },
                      ...frequent.map(item),
                      'sep' as const,
                      { header: t('snippets.all') },
                      ...rest.map(item),
                    ]
                  : [...frequent, ...rest].map(item)),
              'sep' as const,
              {
                label: t('snippets.manage'),
                icon: <Settings size={16} />,
                onClick: () => useUi.getState().openSettings('snippets'),
              },
            ]);
          }}
        >
          <TextQuote size={16} />
        </ToolbarBtn>
        {signatures.length > 1 && (
          <ToolbarBtn
            title={t('compose.signature')}
            onClick={(e) => {
              const current = currentSignature();
              signatureMenu.open(e.currentTarget, [
                { header: t('compose.signature') },
                ...signatures.map((s) => ({
                  label: s.name,
                  checked: s.id === current,
                  onClick: () => pickSignature(s),
                })),
                { label: t('compose.noSignature'), checked: current === null, onClick: () => pickSignature() },
                ...(accountOf(identity)?.access === 'owner'
                  ? [
                      'sep' as const,
                      {
                        label: t('compose.manageSignatures'),
                        icon: <Settings size={16} />,
                        onClick: () => useUi.getState().openSettings('accounts'),
                      },
                    ]
                  : []),
              ]);
            }}
          >
            <Signature size={16} />
          </ToolbarBtn>
        )}
      </EditorToolbar>
      {snippetMenu.element}
      {signatureMenu.element}
      <div className="editor-wrap" onClick={() => editor?.commands.focus()}>
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}

export type { MessageDTO };

/** Dauerhafte Rückmeldung zum Speichern des Entwurfs – auch für das automatische Speichern */
function DraftStatus({
  state,
  canDraft,
  onRetry,
}: {
  state: SaveState;
  canDraft: boolean;
  onRetry: () => void;
}) {
  const { t, i18n } = useTranslation();
  if (!canDraft) return <div className="compose-status muted">{t('eas.noDrafts')}</div>;
  if (state.status === 'idle') return null;
  const time = state.at?.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }) ?? '';
  if (state.status === 'saving') {
    return (
      <div className="compose-status muted" role="status">
        <Spinner /> {t('compose.draftSaving')}
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="compose-status error" role="alert">
        <AlertTriangle size={14} />
        <span className="grow">
          {t(state.auto ? 'compose.draftAutoFailed' : 'compose.draftFailed', { reason: state.message })}{' '}
          {time && `(${time})`}
        </span>
        <button className="btn small" onClick={onRetry}>
          {t('common.retry')}
        </button>
      </div>
    );
  }
  return (
    <div className={`compose-status ${state.status === 'warning' ? 'warning' : 'muted'}`} role="status">
      {state.status === 'warning' ? <AlertTriangle size={14} /> : <Check size={14} />}
      <span className="grow">
        {t(state.auto ? 'compose.draftAutoSavedAt' : 'compose.draftSavedAt', { time })}
        {state.message && ` – ${state.message}`}
      </span>
    </div>
  );
}
