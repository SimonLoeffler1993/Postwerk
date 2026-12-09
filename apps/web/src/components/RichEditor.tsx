import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Node, mergeAttributes, type Editor, type Extensions } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import TextAlign from '@tiptap/extension-text-align';
import Image from '@tiptap/extension-image';
import { Placeholder } from '@tiptap/extensions';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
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
import { escapeHtml } from '../lib/format';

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
 * Gemeinsame Erweiterungen für Verfassen und Signatur-Editor. Beide nutzen dasselbe
 * Schema, deshalb erscheint eine gespeicherte Signatur beim Verfassen unverändert.
 */
export function baseExtensions(placeholder?: string): Extensions {
  return [
    StarterKit.configure({ link: { openOnClick: false, autolink: true, defaultProtocol: 'https' } }),
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    Image.configure({ allowBase64: true, inline: false }),
    SignatureNode,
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
  onClick: () => void;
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
