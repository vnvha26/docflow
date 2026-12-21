import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import { Modal } from '../../components/Modal';
import { ApiError, StaleSessionError } from '../../lib/api';
import type { User } from '../../lib/api';
import { formatDay, formatMoney, recurrenceLabel } from '../../lib/review';
import { integrationsApi, shouldSuggestTelegram } from '../../lib/integrations';
import type { IntegrationsStatus } from '../../lib/integrations';
import {
  KIND_FILTERS, KIND_LABELS, SNOOZE_CHOICES, SNOOZE_MAX_DAYS, TASKS_CHANGED, TIMELINE_RANGES, WEEK_DAYS, addDays, announceTasksChange, badgeCount, dayHeading,
  defaultSnoozeInput, dueLabel, groupTimeline, groupWeek, leadsLabel, replaceTask, snoozedLabel, tasksApi, timelineQuery, todayIn, totalsLabel,
} from '../../lib/tasks';
import type { SnoozePreset, TaskAction, TaskEvent, TaskSummary, TimelineRange } from '../../lib/tasks';
import { ActionEditDialog } from './ActionEditDialog';
import '../documents/documents.css';
import './tasks.css';

type Tab = 'week' | 'timeline';
interface Notice { text: string; undo?: TaskEvent }

const NOTICE_MS = 8_000;
const failureMessage = (failure: unknown, fallback: string) => failure instanceof ApiError ? failure.message : fallback;

export function useTaskCount(user: User): { total: number; overdue: number } {
  const [count, setCount] = useState({ total: 0, overdue: 0 });
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      tasksApi.count(user.id).then((result) => { if (alive) setCount({ total: badgeCount(result), overdue: result.overdue }); }).catch(() => undefined);
    };
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    refresh();
    const timer = window.setInterval(visible, 60_000);
    window.addEventListener(TASKS_CHANGED, refresh);
    document.addEventListener('visibilitychange', visible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener(TASKS_CHANGED, refresh);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [user.id]);
  return count;
}

export function TasksPage({ user }: { user: User }) {
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'timeline' ? 'timeline' : 'week';
  const range = (TIMELINE_RANGES.find((item) => item.value === params.get('range'))?.value ?? '30') as TimelineRange;
  const filter = Math.max(0, KIND_FILTERS.findIndex((item) => item.label === params.get('kind')));
  const [items, setItems] = useState<TaskEvent[]>([]);
  const [summary, setSummary] = useState<TaskSummary | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<TaskEvent | null>(null);
  const [picking, setPicking] = useState<TaskEvent | null>(null);
  const [channels, setChannels] = useState<IntegrationsStatus | null>(null);
  const run = useRef(0);
  const today = todayIn(user.timezone);

  const query = useCallback((after?: string) => {
    if (tab === 'week') return { from: today, to: addDays(today, WEEK_DAYS), limit: 100, cursor: after };
    return { ...timelineQuery(range, KIND_FILTERS[filter].kinds, today), cursor: after };
  }, [tab, range, filter, today]);

  const load = useCallback(() => {
    const current = ++run.current;
    setLoading(true);
    tasksApi.list(user.id, query()).then((page) => {
      if (current !== run.current) return;
      setItems(page.items); setSummary(page.summary); setCursor(page.nextCursor); setError('');
    }).catch((failure: unknown) => {
      if (current === run.current && !(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa thể tải việc cần làm.'));
    }).finally(() => { if (current === run.current) setLoading(false); });
  }, [user.id, query]);

  useEffect(() => { document.title = 'Việc cần làm | DocFlow'; }, []);
  useEffect(() => {
    let alive = true;
    integrationsApi.status(user.id).then((next) => { if (alive) setChannels(next); }).catch(() => undefined);
    return () => { alive = false; };
  }, [user.id]);
  useEffect(() => { setItems([]); setCursor(null); load(); }, [load]);
  useEffect(() => {
    window.addEventListener(TASKS_CHANGED, load);
    return () => window.removeEventListener(TASKS_CHANGED, load);
  }, [load]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  async function more() {
    if (!cursor) return;
    const current = run.current;
    setLoading(true);
    try {
      const page = await tasksApi.list(user.id, query(cursor));
      if (current !== run.current) return;
      setItems((known) => [...known, ...page.items.filter((item) => !known.some((existing) => existing.id === item.id))]);
      setCursor(page.nextCursor);
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa thể tải thêm.'));
    } finally { if (current === run.current) setLoading(false); }
  }

  function setView(next: Record<string, string | null>) {
    const merged = new URLSearchParams(params);
    for (const [key, value] of Object.entries(next)) { if (value === null) merged.delete(key); else merged.set(key, value); }
    setParams(merged, { replace: true });
  }

  async function act(task: TaskEvent, work: () => Promise<TaskEvent | void>, success: (result: TaskEvent | void) => Notice | null) {
    setBusy(task.id); setError(''); setNotice(null);
    try {
      const result = await work();
      setNotice(success(result));
      announceTasksChange();
    } catch (failure) {
      if (failure instanceof StaleSessionError) return;
      setError(failureMessage(failure, 'Chưa thể cập nhật. Vui lòng thử lại.'));
      if (failure instanceof ApiError && (failure.status === 404 || failure.status === 409)) load();
    } finally { setBusy(null); }
  }

  const complete = (task: TaskEvent) => act(task, () => tasksApi.complete(user.id, task.id, task.revision),
    (result) => ({ text: `Đã xong: “${task.action.title}”.`, undo: result || undefined }));
  const skip = (task: TaskEvent) => act(task, () => tasksApi.skip(user.id, task.id, task.revision),
    (result) => ({ text: `Đã bỏ qua kỳ ${formatDay(task.dueDate)} của “${task.action.title}”.`, undo: result || undefined }));
  const reopen = (task: TaskEvent) => act(task, () => tasksApi.reopen(user.id, task.id, task.revision), () => ({ text: `Đã mở lại “${task.action.title}”.` }));
  const snooze = (task: TaskEvent, when: { preset: SnoozePreset } | { until: string }) => act(task, () => tasksApi.snooze(user.id, task.id, task.revision, when),
    (result) => {
      if (result) setItems((current) => replaceTask(current, result));
      return { text: result?.snoozedUntil ? `${snoozedLabel(result.snoozedUntil, user.timezone)}: “${task.action.title}”.` : 'Đã hoãn lời nhắc.' };
    });
  const pause = (task: TaskEvent) => act(task, () => tasksApi.updateAction(user.id, task.action.id, {
    expectedRevision: task.action.revision, status: task.action.status === 'PAUSED' ? 'ACTIVE' : 'PAUSED',
  }).then(() => undefined), () => ({ text: task.action.status === 'PAUSED' ? `Đã bật lại lịch “${task.action.title}”.` : `Đã tạm dừng nhắc “${task.action.title}”.` }));

  async function undo(task: TaskEvent) {
    setNotice(null);
    await act(task, () => tasksApi.reopen(user.id, task.id, task.revision), () => ({ text: 'Đã hoàn tác.' }));
  }

  function saved(action: TaskAction) {
    setEditing(null);
    setNotice({ text: `Đã lưu lịch nhắc “${action.title}”.` });
    announceTasksChange();
  }

  const week = useMemo(() => groupWeek(items, today), [items, today]);
  const timeline = useMemo(() => groupTimeline(items), [items]);
  const empty = !loading && !error && !items.length;

  const card = (task: TaskEvent) => <TaskCard key={task.id} task={task} today={today} user={user} busy={busy === task.id} disabled={busy !== null}
    hasChannel={summary?.hasChannel ?? false} onComplete={complete} onSkip={skip} onReopen={reopen} onSnooze={snooze}
    onPick={setPicking} onEdit={setEditing} onPause={pause} />;

  return <>
    <section className="tasks-page" aria-labelledby="tasks-title">
      <header className="tasks-head">
        <span className="editorial-kicker">LỊCH NHẮC HẠN</span>
        <h1 id="tasks-title">Việc cần làm</h1>
        <p>Mọi khoản thanh toán, gia hạn và hạn bảo hành bạn đã xác nhận, xếp theo thứ tự cần chú ý.</p>
      </header>
      {summary && <dl className="tasks-stats">
        <div className={`tasks-stat-overdue${summary.overdue ? ' is-alert' : ''}`}><dt>QUÁ HẠN</dt><dd>{summary.overdue}</dd></div>
        <div className="tasks-stat-soon"><dt>TRONG 7 NGÀY</dt><dd>{summary.dueThisWeek}</dd></div>
        <div className="tasks-stat-money"><dt>CẦN TRẢ TUẦN NÀY</dt><dd>{totalsLabel(summary.totalsByCurrency)}</dd></div>
      </dl>}
      <div className="tasks-top">
        <div className="tasks-tabs" role="tablist" aria-label="Chế độ xem">
          <button type="button" role="tab" aria-selected={tab === 'week'} className={tab === 'week' ? 'is-active' : ''} onClick={() => setView({ tab: null })}>Tuần này</button>
          <button type="button" role="tab" aria-selected={tab === 'timeline'} className={tab === 'timeline' ? 'is-active' : ''} onClick={() => setView({ tab: 'timeline' })}>Timeline</button>
        </div>
      </div>
      {summary && !summary.hasChannel && shouldSuggestTelegram(channels, summary.overdue + summary.dueThisWeek + (tab === 'timeline' && range === 'done' ? 0 : items.length)) && <p className="tasks-hint"><Icon name="bell" size={15} />Chưa có kênh nhận nhắc hạn. <Link to="/account#notifications">Liên kết Telegram để nhận nhắc hạn →</Link></p>}
      {summary && !summary.hasChannel && channels?.telegram.configured && channels.telegram.linked && <p className="tasks-hint"><Icon name="bell" size={15} />Nhắc qua Telegram đang tạm tắt. <Link to="/account#notifications">Bật lại trong Cài đặt →</Link></p>}
      {tab === 'timeline' && <div className="tasks-filters">
        <div className="tasks-range" role="group" aria-label="Khoảng thời gian">
          {TIMELINE_RANGES.map((item) => <button key={item.value} type="button" aria-pressed={range === item.value} className={range === item.value ? 'is-active' : ''}
            onClick={() => setView({ range: item.value === '30' ? null : item.value })}>{item.label}</button>)}
        </div>
        <div className="tasks-chips" role="group" aria-label="Loại việc">
          {KIND_FILTERS.map((item, index) => <button key={item.label} type="button" aria-pressed={filter === index} className={`tasks-chip${filter === index ? ' is-active' : ''}`}
            onClick={() => setView({ kind: index ? item.label : null })}>{item.label}</button>)}
        </div>
      </div>}
      {error && <div className="form-alert documents-alert" role="alert"><span aria-hidden="true">!</span><p>{error}</p></div>}
      {notice && <div className="tasks-notice" role="status"><Icon name="check" size={16} /><p>{notice.text}</p>
        {notice.undo && <button type="button" className="text-button" onClick={() => void undo(notice.undo!)} disabled={busy !== null}>Hoàn tác</button>}
      </div>}
      {loading && !items.length && !error && <div className="tasks-loading" aria-hidden="true">{[64, 48, 56].map((width, index) => <span key={index} className="skeleton-line" style={{ width: `${width}%` }} />)}</div>}
      {empty && <div className="documents-empty">
        <span><Icon name="calendar" size={26} /></span>
        <strong>{tab === 'week' ? 'Tuần này không có việc nào' : range === 'done' ? 'Chưa có việc nào đã xong' : 'Không có việc nào trong khoảng này'}</strong>
        <p>Việc cần làm được tạo khi bạn xác nhận thông tin của hóa đơn, hợp đồng hay phiếu bảo hành.</p>
        <div className="tasks-empty-actions">
          {tab === 'week' && <button type="button" className="button-secondary" onClick={() => setView({ tab: 'timeline' })}>Xem Timeline</button>}
          <Link className="button-secondary" to="/review">Mở Cần duyệt</Link>
        </div>
      </div>}
      {tab === 'week' && items.length > 0 && <div className={`tasks-groups${loading ? ' is-reloading' : ''}`}>
        {([['overdue', 'Quá hạn'], ['today', 'Hôm nay'], ['upcoming', '7 ngày tới']] as const).map(([key, label]) => week[key].length > 0 && <section key={key} className={`tasks-group group-${key}`} aria-label={label}>
          <h3>{label}<span>{week[key].length}</span></h3>
          <ul className="tasks-list">{week[key].map(card)}</ul>
        </section>)}
      </div>}
      {tab === 'timeline' && items.length > 0 && <div className={`tasks-timeline${loading ? ' is-reloading' : ''}`}>
        {timeline.map((month) => <section key={month.key} className="tasks-month" aria-label={month.label}>
          <h3>{month.label}</h3>
          {month.days.map((day) => <div key={day.date} className="tasks-day">
            <h4><time dateTime={day.date}>{dayHeading(day.date)}</time></h4>
            <ul className="tasks-list">{day.items.map(card)}</ul>
          </div>)}
        </section>)}
        {cursor && <button type="button" className="button-secondary tasks-more" onClick={() => void more()} disabled={loading}>{loading ? 'Đang tải…' : 'Xem thêm'}</button>}
      </div>}
    </section>
    {editing && <ActionEditDialog user={user} action={editing.action} onClose={() => setEditing(null)} onSaved={saved} />}
    {picking && <SnoozeDialog user={user} task={picking} onClose={() => setPicking(null)} onPick={(until) => { const task = picking; setPicking(null); void snooze(task, { until }); }} />}
  </>;
}

function TaskCard({ task, today, user, busy, disabled, hasChannel, onComplete, onSkip, onReopen, onSnooze, onPick, onEdit, onPause }: {
  task: TaskEvent; today: string; user: User; busy: boolean; disabled: boolean; hasChannel: boolean;
  onComplete: (task: TaskEvent) => void; onSkip: (task: TaskEvent) => void; onReopen: (task: TaskEvent) => void;
  onSnooze: (task: TaskEvent, when: { preset: SnoozePreset }) => void; onPick: (task: TaskEvent) => void; onEdit: (task: TaskEvent) => void; onPause: (task: TaskEvent) => void;
}) {
  const snoozeMenu = useRef<HTMLDetailsElement>(null);
  const moreMenu = useRef<HTMLDetailsElement>(null);
  const due = dueLabel(task.dueDate, today);
  const open = task.status === 'UPCOMING';
  const paused = task.action.status === 'PAUSED';
  const repeat = recurrenceLabel(task.action.recurrence);
  const close = () => { if (snoozeMenu.current) snoozeMenu.current.open = false; if (moreMenu.current) moreMenu.current.open = false; };

  useEffect(() => {
    function dismiss(event: Event) {
      for (const ref of [snoozeMenu, moreMenu]) {
        const details = ref.current;
        if (!details?.open) continue;
        if (event instanceof KeyboardEvent ? event.key === 'Escape' : !details.contains(event.target as Node)) details.open = false;
      }
    }
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', dismiss);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('keydown', dismiss);
    };
  }, []);

  return <li className={`task-card kind-${task.action.kind.toLowerCase()}${open ? '' : ' is-closed'}${paused ? ' is-paused' : ''}`}>
    <span className="task-kind">{KIND_LABELS[task.action.kind]}</span>
    <div className="task-main">
      <strong>{task.action.title}</strong>
      <p className="task-meta">
        {task.action.amount !== null && <span className="task-amount">{formatMoney(task.action.amount, task.action.currency)}</span>}
        <span>Hạn {formatDay(task.dueDate)}</span>
        {open ? <span className={`task-due tone-${due.tone}`}>{due.text}</span>
          : <span className="task-due tone-closed">{task.status === 'DONE' ? 'Đã xong' : task.status === 'SKIPPED' ? 'Đã bỏ qua' : 'Đã hủy'}</span>}
        {paused && <span className="task-due tone-paused">Đang tạm dừng</span>}
      </p>
      <p className="task-sub">
        {task.obligation.counterparty && <span>{task.obligation.counterparty}</span>}
        <Link to={`/review?doc=${encodeURIComponent(task.obligation.documentId)}`}><Icon name="file" size={13} />{task.obligation.documentTitle}</Link>
        {repeat && <span>{repeat}</span>}
        <span>{leadsLabel(task.action.leadMinutes)}{task.action.anchorTime ? ` lúc ${task.action.anchorTime}` : ''}</span>
      </p>
      {open && task.snoozedUntil && <p className="task-snoozed"><Icon name="bell" size={13} />{snoozedLabel(task.snoozedUntil, user.timezone)}</p>}
    </div>
    <div className="task-actions">
      {open ? <button type="button" className="action-button action-primary" disabled={disabled} onClick={() => onComplete(task)}>
        {busy ? <span className="spinner spinner-small" /> : <Icon name="check" size={15} />}Hoàn thành
      </button> : (task.status === 'DONE' || task.status === 'SKIPPED') && <button type="button" className="action-button" disabled={disabled} onClick={() => onReopen(task)}>
        <Icon name="restore" size={15} />Mở lại
      </button>}
      {open && !paused && <details ref={snoozeMenu} className="document-menu task-menu"
        onToggle={() => { if (snoozeMenu.current?.open && moreMenu.current) moreMenu.current.open = false; }}>
        <summary className="action-button" aria-label={`Hoãn ${task.action.title}`}>Hoãn<Icon name="chevron" size={14} /></summary>
        <div className="document-menu-body">
          {hasChannel ? <>
            {SNOOZE_CHOICES.map((choice) => <button key={choice.preset} type="button" className="text-button menu-item" disabled={disabled}
              onClick={() => { close(); onSnooze(task, { preset: choice.preset }); }}>{choice.label}</button>)}
            <button type="button" className="text-button menu-item" disabled={disabled} onClick={() => { close(); onPick(task); }}>Chọn ngày giờ…</button>
          </> : <p className="task-menu-note">Cần bật nhắc qua Telegram để hoãn lời nhắc. <Link to="/account#notifications" onClick={close}>Mở cài đặt</Link></p>}
        </div>
      </details>}
      <details ref={moreMenu} className="document-menu task-menu"
        onToggle={() => { if (moreMenu.current?.open && snoozeMenu.current) snoozeMenu.current.open = false; }}>
        <summary aria-label={`Thêm thao tác cho ${task.action.title}`}><Icon name="more" size={18} /></summary>
        <div className="document-menu-body">
          {open && <button type="button" className="text-button menu-item" disabled={disabled} onClick={() => { close(); onSkip(task); }}>Bỏ qua kỳ này</button>}
          <button type="button" className="text-button menu-item" disabled={disabled} onClick={() => { close(); onEdit(task); }}>Sửa mốc nhắc & giờ nhắc…</button>
          <button type="button" className="text-button menu-item" disabled={disabled} onClick={() => { close(); onPause(task); }}>{paused ? 'Bật lại lịch nhắc' : 'Tạm dừng lịch nhắc'}</button>
          <Link className="text-button menu-item" to={`/review?doc=${encodeURIComponent(task.obligation.documentId)}`} onClick={close}>Xem tài liệu</Link>
        </div>
      </details>
    </div>
  </li>;
}

function SnoozeDialog({ user, task, onClose, onPick }: { user: User; task: TaskEvent; onClose: () => void; onPick: (until: string) => void }) {
  const bounds = useMemo(() => defaultSnoozeInput(), []);
  const [value, setValue] = useState(bounds.value);
  const [error, setError] = useState('');
  function submit(event: FormEvent) {
    event.preventDefault();
    const at = new Date(value);
    if (!value || Number.isNaN(at.getTime())) { setError('Chọn ngày và giờ.'); return; }
    if (at.getTime() <= Date.now() + 60_000) { setError('Thời điểm hoãn phải ở tương lai.'); return; }
    if (at.getTime() > Date.now() + SNOOZE_MAX_DAYS * 86_400_000) { setError(`Chỉ hoãn được tối đa ${SNOOZE_MAX_DAYS} ngày.`); return; }
    onPick(at.toISOString());
  }
  return <Modal kicker="HOÃN NHẮC" title={task.action.title} onClose={onClose}>
    <form className="dialog-form" onSubmit={submit} noValidate>
      <label className="dialog-field">
        <span>Nhắc lại vào</span>
        <input type="datetime-local" value={value} min={bounds.min} max={bounds.max} onChange={(event) => { setValue(event.target.value); setError(''); }} autoFocus />
        <small>Giờ trên máy của bạn; tối đa {SNOOZE_MAX_DAYS} ngày tới. Múi giờ tài khoản: {user.timezone}.</small>
      </label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="summary-dialog-actions dialog-actions">
        <button type="button" className="button-secondary" onClick={onClose}>Hủy</button>
        <button type="submit" className="button-primary dialog-submit">Hoãn</button>
      </div>
    </form>
  </Modal>;
}
