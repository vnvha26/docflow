import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import { ApiError, StaleSessionError } from '../../lib/api';
import type { User } from '../../lib/api';
import { announceReviewChange } from '../../lib/review';
import { announceTasksChange } from '../../lib/tasks';
import { contentsLabel, entryTitle, kindLabels, locationLabel, remainingLabel, restoreMessage, TRASH_DAYS, trashApi } from '../../lib/trash';
import type { TrashEntry } from '../../lib/trash';
import { ConfirmDialog } from '../documents/FolderDialogs';
import '../documents/documents.css';
import './trash.css';

const dateFormat = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'medium', timeStyle: 'short' });
const failureMessage = (failure: unknown, fallback: string) => failure instanceof ApiError ? failure.message : fallback;
const icons = { DOCUMENT: 'file', FOLDER: 'folder' } as const;
const SKELETON_ROWS = [58, 44, 66];
const NOTICE_MS = 7_000;

type Confirm = { kind: 'purge'; entry: TrashEntry } | { kind: 'empty' };

export function TrashPage({ user }: { user: User }) {
  const [items, setItems] = useState<TrashEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const run = useRef(0);

  const load = useCallback(() => {
    const current = ++run.current;
    setLoading(true);
    trashApi.list().then((next) => {
      if (current === run.current) setItems(next);
    }).catch((failure: unknown) => {
      if (current === run.current && !(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa thể tải thùng rác.'));
    }).finally(() => { if (current === run.current) setLoading(false); });
  }, []);

  useEffect(() => {
    document.title = 'Thùng rác | DocFlow';
    setItems([]);
    setNotice('');
    setError('');
    load();
  }, [user.id, load]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  async function restore(entry: TrashEntry) {
    setBusy(entry.id); setError(''); setNotice('');
    try {
      const result = await trashApi.restore(entry.id, user.id);
      setNotice(restoreMessage(result));
      announceReviewChange();
      announceTasksChange();
      load();
    } catch (failure) {
      if (failure instanceof StaleSessionError) return;
      setError(failureMessage(failure, 'Chưa thể khôi phục. Vui lòng thử lại.'));
      if (failure instanceof ApiError && failure.status === 404) load();
    } finally { setBusy(null); }
  }

  async function purge(entry: TrashEntry) {
    setError(''); setNotice('');
    try {
      await trashApi.purge(entry.id, user.id);
    } catch (failure) {
      if (!(failure instanceof ApiError && failure.status === 404)) throw failure;
    }
    setNotice(`Đã xóa vĩnh viễn “${entry.name}”.`);
    announceReviewChange();
    announceTasksChange();
    load();
  }

  async function empty() {
    setError(''); setNotice('');
    await trashApi.empty(user.id);
    setNotice('Đã dọn sạch thùng rác.');
    announceReviewChange();
    announceTasksChange();
    load();
  }

  const showSkeleton = loading && !items.length && !error;

  return <>
    <section className="profile-card documents-card trash-card" aria-labelledby="trash-title">
      <div className="profile-heading">
        <div><span className="auth-kicker">THÙNG RÁC</span><h2 id="trash-title">Mục đã xóa</h2></div>
        <span className="profile-icon"><Icon name="trash" size={22} /></span>
      </div>
      <div className="trash-bar">
        <p>Mục đã xóa được giữ {TRASH_DAYS} ngày rồi tự xóa vĩnh viễn.</p>
        <button type="button" className="action-button bulk-danger" disabled={!items.length} onClick={() => setConfirm({ kind: 'empty' })}>
          <Icon name="trash" size={15} />Dọn sạch thùng rác…
        </button>
      </div>
      {error && <div className="form-alert documents-alert" role="alert"><span aria-hidden="true">!</span><p>{error}</p></div>}
      {showSkeleton && <ul className="trash-list skeleton-list" aria-hidden="true">
        {SKELETON_ROWS.map((width, index) => <li key={index} className="trash-row skeleton-row">
          <span className="skeleton-line trash-skeleton-icon" />
          <div className="trash-info">
            <span className="skeleton-line" style={{ width: `${width}%`, height: 15 }} />
            <span className="skeleton-line" style={{ width: '42%', height: 11, marginTop: 8 }} />
          </div>
          <span className="skeleton-line" style={{ width: 68, height: 30, borderRadius: 8 }} />
        </li>)}
      </ul>}
      {!loading && !items.length && !error && <div className="documents-empty">
        <span><Icon name="trash" size={26} /></span>
        <strong>Thùng rác trống</strong>
        <p>Tài liệu và thư mục bạn xóa sẽ nằm ở đây {TRASH_DAYS} ngày.</p>
        <Link className="button-secondary" to="/">Về thư viện</Link>
      </div>}
      {items.length > 0 && <ul className={`trash-list${loading ? ' is-reloading' : ''}`} aria-busy={loading}>
        {items.map((entry) => <li key={entry.id} className="trash-row">
          <span className={`trash-kind kind-${entry.kind.toLowerCase()}`}><Icon name={icons[entry.kind]} size={18} /></span>
          <div className="trash-info">
            <strong>{entryTitle(entry)}</strong>
            <p>{kindLabels[entry.kind]}{contentsLabel(entry) ? ` · ${contentsLabel(entry)}` : ''} · Vị trí cũ: {locationLabel(entry)}</p>
            <p>Xóa lúc <time dateTime={entry.deletedAt}>{dateFormat.format(new Date(entry.deletedAt))}</time> · <span className="trash-left">{remainingLabel(entry)}</span></p>
          </div>
          <div className="document-actions">
            <button type="button" className="action-button action-primary trash-action" disabled={busy !== null} onClick={() => void restore(entry)}
              title="Khôi phục" aria-label={busy === entry.id ? 'Đang khôi phục…' : `Khôi phục ${entryTitle(entry)}`}>
              {busy === entry.id ? <span className="spinner spinner-small" /> : <Icon name="restore" size={16} />}
              <span className="mobile-action-label">Khôi phục</span>
            </button>
            <button type="button" className="action-button bulk-danger trash-action" disabled={busy !== null} onClick={() => setConfirm({ kind: 'purge', entry })}
              title="Xóa vĩnh viễn…" aria-label={`Xóa vĩnh viễn ${entryTitle(entry)}`}>
              <Icon name="trash" size={16} />
              <span className="mobile-action-label">Xóa hẳn</span>
            </button>
          </div>
        </li>)}
      </ul>}
      {(loading || items.length > 0) && <div className="profile-bottom"><p role="status">{loading ? 'Đang tải thùng rác…' : `${items.length} mục`}</p></div>}
      {confirm?.kind === 'purge' && <ConfirmDialog kicker="XÓA VĨNH VIỄN" title={`Xóa vĩnh viễn ${entryTitle(confirm.entry)}?`} label="Xóa vĩnh viễn"
        onSubmit={() => purge(confirm.entry)} onClose={() => setConfirm(null)}>
        <p className="dialog-note danger"><strong>Không khôi phục được.</strong> {confirm.entry.kind === 'FOLDER'
          ? 'Thư mục cùng mọi thư mục con và tài liệu bên trong sẽ bị xóa hẳn: tệp gốc, nội dung, tóm tắt, thông tin, việc cần làm và nhắc hạn.'
          : 'Tệp gốc, nội dung, tóm tắt, thông tin, việc cần làm và nhắc hạn của tài liệu này sẽ bị xóa hẳn.'}</p>
      </ConfirmDialog>}
      {confirm?.kind === 'empty' && <ConfirmDialog kicker="DỌN SẠCH" title={`Xóa vĩnh viễn ${items.length} mục trong thùng rác?`} label="Dọn sạch thùng rác"
        onSubmit={empty} onClose={() => setConfirm(null)}>
        <p className="dialog-note danger"><strong>Không khôi phục được.</strong> Mọi tài liệu và thư mục trong thùng rác sẽ bị xóa hẳn.</p>
      </ConfirmDialog>}
    </section>

    {notice && <div className="toast-stack" role="status" aria-live="polite">
      <div className="toast-card">
        <span className="toast-icon" aria-hidden="true">✓</span>
        <div className="toast-body"><p>{notice}</p></div>
        <button type="button" className="toast-close" aria-label="Đóng thông báo" onClick={() => setNotice('')}><Icon name="close" size={15} /></button>
      </div>
    </div>}
  </>;
}
