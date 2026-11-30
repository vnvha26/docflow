import { useState } from 'react';
import { ApiError } from '../../lib/api';
import { documentsApi, SETTING_OPTIONS, summaryEdit, summaryForm, TIME_OPTIONS, WEATHER_OPTIONS } from '../../lib/documents';
import type { SummaryForm, SummaryView } from '../../lib/documents';

interface Props {
  documentId: string;
  userId: string;
  view: SummaryView;
  photo: boolean;
  onSaved: (view: SummaryView) => void;
  onConflict: () => void;
  onCancel: () => void;
}

type Errors = Partial<Record<keyof SummaryForm, string>>;

export function SummaryEditor({ documentId, userId, view, photo, onSaved, onConflict, onCancel }: Props) {
  const [form, setForm] = useState<SummaryForm>(() => summaryForm(view));
  const [errors, setErrors] = useState<Errors>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const set = <K extends keyof SummaryForm>(key: K) => (value: SummaryForm[K]) => {
    setForm((previous) => ({ ...previous, [key]: value }));
    setErrors((previous) => ({ ...previous, [key]: undefined }));
  };

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const result = summaryEdit(form, view, photo);
    if ('errors' in result) {
      setErrors(result.errors);
      return;
    }
    setSaving(true);
    setError('');
    try {
      onSaved(await documentsApi.editSummary(documentId, userId, result.edit));
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setError(caught.message);
        onConflict();
      } else if (caught instanceof ApiError) {
        setErrors(caught.fieldErrors as Errors);
        setError(caught.message);
      } else {
        setError('Không lưu được tóm tắt. Vui lòng thử lại.');
      }
    } finally {
      setSaving(false);
    }
  }

  const field = (key: keyof SummaryForm) => errors[key] && <p className="field-error" role="alert">{errors[key]}</p>;

  return <form className="summary-edit" onSubmit={(event) => void save(event)} noValidate>
    <label className="dialog-field">
      <span>{photo ? 'Mô tả ảnh' : 'Tóm tắt'}</span>
      <textarea value={form.text} onChange={(event) => set('text')(event.target.value)} rows={photo ? 3 : 6} maxLength={4_000}
        aria-invalid={!!errors.text} autoFocus disabled={saving} />
      {field('text')}
    </label>
    {!photo && <label className="dialog-field">
      <span>Điểm đáng chú ý <small>mỗi điểm một dòng, tối đa 10</small></span>
      <textarea value={form.keyPoints} onChange={(event) => set('keyPoints')(event.target.value)} rows={6} aria-invalid={!!errors.keyPoints} disabled={saving} />
      {field('keyPoints')}
    </label>}
    {photo && <div className="summary-edit-grid">
      <label className="dialog-field">
        <span>Không gian</span>
        <select value={form.setting} onChange={(event) => set('setting')(event.target.value as SummaryForm['setting'])} disabled={saving}>
          {SETTING_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="dialog-field">
        <span>Địa điểm</span>
        <input value={form.place} onChange={(event) => set('place')(event.target.value)} maxLength={120} aria-invalid={!!errors.place} disabled={saving} />
        {field('place')}
      </label>
      <label className="dialog-field">
        <span>Số người</span>
        <input value={form.peopleCount} onChange={(event) => set('peopleCount')(event.target.value)} inputMode="numeric" placeholder="Không rõ"
          aria-invalid={!!errors.peopleCount} disabled={saving} />
        {field('peopleCount')}
      </label>
      <label className="dialog-field">
        <span>Thời tiết</span>
        <select value={form.weather} onChange={(event) => set('weather')(event.target.value)} disabled={saving || form.setting === 'indoor'}>
          {WEATHER_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="dialog-field">
        <span>Thời điểm</span>
        <select value={form.timeOfDay} onChange={(event) => set('timeOfDay')(event.target.value as SummaryForm['timeOfDay'])} disabled={saving}>
          {TIME_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="dialog-field wide">
        <span>Con người</span>
        <textarea value={form.people} onChange={(event) => set('people')(event.target.value)} rows={2} maxLength={300} aria-invalid={!!errors.people} disabled={saving} />
        {field('people')}
      </label>
      <label className="dialog-field wide">
        <span>Chủ thể chính <small>ngăn cách bằng dấu phẩy, tối đa 8</small></span>
        <input value={form.mainObjects} onChange={(event) => set('mainObjects')(event.target.value)} aria-invalid={!!errors.mainObjects} disabled={saving} />
        {field('mainObjects')}
      </label>
      <label className="dialog-field wide">
        <span>Từ khóa <small>ngăn cách bằng dấu phẩy, tối đa 8</small></span>
        <input value={form.tags} onChange={(event) => set('tags')(event.target.value)} aria-invalid={!!errors.tags} disabled={saving} />
        {field('tags')}
      </label>
    </div>}
    {error && <p className="summary-error" role="alert">{error}</p>}
    <div className="summary-dialog-actions">
      <button type="button" className="button-secondary" onClick={onCancel} disabled={saving}>Hủy</button>
      <button type="submit" className="button-secondary summary-save" disabled={saving}>{saving ? 'Đang lưu…' : 'Lưu'}</button>
    </div>
  </form>;
}
