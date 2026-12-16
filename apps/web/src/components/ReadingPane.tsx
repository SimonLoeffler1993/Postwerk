import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  CloudUpload,
  Download,
  File,
  FileImage,
  FileSearch,
  FileText,
  Flag,
  Forward,
  ImageOff,
  Mail,
  MoreHorizontal,
  Pencil,
  Printer,
  Reply,
  ReplyAll,
  Trash2,
  Archive,
  MailOpen,
  BookUser,
  Copy,
  UserPlus,
  Moon,
  Sun,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { parseMailto, type AddressDTO, type AttachmentDTO, type MessageDTO } from '@postwerk/shared';
import { accountUrl, useAddressbooks, useContactByEmail, useMe, useMessage, useFlagMutation, usePim, useSaveAttachments } from '../api/hooks';
import { useMailActions, useMailRoute } from '../lib/mail';
import { displayName, escapeHtml, formatFullDate, formatSize } from '../lib/format';
import { toast, useUi } from '../store/ui';
import { contactNewUrl } from '../lib/pim';
import type { MenuEntry } from './primitives';
import { Avatar, Spinner, useMenu } from './primitives';
import { useIsDark } from '../lib/theme';
import { MessageFrame, printMessage } from './MessageFrame';
import { Compose } from './Compose';
import { InvitationBanner } from './InvitationBanner';
import { MdnBanner } from './MdnBanner';
import { HeaderDialog } from './HeaderDialog';
import { NextcloudFolderPicker } from './NextcloudFilePicker';

/** zuletzt gewählter Nextcloud-Ordner beim Speichern von Anhängen */
const NC_FOLDER_KEY = 'pw.ncSaveFolder';

function addrList(list: AddressDTO[]) {
  return list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ');
}

function AttachmentChip({
  accountId,
  messageId,
  att,
  onChoose,
}: {
  accountId: string;
  messageId: string;
  att: AttachmentDTO;
  /** Ziel wählen lassen (bei verbundener Nextcloud); sonst wird direkt heruntergeladen */
  onChoose?: (el: HTMLElement, downloadUrl: string) => void;
}) {
  const { t } = useTranslation();
  const url = `${accountUrl(accountId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(att.id)}`;
  const downloadUrl = `${url}?download=1`;
  const icon = att.contentType.startsWith('image/') ? (
    <FileImage size={20} className="a-icon" />
  ) : att.contentType.startsWith('text/') || att.contentType === 'application/pdf' ? (
    <FileText size={20} className="a-icon" />
  ) : (
    <File size={20} className="a-icon" />
  );
  return (
    <div
      className="attachment"
      role="link"
      tabIndex={0}
      title={att.filename}
      onClick={() => window.open(url, '_blank', 'noopener')}
      onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && window.open(url, '_blank', 'noopener')}
    >
      {icon}
      <span className="a-body">
        <span className="a-name">{att.filename}</span>
        <span className="a-size">{formatSize(att.size)}</span>
      </span>
      {onChoose ? (
        <button
          type="button"
          className="icon-btn a-action"
          onClick={(e) => {
            e.stopPropagation();
            onChoose(e.currentTarget, downloadUrl);
          }}
          title={t('reader.save')}
          aria-label={t('reader.save')}
          aria-haspopup="menu"
        >
          <Download size={16} />
        </button>
      ) : (
        <a
          className="icon-btn a-action"
          href={downloadUrl}
          download={att.filename}
          onClick={(e) => e.stopPropagation()}
          title={t('reader.download')}
          aria-label={t('reader.download')}
        >
          <Download size={16} />
        </a>
      )}
    </div>
  );
}

function MessageView({ accountId, messageId }: { accountId: string; messageId: string }) {
  const { t } = useTranslation();
  const { data: me } = useMe();
  const [remote, setRemote] = useState(false);
  const [showHeaders, setShowHeaders] = useState(false);
  const [original, setOriginal] = useState(false);
  const isDark = useIsDark();
  const q = useMessage(accountId, messageId, remote);
  const flag = useFlagMutation();
  const actions = useMailActions();
  const menu = useMenu();
  const m = q.data;
  const save = useSaveAttachments(accountId, messageId);
  /** Anhänge, für die gerade ein Nextcloud-Ordner gewählt wird */
  const [saving, setSaving] = useState<string[] | null>(null);
  // Suchtreffer können aus einem anderen als dem links gewählten Ordner stammen
  const mailboxId = useMailRoute().mailboxId ?? m?.mailboxId;
  const navigate = useNavigate();
  const pim = usePim();
  const connected = !!pim.data?.contacts;
  const ncConnected = !!pim.data?.nextcloud;
  const books = useAddressbooks(connected);
  const sender = m?.from[0];
  const known = useContactByEmail(sender?.address, connected);

  useEffect(() => {
    setRemote(false);
    setShowHeaders(false);
    setOriginal(false);
  }, [messageId]);

  // Als gelesen markieren (kurz verzögert, wie in Desktop-Clients) – nur einmal pro Öffnen,
  // sonst würde „als ungelesen markieren“ bei geöffneter Nachricht sofort wieder aufgehoben
  const autoRead = useRef(false);
  useEffect(() => {
    if (!m || autoRead.current) return;
    if (m.seen) {
      autoRead.current = true;
      return;
    }
    const h = setTimeout(() => {
      autoRead.current = true;
      flag.mutate({ accountId, ids: [m.id], seen: true, mailboxId });
    }, 700);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m?.id, m?.seen]);

  const onFlagError = (e: unknown) => toast((e as Error).message, { kind: 'error' });

  /** Download-Symbol bei verbundener Nextcloud: Gerät oder Nextcloud */
  const chooseTarget = (el: HTMLElement, att: AttachmentDTO, downloadUrl: string) =>
    menu.open(el, [
      {
        label: t('reader.saveToDevice'),
        icon: <Download size={16} />,
        onClick: () => {
          const a = document.createElement('a');
          a.href = downloadUrl;
          a.download = att.filename;
          a.click();
        },
      },
      { label: t('reader.saveToNextcloud'), icon: <CloudUpload size={16} />, onClick: () => setSaving([att.id]) },
    ]);

  const saveTo = async (attachmentIds: string[], folder: string) => {
    try {
      const r = await save.mutateAsync({ attachmentIds, folder });
      localStorage.setItem(NC_FOLDER_KEY, r.folder);
      setSaving(null);
      const target = r.folder === '/' ? t('ncPicker.root') : r.folder;
      toast(
        r.files.length === 1
          ? t('reader.savedOne', { name: r.files[0].name, folder: target })
          : t('reader.savedMany', { count: r.files.length, folder: target }),
      );
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  const onMailto = useCallback(
    (url: string) => useUi.getState().openCompose({ mode: 'new', accountId, ...parseMailto(url) }),
    [accountId],
  );

  if (q.isLoading)
    return (
      <div className="center-fill">
        <Spinner large />
      </div>
    );
  if (q.error)
    return (
      <div style={{ padding: 20 }}>
        <div className="alert">
          <span style={{ flex: 1 }}>{(q.error as Error).message}</span>
          <button className="btn small" onClick={() => void q.refetch()}>
            {t('common.retry')}
          </button>
        </div>
      </div>
    );
  if (!m) return null;

  const from = m.from[0];
  const defaultBook =
    books.data?.find((b) => b.id === pim.data?.settings.defaultAddressbook && !b.readOnly) ?? books.data?.find((b) => !b.readOnly);
  const contact = known.data?.contact ?? null;
  const contactEntry: MenuEntry[] =
    connected && from
      ? contact
        ? [{ label: t('contacts.showContact'), icon: <BookUser size={16} />, onClick: () => navigate(`/contacts/${encodeURIComponent(contact.addressbookId)}/${encodeURIComponent(contact.id)}`) }]
        : defaultBook
          ? [{ label: t('contacts.saveSender'), icon: <UserPlus size={16} />, onClick: () => navigate(contactNewUrl(defaultBook.id, { name: from.name, email: from.address })) }]
          : []
      : [];
  const senderMenu = (el: HTMLElement) =>
    from &&
    menu.open(el, [
      { header: from.name ? `${from.name} <${from.address}>` : from.address },
      { label: t('contacts.writeMail'), icon: <Mail size={16} />, onClick: () => useUi.getState().openCompose({ mode: 'new', accountId, to: from.name ? `"${from.name.replace(/"/g, '')}" <${from.address}>` : from.address }) },
      ...contactEntry,
      {
        label: t('contacts.copyAddress'),
        icon: <Copy size={16} />,
        onClick: () => void navigator.clipboard?.writeText(from.address).then(() => toast(t('contacts.copied'))),
      },
    ]);
  const plain = !!m.html?.includes('class="pw-plain"');
  const showRemoteBanner = m.hasRemoteContent && !remote && !me?.prefs.loadRemoteImages;

  const print = () => {
    const hdr = `<b>${escapeHtml(m.subject)}</b><br>${escapeHtml(t('compose.from'))}: ${escapeHtml(addrList(m.from))}<br>${escapeHtml(t('reader.to'))}: ${escapeHtml(addrList(m.to))}<br>${escapeHtml(formatFullDate(m.date))}`;
    printMessage(m.subject, hdr, m.html ?? '');
  };

  return (
    <div className="reader">
      <div className="reader-head">
        <h1 className="reader-subject">{m.subject || t('common.noSubject')}</h1>
        <div className="reader-meta">
          <Avatar name={from?.name} email={from?.address} size={42} />
          <div className="who">
            <div className="from">
              <button type="button" className="sender-btn" onClick={(e) => senderMenu(e.currentTarget)} title={from?.address}>
                {displayName(from)} {from?.name && <span className="addr">&lt;{from.address}&gt;</span>}
              </button>
            </div>
            {m.to.length > 0 && (
              <div className="recips">
                {t('reader.to')}: {addrList(m.to)}
              </div>
            )}
            {m.cc.length > 0 && (
              <div className="recips">
                {t('reader.cc')}: {addrList(m.cc)}
              </div>
            )}
            {m.bcc.length > 0 && (
              <div className="recips">
                {t('reader.bcc')}: {addrList(m.bcc)}
              </div>
            )}
            <div className="date">{formatFullDate(m.date)}</div>
          </div>
          <div className="reader-actions">
            {m.draft ? (
              <button className="btn primary small" onClick={() => void actions.compose('draft', m)}>
                <Pencil size={14} /> {t('reader.editDraft')}
              </button>
            ) : (
              <>
                <button className="icon-btn" title={t('ribbon.reply')} onClick={() => void actions.compose('reply', m)}>
                  <Reply size={18} />
                </button>
                <button className="icon-btn" title={t('ribbon.replyAll')} onClick={() => void actions.compose('replyAll', m)}>
                  <ReplyAll size={18} />
                </button>
                <button className="icon-btn" title={t('ribbon.forward')} onClick={() => void actions.compose('forward', m)}>
                  <Forward size={18} />
                </button>
              </>
            )}
            <button
              className="icon-btn"
              title="…"
              onClick={(e) =>
                menu.open(e.currentTarget, [
                  { label: t('ribbon.delete'), icon: <Trash2 size={16} />, onClick: () => actions.remove(false, [m.id]), disabled: !actions.canWrite },
                  ...(actions.canArchive
                    ? [{ label: t('ribbon.archive'), icon: <Archive size={16} />, onClick: () => actions.archive([m.id]) }]
                    : []),
                  {
                    label: m.seen ? t('ribbon.markUnread') : t('ribbon.markRead'),
                    icon: m.seen ? <Mail size={16} /> : <MailOpen size={16} />,
                    onClick: () => flag.mutate({ accountId, ids: [m.id], seen: !m.seen, mailboxId }, { onError: onFlagError }),
                    disabled: !actions.canSeen,
                  },
                  {
                    label: m.flagged ? t('ribbon.unflag') : t('ribbon.flag'),
                    icon: <Flag size={16} />,
                    onClick: () => flag.mutate({ accountId, ids: [m.id], flagged: !m.flagged, mailboxId }, { onError: onFlagError }),
                    disabled: !actions.canWrite,
                  },
                  ...(contactEntry.length ? ['sep' as const, ...contactEntry] : []),
                  'sep',
                  ...(isDark && m.html && !plain
                    ? [
                        {
                          label: original ? t('reader.showDark') : t('reader.showLight'),
                          icon: original ? <Moon size={16} /> : <Sun size={16} />,
                          onClick: () => setOriginal(!original),
                        },
                      ]
                    : []),
                  { label: t('headers.show'), icon: <FileSearch size={16} />, onClick: () => setShowHeaders(true) },
                  { label: t('reader.print'), icon: <Printer size={16} />, onClick: print },
                ])
              }
            >
              <MoreHorizontal size={18} />
            </button>
          </div>
        </div>
      </div>

      {showRemoteBanner && (
        <div className="reader-banner">
          <ImageOff size={16} />
          <span className="grow">{t('reader.remoteBlocked')}</span>
          <button className="btn small" onClick={() => setRemote(true)}>
            {t('reader.loadRemote')}
          </button>
        </div>
      )}

      {m.mdnRequestedBy && <MdnBanner key={m.id} accountId={accountId} message={m} />}

      {m.calendarPartId && <InvitationBanner key={m.id} accountId={accountId} messageId={m.id} />}

      {m.attachments.length > 0 && (
        <div className="attachments">
          {m.attachments.map((a) => (
            <AttachmentChip
              key={a.id}
              accountId={accountId}
              messageId={m.id}
              att={a}
              onChoose={ncConnected ? (el, downloadUrl) => chooseTarget(el, a, downloadUrl) : undefined}
            />
          ))}
          {ncConnected && m.attachments.length > 1 && (
            <button className="btn small a-save-all" onClick={() => setSaving(m.attachments.map((a) => a.id))}>
              <CloudUpload size={14} /> {t('reader.saveAllToNextcloud')}
            </button>
          )}
        </div>
      )}

      <div className="reader-body">
        {m.html ? <MessageFrame html={m.html} plain={plain} original={original} onMailto={onMailto} /> : <p className="muted">—</p>}
      </div>
      {menu.element}
      {saving && (
        <NextcloudFolderPicker
          initial={localStorage.getItem(NC_FOLDER_KEY) || '/'}
          busy={save.isPending}
          onPick={(folder) => void saveTo(saving, folder)}
          onClose={() => setSaving(null)}
        />
      )}
      {showHeaders && <HeaderDialog accountId={accountId} messageId={m.id} subject={m.subject} onClose={() => setShowHeaders(false)} />}
    </div>
  );
}

export function ReadingPane() {
  const { t } = useTranslation();
  const { accountId, messageId, goList } = useMailRoute();
  const compose = useUi((s) => s.compose);
  const selected = useUi((s) => s.selected);
  const actions = useMailActions();

  if (compose && !compose.maximized) return <Compose key={compose.key} state={compose} />;

  const back = (
    <div className="mobile-back">
      <button
        className="btn ghost small"
        onClick={() => {
          useUi.getState().setMobileView('list');
          goList();
        }}
      >
        <ArrowLeft size={16} /> {t('common.back')}
      </button>
    </div>
  );

  if (selected.size > 1) {
    return (
      <div className="center-fill">
        <Mail size={44} strokeWidth={1.2} />
        <div style={{ fontSize: 16, color: 'var(--text)' }}>{t('reader.selectedMany', { count: selected.size })}</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
          <button className="btn" onClick={() => actions.setSeen(true)}>
            <MailOpen size={16} /> {t('ribbon.markRead')}
          </button>
          <button className="btn" onClick={actions.toggleFlag} disabled={!actions.canWrite}>
            <Flag size={16} /> {t('ribbon.flag')}
          </button>
          {actions.canArchive && (
            <button className="btn" onClick={() => actions.archive()}>
              <Archive size={16} /> {t('ribbon.archive')}
            </button>
          )}
          <button className="btn danger" onClick={() => actions.remove()} disabled={!actions.canWrite}>
            <Trash2 size={16} /> {t('ribbon.delete')}
          </button>
        </div>
      </div>
    );
  }

  if (!accountId || !messageId) {
    return (
      <div className="center-fill">
        <Mail size={56} strokeWidth={1} />
        <div style={{ fontSize: 16, color: 'var(--text-2)' }}>{t('reader.empty')}</div>
        <div style={{ fontSize: 13 }}>{t('reader.emptyHint')}</div>
      </div>
    );
  }

  return (
    <>
      {back}
      <MessageView key={`${accountId}:${messageId}`} accountId={accountId} messageId={messageId} />
    </>
  );
}
