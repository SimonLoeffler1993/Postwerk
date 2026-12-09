import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useDeleteSnippet, useSaveSnippet, useSnippets } from '../api/hooks';
import { confirmDialog, toast } from '../store/ui';
import { Spinner } from './primitives';
import { HtmlEditor } from './RichEditor';

interface Form {
  id?: string;
  name: string;
  html: string;
}

/** Einstellungen → Textbausteine */
export function SnippetsSection() {
  const { t } = useTranslation();
  const snippets = useSnippets();
  const save = useSaveSnippet();
  const remove = useDeleteSnippet();
  const [form, setForm] = useState<Form | null>(null);

  const submit = () => {
    if (!form) return;
    save.mutate(form, {
      onSuccess: () => {
        setForm(null);
        toast(t('common.saved'));
      },
      onError: (e) => toast(e.message, { kind: 'error' }),
    });
  };

  const del = async (id: string, name: string) => {
    const ok = await confirmDialog({
      title: t('common.delete'),
      message: t('snippets.deleteConfirm', { name }),
      danger: true,
      confirmLabel: t('common.delete'),
    });
    if (!ok) return;
    if (form?.id === id) setForm(null);
    remove.mutate(id, { onError: (e) => toast(e.message, { kind: 'error' }) });
  };

  const editor = form && (
    <div className="card" style={{ flexDirection: 'column', alignItems: 'stretch', marginTop: 12 }}>
      <div className="field">
        <label>{t('snippets.name')}</label>
        <input
          className="input"
          value={form.name}
          maxLength={100}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
          autoFocus
        />
      </div>
      <div className="field">
        <label>{t('snippets.text')}</label>
        {/* key: beim Wechsel des Bausteins den Editor neu aufbauen */}
        <HtmlEditor
          key={form.id ?? 'new'}
          value={form.html}
          onChange={(html) => setForm((f) => (f ? { ...f, html } : f))}
          placeholder={t('snippets.placeholder')}
        />
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn primary" onClick={submit} disabled={!form.name.trim() || save.isPending}>
          {save.isPending && <Spinner />} {t('common.save')}
        </button>
        <button className="btn" onClick={() => setForm(null)}>
          {t('common.cancel')}
        </button>
      </div>
    </div>
  );

  return (
    <>
      <h3>{t('snippets.title')}</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        {t('snippets.desc')}
      </p>
      {snippets.isLoading && <Spinner />}
      {snippets.error && <div className="alert">{snippets.error.message}</div>}
      {snippets.data && !snippets.data.length && !form && <p className="muted">{t('snippets.empty')}</p>}
      {!!snippets.data?.length && (
        <table className="simple">
          <tbody>
            {snippets.data.map((s) => (
              <tr key={s.id}>
                <td>{s.name}</td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <button
                    className="icon-btn"
                    title={t('common.edit')}
                    aria-label={t('common.edit')}
                    onClick={() => setForm({ id: s.id, name: s.name, html: s.html })}
                  >
                    <Pencil size={16} />
                  </button>
                  <button
                    className="icon-btn"
                    title={t('common.delete')}
                    aria-label={t('common.delete')}
                    onClick={() => void del(s.id, s.name)}
                  >
                    <Trash2 size={16} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {form ? (
        editor
      ) : (
        <button
          className="btn primary"
          style={{ marginTop: 12 }}
          onClick={() => setForm({ name: '', html: '' })}
        >
          <Plus size={16} /> {t('snippets.new')}
        </button>
      )}
    </>
  );
}
