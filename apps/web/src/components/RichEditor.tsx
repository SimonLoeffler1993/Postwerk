import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EditorContent, Node, mergeAttributes, useEditor, type Editor, type Extensions } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import TextAlign from '@tiptap/extension-text-align';
import Image from '@tiptap/extension-image';
import { Placeholder } from '@tiptap/extensions';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Code2,
  ImagePlus,
  Italic,
  Link as LinkIcon,
  List,
  ListOrdered,
  Quote,
  Redo2,
  RemoveFormatting,
  Strikethrough,
  Underline as UnderlineIcon,
  Undo2,
} from 'lucide-react';
import { renderCloudLinks, type CloudLinkItem, type CloudLinksLang } from '@postwerk/shared';
import { escapeHtml } from '../lib/format';
import { toast } from '../store/ui';

/**
 * Umschließt die Signatur im Mailtext (`<div data-signature>`), damit sie beim
 * Wechsel der Absender-Identität gefunden und ersetzt werden kann.
 */
export const SignatureNode = Node.create({
  name: 'signature',
  group: 'block',
  content: 'block+',
  defining: true,
  parseHTML() {
    return [{ tag: 'div[data-signature]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-signature': '' }), 0];
  },
});

/**
 * Vorschau der Nextcloud-Links im Mailtext. Im HTML steht nur die Markierung
 * `<div data-cloud-links="">`; der Server setzt dort beim Senden den echten Block ein.
 * Angezeigt wird derselbe Block wie in der gesendeten Mail (`renderCloudLinks`).
 */
export const CloudLinksNode = Node.create({
  name: 'cloudLinks',
  group: 'block',
  atom: true,
  selectable: false,
  draggable: false,
  addAttributes() {
    return {
      items: { default: [] as CloudLinkItem[], rendered: false },
      lang: { default: 'de' as CloudLinksLang, rendered: false },
      label: { default: '', rendered: false },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-cloud-links]' }];
  },
  renderHTML() {
    return ['div', { 'data-cloud-links': '' }];
  },
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('div');
      dom.className = 'cloud-links-preview';
      dom.contentEditable = 'false';
      const render = (n: typeof node) => {
        dom.dataset.label = n.attrs.label as string;
        dom.innerHTML = renderCloudLinks(n.attrs.items as CloudLinkItem[], n.attrs.lang as CloudLinksLang);
      };
      render(node);
      return {
        dom,
        ignoreMutation: () => true,
        update: (n) => {
          if (n.type.name !== 'cloudLinks') return false;
          render(n);
          return true;
        },
      };
    };
  },
});

/** Meta-Kennung für Transaktionen, die nur die Link-Vorschau abgleichen (kein „geändert“) */
export const CLOUD_SYNC_META = 'cloudLinksSync';

/**
 * Link-Vorschau im Editor an die Liste der Cloud-Dateien anpassen: einfügen (vor dem
 * Signatur-Trenner "-- ", sonst am Ende), aktualisieren oder entfernen.
 */
export function syncCloudLinks(editor: Editor, items: CloudLinkItem[], lang: CloudLinksLang, label: string) {
  const { state } = editor;
  const type = state.schema.nodes.cloudLinks;
  if (!type) return;
  let pos = -1;
  state.doc.descendants((node, p) => {
    if (pos >= 0) return false;
    if (node.type === type) pos = p;
    return node.isBlock && node.type.name !== 'signature';
  });
  const tr = state.tr.setMeta('addToHistory', false).setMeta(CLOUD_SYNC_META, true);
  const attrs = { items, lang, label };
  if (pos >= 0) {
    const node = state.doc.nodeAt(pos)!;
    if (!items.length) tr.delete(pos, pos + node.nodeSize);
    else if (JSON.stringify(node.attrs) !== JSON.stringify(attrs)) tr.setNodeMarkup(pos, undefined, attrs);
    else return;
  } else {
    if (!items.length) return;
    // Wie insertBeforeSignature im Server: vor dem letzten Absatz "--" auf oberster Ebene
    let at = state.doc.content.size;
    state.doc.forEach((node, offset) => {
      if (node.type.name === 'paragraph' && /^--\s?$/.test(node.textContent)) at = offset;
    });
    tr.insert(at, type.create(attrs));
  }
  editor.view.dispatch(tr);
}

/**
 * Gemeinsame Erweiterungen für Verfassen und Signatur-Editor. Beide nutzen dasselbe
 * Schema, deshalb erscheint eine gespeicherte Signatur beim Verfassen unverändert.
 */
export function baseExtensions(placeholder?: string, opts: { cloudLinks?: boolean } = {}): Extensions {
  return [
    StarterKit.configure({ link: { openOnClick: false, autolink: true, defaultProtocol: 'https' } }),
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    Image.configure({ allowBase64: true, inline: false }),
    SignatureNode,
    ...(opts.cloudLinks ? [CloudLinksNode] : []),
    ...(placeholder ? [Placeholder.configure({ placeholder })] : []),
  ];
}

/** Alte Signaturen aus reinem Text (ohne Tags) in HTML mit Zeilenumbrüchen umwandeln */
export function signatureToHtml(sig: string): string {
  const s = sig.trim();
  if (!s) return '';
  if (/<[a-z][^>]*>/i.test(s)) return s;
  return s
    .split(/\r?\n\s*\r?\n/)
    .map((para) => `<p>${escapeHtml(para).replace(/\r?\n/g, '<br>')}</p>`)
    .join('');
}

export function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

export function ToolbarBtn({
  on,
  title,
  onClick,
  children,
}: {
  on?: boolean;
  title: string;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  children: React.ReactNode;
}) {
  return (
    <button type="button" className={`icon-btn${on ? ' on' : ''}`} title={title} aria-label={title} aria-pressed={on} onMouseDown={(e) => e.preventDefault()} onClick={onClick}>
      {children}
    </button>
  );
}

export function EditorToolbar({
  editor,
  onImage,
  quote = true,
  children,
}: {
  editor: Editor | null;
  onImage?: () => void;
  /** Zitat-Button anzeigen */
  quote?: boolean;
  /** zusätzliche Elemente am Ende der Leiste */
  children?: React.ReactNode;
}) {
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
      {quote && (
        <ToolbarBtn on={editor.isActive('blockquote')} title={t('compose.quote')} onClick={() => c().toggleBlockquote().run()}>
          <Quote size={16} />
        </ToolbarBtn>
      )}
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
      {onImage && (
        <ToolbarBtn title={t('compose.image')} onClick={onImage}>
          <ImagePlus size={16} />
        </ToolbarBtn>
      )}
      <ToolbarBtn title={t('compose.clearFormat')} onClick={() => c().unsetAllMarks().clearNodes().run()}>
        <RemoveFormatting size={16} />
      </ToolbarBtn>
      {children}
    </div>
  );
}

/** Bilder in Signaturen und Textbausteinen werden eingebettet und sollen klein bleiben */
const MAX_SIGNATURE_IMAGE = 200 * 1024;

/** WYSIWYG-Editor für Signaturen und Textbausteine, mit demselben Schema wie beim Verfassen */
export function HtmlEditor({ value, onChange, placeholder }: { value: string; onChange: (html: string) => void; placeholder?: string }) {
  const { t } = useTranslation();
  const [source, setSource] = useState(false);
  const imageInput = useRef<HTMLInputElement>(null);
  const editor = useEditor({
    extensions: baseExtensions(placeholder),
    content: signatureToHtml(value),
    onUpdate: ({ editor }) => onChange(editor.isEmpty ? '' : editor.getHTML()),
  });

  const insertImage = async (file: File) => {
    if (!file.type.startsWith('image/')) return;
    if (file.size > MAX_SIGNATURE_IMAGE) {
      toast(t('settings.signatureImageTooLarge', { max: MAX_SIGNATURE_IMAGE / 1024 }), { kind: 'error' });
      return;
    }
    const src = await readAsDataUrl(file);
    editor?.chain().focus().setImage({ src, alt: file.name }).run();
  };

  const toggleSource = () => {
    // Beim Zurückschalten den Quelltext übernehmen; onUpdate normalisiert ihn aufs Editor-Schema
    if (source) editor?.commands.setContent(signatureToHtml(value));
    setSource(!source);
  };

  const sourceBtn = (
    <>
      <span className="sep" />
      <ToolbarBtn on={source} title={source ? t('settings.signatureVisual') : t('settings.signatureSource')} onClick={toggleSource}>
        <Code2 size={16} />
      </ToolbarBtn>
    </>
  );

  return (
    <div className="signature-editor">
      {source ? (
        <>
          <div className="editor-toolbar" role="toolbar">
            {sourceBtn}
          </div>
          <textarea className="signature-source" rows={8} value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
        </>
      ) : (
        <>
          <EditorToolbar editor={editor} quote={false} onImage={() => imageInput.current?.click()}>
            {sourceBtn}
          </EditorToolbar>
          <div className="signature-editor-body" onClick={() => editor?.commands.focus()}>
            <EditorContent editor={editor} />
          </div>
        </>
      )}
      <input
        ref={imageInput}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void insertImage(f);
          e.target.value = '';
        }}
      />
    </div>
  );
}
