import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useEditor, EditorContent, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import TextAlign from '@tiptap/extension-text-align';
import Image from '@tiptap/extension-image';
import { Placeholder } from '@tiptap/extensions';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Cloud,
  File as FileIcon,
  ImagePlus,
  Italic,
  Link as LinkIcon,
  List,
  ListOrdered,
  Maximize2,
  Minimize2,
  Paperclip,
  Quote,
  Redo2,
  RemoveFormatting,
  Save,
  SlidersHorizontal,
  Send,
  Strikethrough,
  Trash2,
  Underline as UnderlineIcon,
  Undo2,
  X,
} from 'lucide-react';
import { parseAddressList, type AddressDTO, type AttachmentDTO, type CloudShareSettings, type DraftInput, type IdentityDTO, type MessageDTO, type UploadDTO } from '@postwerk/shared';
import { api, uploadFile } from '../api/client';
import { accountUrl, keys, useAccounts, useNextcloud } from '../api/hooks';
import { confirmDialog, toast, useUi, type ComposeState } from '../store/ui';
import { escapeHtml, formatFullDate, formatSize, isValidEmail } from '../lib/format';
import { RecipientInput, rememberRecipients } from './RecipientInput';
import { Spinner } from './primitives';
import { ShareOptionsFields } from './NextcloudSettings';

interface PendingUpload {
  key: string;
  name: string;
  size: number;
  progress: number;
  upload?: UploadDTO;
  error?: string;
  /** wird beim Senden in die Nextcloud geladen und als Link eingefügt */
  cloud: boolean;
}

const MB = 1024 * 1024;

function addrLine(list: AddressDTO[]) {
  return escapeHtml(list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', '));
}

/** Entfernt Bilder, die nur über diese Postwerk-Instanz erreichbar wären */
function cleanQuotedHtml(html: string): string {
  return html.replace(/<img[^>]+(src="\/api\/[^"]*"|data-blocked-src="[^"]*")[^>]*>/gi, '');
}

function sigHtml(identity?: IdentityDTO) {
  return identity?.signatureHtml ? `<p></p><p>-- </p>${identity.signatureHtml}` : '';
}

function prefixed(subject: string, prefix: string) {
  const re = /^(re|aw|fwd?|wg|antw)\s*:\s*/i;
  const base = subject.trim();
  if (prefix.toLowerCase().startsWith('re') || prefix.toLowerCase().startsWith('aw')) {
    return /^(re|aw|antw)\s*:/i.test(base) ? base : prefix + base;
  }
  return re.test(base) && /^(fwd?|wg)\s*:/i.test(base) ? base : prefix + base;
}

function ToolbarBtn({
  on,
  title,
  onClick,
  children,
}: {
  on?: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button type="button" className={`icon-btn${on ? ' on' : ''}`} title={title} aria-label={title} aria-pressed={on} onMouseDown={(e) => e.preventDefault()} onClick={onClick}>
      {children}
    </button>
  );
}

function EditorToolbar({ editor, onImage }: { editor: Editor | null; onImage: () => void }) {
  const { t } = useTranslation();
  const [, force] = useState(0);
  useEffect(() => {
    if (!editor) return;
    const update = () => force((x) => x + 1);
    editor.on('transaction', update);
    return () => {
      editor.off('transaction', update);
    };
  }, [editor]);
  if (!editor) return null;
  const c = () => editor.chain().focus();
  return (
    <div className="editor-toolbar" role="toolbar">
      <ToolbarBtn title={t('compose.undo')} onClick={() => c().undo().run()}>
        <Undo2 size={16} />
      </ToolbarBtn>
      <ToolbarBtn title={t('compose.redo')} onClick={() => c().redo().run()}>
        <Redo2 size={16} />
      </ToolbarBtn>
      <span className="sep" />
      <ToolbarBtn on={editor.isActive('bold')} title={t('compose.bold')} onClick={() => c().toggleBold().run()}>
        <Bold size={16} />
      </ToolbarBtn>
      <ToolbarBtn on={editor.isActive('italic')} title={t('compose.italic')} onClick={() => c().toggleItalic().run()}>
        <Italic size={16} />
      </ToolbarBtn>
      <ToolbarBtn on={editor.isActive('underline')} title={t('compose.underline')} onClick={() => c().toggleUnderline().run()}>
        <UnderlineIcon size={16} />
      </ToolbarBtn>
      <ToolbarBtn on={editor.isActive('strike')} title={t('compose.strike')} onClick={() => c().toggleStrike().run()}>
        <Strikethrough size={16} />
      </ToolbarBtn>
      <span className="sep" />
      <ToolbarBtn on={editor.isActive('bulletList')} title={t('compose.bulletList')} onClick={() => c().toggleBulletList().run()}>
        <List size={16} />
      </ToolbarBtn>
      <ToolbarBtn on={editor.isActive('orderedList')} title={t('compose.orderedList')} onClick={() => c().toggleOrderedList().run()}>
        <ListOrdered size={16} />
      </ToolbarBtn>
      <ToolbarBtn on={editor.isActive('blockquote')} title={t('compose.quote')} onClick={() => c().toggleBlockquote().run()}>
        <Quote size={16} />
      </ToolbarBtn>
      <span className="sep" />
      <ToolbarBtn on={editor.isActive({ textAlign: 'left' })} title={t('compose.alignLeft')} onClick={() => c().setTextAlign('left').run()}>
        <AlignLeft size={16} />
      </ToolbarBtn>
      <ToolbarBtn on={editor.isActive({ textAlign: 'center' })} title={t('compose.alignCenter')} onClick={() => c().setTextAlign('center').run()}>
        <AlignCenter size={16} />
      </ToolbarBtn>
      <ToolbarBtn on={editor.isActive({ textAlign: 'right' })} title={t('compose.alignRight')} onClick={() => c().setTextAlign('right').run()}>
        <AlignRight size={16} />
      </ToolbarBtn>
      <span className="sep" />
      <ToolbarBtn
        on={editor.isActive('link')}
        title={t('compose.link')}
        onClick={() => {
          const prev = editor.getAttributes('link').href as string | undefined;
          const url = window.prompt(t('compose.linkPrompt'), prev ?? 'https://');
          if (url === null) return;
          if (!url) c().extendMarkRange('link').unsetLink().run();
          else c().extendMarkRange('link').setLink({ href: url }).run();
        }}
      >
        <LinkIcon size={16} />
      </ToolbarBtn>
      <ToolbarBtn title={t('compose.image')} onClick={onImage}>
        <ImagePlus size={16} />
      </ToolbarBtn>
      <ToolbarBtn title={t('compose.clearFormat')} onClick={() => c().unsetAllMarks().clearNodes().run()}>
        <RemoveFormatting size={16} />
      </ToolbarBtn>
    </div>
  );
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

export function Compose({ state }: { state: ComposeState }) {
  const { t } = useTranslation();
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
    () => new Set((accounts ?? []).flatMap((a) => [a.email, ...a.identities.map((i) => i.email)]).map((x) => x.toLowerCase())),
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
  const accountId = identity?.accountId ?? (sendable.some((a) => a.id === state.accountId) ? state.accountId : sendable[0]?.id);
  // ActiveSync < 16 kann keine Entwürfe auf dem Server speichern
  const canDraft = (accounts ?? []).find((a) => a.id === accountId)?.capabilities.drafts !== false;

  /* ------------------------- Initiale Felder ------------------------- */
  const init = useMemo(() => {
    const notMe = (a: AddressDTO) => !ownAddresses.has(a.address.toLowerCase());
    const sig = sigHtml(initialIdentity);
    if (!src) {
      return {
        to: state.to ? parseAddressList(state.to) : [],
        cc: [] as AddressDTO[],
        bcc: [] as AddressDTO[],
        subject: '',
        html: `<p></p>${sig}`,
        forward: [] as AttachmentDTO[],
      };
    }
    const quoteHeader = (date: string) =>
      escapeHtml(t('compose.wrote', { date: formatFullDate(date), name: src.from[0]?.name || src.from[0]?.address || '' }));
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
        const uniq = (l: AddressDTO[]) => l.filter((a) => (seen.has(a.address.toLowerCase()) ? false : (seen.add(a.address.toLowerCase()), true)));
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
  const [subject, setSubject] = useState(init.subject);
  const [forward, setForward] = useState<AttachmentDTO[]>(init.forward);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const { data: nc } = useNextcloud();
  /** Abweichende Freigabe-Optionen nur für diese Nachricht (null = Voreinstellungen) */
  const [shareOverride, setShareOverride] = useState<CloudShareSettings | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(state.mode === 'draft' && src ? src.id : null);
  const dirty = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ link: { openOnClick: false, autolink: true, defaultProtocol: 'https' } }),
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      Image.configure({ allowBase64: true, inline: false }),
      Placeholder.configure({ placeholder: t('compose.bodyPlaceholder') }),
    ],
    content: init.html,
    autofocus: state.mode === 'new' && !state.to ? false : 'start',
    onUpdate: () => {
      dirty.current = true;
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

  const addFiles = useCallback((files: File[]) => {
    dirty.current = true;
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
        cloud = nc.connected && (file.size > nc.settings.thresholdMb * MB || file.size > nc.maxUploadMb * MB);
      }
      const key = `${file.name}-${file.size}-${Math.random()}`;
      setUploads((u) => [...u, { key, name: file.name, size: file.size, progress: 0, cloud }]);
      uploadFile<UploadDTO>('/api/uploads', file, (p) =>
        setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: p } : x))),
      )
        .then((upload) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, upload, progress: 1 } : x))))
        .catch((e: Error) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: e.message } : x))));
    }
  }, [nc, t]);

  const toggleCloud = (key: string) => {
    dirty.current = true;
    setUploads((list) => list.map((x) => (x.key === key && !forcedCloud(x.size) ? { ...x, cloud: !x.cloud } : x)));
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
      subject,
      html,
      uploads: uploads.filter((u) => u.upload && !u.cloud).map((u) => u.upload!.id),
      cloudUploads: uploads.filter((u) => u.upload && u.cloud).map((u) => u.upload!.id),
      cloudShare: shareOverride ?? undefined,
      forwardAttachments: src && forward.length ? { messageId: src.id, attachmentIds: forward.map((a) => a.id) } : null,
      inReplyTo: state.mode === 'reply' || state.mode === 'replyAll' ? src?.messageIdHeader ?? null : state.mode === 'draft' ? src?.inReplyTo ?? null : null,
      references:
        (state.mode === 'reply' || state.mode === 'replyAll') && src
          ? [...src.references, ...(src.messageIdHeader ? [src.messageIdHeader] : [])].slice(-20)
          : state.mode === 'draft'
            ? src?.references
            : undefined,
      replyToMessageId: state.mode === 'reply' || state.mode === 'replyAll' ? src?.id ?? null : null,
      draftId,
    };
  };

  const pendingUploads = uploads.some((u) => !u.upload && !u.error);
  const hasCloud = uploads.some((u) => u.cloud && u.upload);

  const saveDraft = async (silent = false) => {
    if (!accountId || savingDraft) return;
    if (!canDraft) {
      if (!silent) toast(t('eas.noDrafts'));
      return;
    }
    setSavingDraft(true);
    try {
      const res = await api.post<{ id: string | null }>(`${accountUrl(accountId)}/drafts`, payload());
      setDraftId(res.id);
      dirty.current = false;
      if (!silent) toast(t('compose.draftSaved'));
    } catch (e) {
      if (!silent) toast((e as Error).message, { kind: 'error' });
    } finally {
      setSavingDraft(false);
    }
  };

  // Auto-Speichern alle 60 s
  useEffect(() => {
    const h = setInterval(() => {
      if (dirty.current && !sending && (to.length || subject || (editor?.getText().trim().length ?? 0) > 20)) {
        void saveDraft(true);
      }
    }, 60_000);
    return () => clearInterval(h);
  });

  const send = async () => {
    if (!accountId || sending) return;
    const all = [...to, ...cc, ...bcc];
    if (!all.length) return toast(t('compose.noRecipients'), { kind: 'error' });
    const invalid = all.find((a) => !isValidEmail(a.address));
    if (invalid) return toast(t('compose.invalidRecipient', { addr: invalid.address }), { kind: 'error' });
    if (pendingUploads) return toast(t('compose.uploading'));
    if (!subject.trim() && !(await confirmDialog({ title: t('compose.send'), message: t('compose.emptySubject') }))) return;
    setSending(true);
    try {
      await api.post(`${accountUrl(accountId)}/send`, payload());
      rememberRecipients(all);
      toast(t('compose.sent'));
      dirty.current = false;
      closeCompose();
      void qc.invalidateQueries({ queryKey: ['messages', accountId] });
      void qc.invalidateQueries({ queryKey: keys.mailboxes(accountId) });
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
      setSending(false);
    }
  };

  const discard = async () => {
    if (dirty.current && !(await confirmDialog({ title: t('compose.discard'), message: t('compose.discardConfirm'), danger: true, confirmLabel: t('compose.discard') }))) return;
    // in dieser Sitzung automatisch gespeicherte Entwürfe wieder entfernen
    if (draftId && state.mode !== 'draft' && accountId) {
      void api.post(`${accountUrl(accountId)}/messages/delete`, { ids: [draftId], permanent: true }).catch(() => undefined);
    }
    uploads.forEach((u) => u.upload && void api.del(`/api/uploads/${u.upload.id}`).catch(() => undefined));
    closeCompose();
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
        <button className="btn primary" onClick={() => void send()} disabled={sending}>
          {sending ? <Spinner /> : <Send size={16} />} {sending ? t(hasCloud ? 'compose.uploadingCloud' : 'compose.sending') : t('compose.send')}
        </button>
        <button className="btn ghost" onClick={() => fileInput.current?.click()} title={t('compose.attach')}>
          <Paperclip size={16} /> <span className="hide-mobile">{t('compose.attach')}</span>
        </button>
        <button
          className="btn ghost"
          onClick={() => void saveDraft()}
          disabled={savingDraft || !canDraft}
          title={canDraft ? t('compose.saveDraft') : t('eas.noDrafts')}
        >
          {savingDraft ? <Spinner /> : <Save size={16} />} <span className="hide-mobile">{t('compose.saveDraft')}</span>
        </button>
        <span className="grow" />
        <button className="icon-btn" title={state.maximized ? t('compose.restore') : t('compose.maximize')} onClick={() => setMax(!state.maximized)}>
          {state.maximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
        <button className="icon-btn" title={t('compose.discard')} onClick={() => void discard()}>
          <Trash2 size={16} />
        </button>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ''))} />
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

      <div className="compose-fields">
        <div className="compose-row">
          <span className="lbl">{t('compose.from')}</span>
          <select
            className="plain"
            value={identityId ?? ''}
            onChange={(e) => {
              setIdentityId(e.target.value);
              dirty.current = true;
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
            onChange={(v) => ((dirty.current = true), setTo(v))}
            autoFocus={state.mode === 'new' && !state.to || state.mode === 'forward'}
          />
          {!showCc && (
            <button className="btn ghost small" onClick={() => setShowCc(true)}>
              Cc/Bcc
            </button>
          )}
        </div>
        {showCc && (
          <>
            <div className="compose-row">
              <span className="lbl">{t('compose.cc')}</span>
              <RecipientInput label={t('compose.cc')} value={cc} onChange={(v) => ((dirty.current = true), setCc(v))} />
            </div>
            <div className="compose-row">
              <span className="lbl">{t('compose.bcc')}</span>
              <RecipientInput label={t('compose.bcc')} value={bcc} onChange={(v) => ((dirty.current = true), setBcc(v))} />
            </div>
          </>
        )}
        <div className="compose-row">
          <input
            className="plain subject"
            placeholder={t('compose.subjectPlaceholder')}
            value={subject}
            onChange={(e) => {
              dirty.current = true;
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
              <button className="icon-btn a-remove" onClick={() => setForward((f) => f.filter((x) => x.id !== a.id))} aria-label={t('common.delete')}>
                <X size={14} />
              </button>
            </div>
          ))}
          {uploads.map((u) => {
            const forced = forcedCloud(u.size);
            return (
              <div key={u.key} className={`attachment${u.cloud ? ' cloud' : ''}`} title={u.error ?? (forced ? t('compose.tooLargeForAttachment', { max: nc?.maxUploadMb }) : undefined)}>
                {u.upload || u.error ? u.cloud ? <Cloud size={18} className="a-icon" /> : <FileIcon size={18} className="a-icon" /> : <Spinner />}
                <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                  <span className="a-name" style={u.error ? { color: 'var(--danger)' } : undefined}>
                    {u.name}
                  </span>
                  <span className="a-size">
                    {u.error ? u.error : u.upload ? formatSize(u.size) : `${Math.round(u.progress * 100)} %`}
                    {!u.error && u.cloud && ` · ${t('compose.cloudLink')}`}
                  </span>
                </span>
                {nc?.connected && !u.error && (
                  <button
                    className={`icon-btn a-toggle${u.cloud ? ' active' : ''}`}
                    onClick={() => toggleCloud(u.key)}
                    disabled={forced}
                    title={forced ? t('compose.tooLargeForAttachment', { max: nc.maxUploadMb }) : u.cloud ? t('compose.asAttachment') : t('compose.asLink')}
                    aria-label={u.cloud ? t('compose.asAttachment') : t('compose.asLink')}
                    aria-pressed={u.cloud}
                  >
                    {u.cloud ? <Paperclip size={14} /> : <Cloud size={14} />}
                  </button>
                )}
                <button className="icon-btn a-remove" onClick={() => removeUpload(u.key)} aria-label={t('common.delete')}>
                  <X size={14} />
                </button>
              </div>
            );
          })}
          {nc?.connected && uploads.some((u) => u.cloud && !u.error) && (
            <button className={`btn ghost small share-options-btn${shareOverride ? ' active' : ''}`} onClick={() => setShareOpen((o) => !o)} aria-expanded={shareOpen}>
              <SlidersHorizontal size={14} /> {t('compose.shareOptions')}
            </button>
          )}
        </div>
      )}
      {shareOpen && nc?.connected && uploads.some((u) => u.cloud && !u.error) && (
        <div className="share-options-panel">
          <div className="share-options-head">
            <strong>{t('compose.shareOptions')}</strong>
            <span className="muted">{t('compose.shareOptionsHint')}</span>
            <span className="grow" />
            {shareOverride && (
              <button className="btn ghost small" onClick={() => setShareOverride(null)}>
                {t('compose.shareDefaults')}
              </button>
            )}
            <button className="icon-btn" onClick={() => setShareOpen(false)} aria-label={t('common.close')}>
              <X size={14} />
            </button>
          </div>
          <ShareOptionsFields
            value={shareOverride ?? nc.settings.share}
            onChange={(patch) => {
              dirty.current = true;
              setShareOverride((cur) => ({ ...(cur ?? nc.settings.share), ...patch }));
            }}
            policy={nc.policy}
          />
        </div>
      )}

      <EditorToolbar editor={editor} onImage={() => imageInput.current?.click()} />
      <div className="editor-wrap" onClick={() => editor?.commands.focus()}>
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}

export type { MessageDTO };
