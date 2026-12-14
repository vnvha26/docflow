import { useState } from 'react';
import type { FormEvent } from 'react';
import { Modal } from '../../components/Modal';
import { ApiError, StaleSessionError } from '../../lib/api';
import type { User } from '../../lib/api';
import { formatMoneyInput, leadLabel, parseMoneyInput } from '../../lib/review';
import { KIND_LABELS, LEAD_CHOICES, MAX_LEADS, normalizeLeads, tasksApi } from '../../lib/tasks';
import type { ActionKind, TaskAction } from '../../lib/tasks';

const KINDS = Object.keys(KIND_LABELS) as ActionKind[];
const CURRENCIES = ['VND', 'USD', 'EUR'];

export function ActionEditDialog({ user, action, onClose, onSaved }: {
  user: User; action: TaskAction; onClose: () => void; onSaved: (action: TaskAction) => void;
}) {
  const [title, setTitle] = useState(action.title);
  const [kind, setKind] = useState<ActionKind>(action.kind);
  const [amount, setAmount] = useState(action.amount === null ? '' : formatMoneyInput(action.amount));
  const [currency, setCurrency] = useState(action.currency ?? 'VND');
  const [time, setTime] = useState(action.anchorTime ?? '09:00');
  const [leads, setLeads] = useState<number[]>(normalizeLeads(action.leadMinutes));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const choices = normalizeLeads([...LEAD_CHOICES, ...action.leadMinutes]);

  function toggle(lead: number) {
    setLeads((current) => current.includes(lead) ? current.filter((value) => value !== lead) : normalizeLeads([...current, lead]));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    const money = amount.trim() ? parseMoneyInput(amount) : null;
    if (!title.trim()) next.title = 'Nhập tiêu đề.';
    if (money !== null && (Number.isNaN(money) || money < 0)) next.amount = 'Số tiền không hợp lệ.';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) next.anchorTime = 'Chọn giờ nhắc.';
    if (leads.length > MAX_LEADS) next.leadMinutes = `Chọn tối đa ${MAX_LEADS} mốc nhắc.`;
    setErrors(next);
    if (Object.keys(next).length) return;
    setSaving(true); setError('');
    try {
      const saved = await tasksApi.updateAction(user.id, action.id, {
        expectedRevision: action.revision, title: title.trim(), kind, amount: money, currency: money === null ? null : currency,
        anchorTime: time === '09:00' && action.anchorTime === null ? null : time, leadMinutes: leads,
      });
      onSaved(saved);
    } catch (failure) {
      if (failure instanceof StaleSessionError) return;
      if (failure instanceof ApiError) { setErrors(failure.fieldErrors); setError(failure.message); }
      else setError('Chưa thể lưu. Vui lòng thử lại.');
    } finally { setSaving(false); }
  }

  return <Modal kicker="SỬA LỊCH NHẮC" title={action.title} onClose={onClose} locked={saving}>
    <form className="dialog-form task-edit" onSubmit={(event) => void submit(event)} noValidate>
      <label className="dialog-field">
        <span>Tiêu đề</span>
        <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} required autoFocus />
        {errors.title && <small className="field-error">{errors.title}</small>}
      </label>
      <label className="dialog-field">
        <span>Loại việc</span>
        <select value={kind} onChange={(event) => setKind(event.target.value as ActionKind)}>
          {KINDS.map((value) => <option key={value} value={value}>{KIND_LABELS[value]}</option>)}
        </select>
      </label>
      <div className="task-edit-row">
        <label className="dialog-field">
          <span>Số tiền <small>(không bắt buộc)</small></span>
          <input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" placeholder="Ví dụ: 734.500" />
          {errors.amount && <small className="field-error">{errors.amount}</small>}
        </label>
        <label className="dialog-field task-edit-currency">
          <span>Tiền tệ</span>
          <select value={currency} onChange={(event) => setCurrency(event.target.value)} disabled={!amount.trim()}>
            {[...new Set([currency, ...CURRENCIES])].map((code) => <option key={code} value={code}>{code}</option>)}
          </select>
          {errors.currency && <small className="field-error">{errors.currency}</small>}
        </label>
      </div>
      <label className="dialog-field">
        <span>Giờ nhắc</span>
        <input type="time" value={time} onChange={(event) => setTime(event.target.value)} step={60} />
        <small>Theo múi giờ của bạn ({user.timezone}).</small>
        {errors.anchorTime && <small className="field-error">{errors.anchorTime}</small>}
      </label>
      <fieldset className="dialog-field task-leads">
        <legend>Nhắc trước hạn</legend>
        <div className="task-lead-options">
          {choices.map((lead) => <label key={lead} className={`task-lead${leads.includes(lead) ? ' is-on' : ''}`}>
            <input type="checkbox" checked={leads.includes(lead)} onChange={() => toggle(lead)} disabled={!leads.includes(lead) && leads.length >= MAX_LEADS} />
            {lead === 0 ? 'Đúng ngày' : leadLabel(lead).replace(/^trước /, '')}
          </label>)}
        </div>
        <small>{leads.length ? `Đã chọn ${leads.length}/${MAX_LEADS} mốc.` : 'Không chọn mốc nào thì sẽ không gửi lời nhắc.'}</small>
        {errors.leadMinutes && <small className="field-error">{errors.leadMinutes}</small>}
      </fieldset>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="summary-dialog-actions dialog-actions">
        <button type="button" className="button-secondary" onClick={onClose} disabled={saving}>Hủy</button>
        <button type="submit" className="button-primary dialog-submit" disabled={saving}>{saving ? 'Đang lưu…' : 'Lưu lịch nhắc'}</button>
      </div>
    </form>
  </Modal>;
}
