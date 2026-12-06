import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/Brand';
import { ApiError, StaleSessionError } from '../../lib/api';
import { canViewOriginal, documentsApi, summaryState } from '../../lib/documents';
import type { DocumentSummary, SummaryView } from '../../lib/documents';
import { openOriginal } from './original-file';
import { SummaryEditor } from './SummaryEditor';

interface Props {
  document: DocumentSummary;
  userId: string;
  onClose: () => void;
}

const POLL_MS = 3_000;

export function SummaryDialog({ document, userId, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<SummaryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [opening, setOpening] = useState(false);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);

  const load = useCallback(async () => {
    try {
      setView(await documentsApi.summary(document.id, userId));
      setError(null);
    } catch (caught) {
      if (!(caught instanceof StaleSessionError)) {
        setError(caught instanceof ApiError ? caught.message : 'Không tải được tóm tắt. Vui lòng thử lại.');
      }
    }
  }, [document.id, userId]);

  useEffect(() => { void load(); }, [load]);

  const state = view ? summaryState(view, document) : null;
  const working = state?.kind === 'working' && !editing;
  const photo = document.problem === 'IMAGE_NO_TEXT' || Boolean(view?.details);
  const mayOpenOriginal = canViewOriginal(document);

  useEffect(() => {
    if (!working) return;
    const tick = () => { if (!window.document.hidden) void load(); };
    const timer = window.setInterval(tick, POLL_MS);
    window.document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      window.document.removeEventListener('visibilitychange', tick);
    };
  }, [working, load]);

  async function request() {
    setRequesting(true);
    try {
      setView(await documentsApi.requestSummary(document.id, userId));
      setError(null);
    } catch (caught) {
      if (!(caught instanceof StaleSessionError)) {
        setError(caught instanceof ApiError ? caught.message : 'Không gửi được yêu cầu tóm tắt. Vui lòng thử lại.');
      }
    } finally {
      setRequesting(false);
    }
  }

  async function viewFile() {
    setOpening(true);
    try {
      await openOriginal(document, 'view');
    } catch (caught) {
      if (!(caught instanceof StaleSessionError)) {
        setError(caught instanceof Error ? caught.message : 'Chưa thể mở bản gốc.');
      }
    } finally {
      setOpening(false);
    }
  }

  return <dialog ref={dialog} className="summary-dialog" aria-labelledby="summary-dialog-title" onClose={onClose}
    onClick={(event) => { if (event.target === dialog.current) dialog.current.close(); }}>
    <div className="summary-dialog-body">
      <header className="modal-header">
        <div className="modal-heading">
          <span className="auth-kicker">{photo ? 'MÔ TẢ ẢNH' : 'TÓM TẮT'}{editing ? ' · ĐANG SỬA' : ''}</span>
          <h2 id="summary-dialog-title">{document.title}</h2>
        </div>
        <button type="button" className="modal-close" aria-label="Đóng" title="Đóng" onClick={() => dialog.current?.close()}>
          <Icon name="close" size={18} />
        </button>
      </header>
      {editing && view && <SummaryEditor documentId={document.id} userId={userId} view={view} photo={photo}
        onSaved={(next) => { setView(next); setEditing(false); }} onConflict={() => { setEditing(false); void load(); }} onCancel={() => setEditing(false)} />}
      {!editing && <div className="summary-content" aria-live="polite">
        {!state && !error && <p className="summary-empty"><span className="spinner spinner-tiny" /> Đang tải…</p>}
        {state?.kind === 'ready' && <>
          <p className="summary-text">{state.text}</p>
          {state.photo && <div className="photo-details">
            {state.photo.facts.length > 0 && <dl className="photo-facts">
              {state.photo.facts.map((fact) => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
            </dl>}
            {state.photo.people && <section><h3>Con người</h3><p>{state.photo.people}</p></section>}
            {state.photo.lists.map((list) => <section key={list.label}>
              <h3>{list.label}</h3>
              <ul className="photo-chips">{list.items.map((item) => <li key={item}>{item}</li>)}</ul>
            </section>)}
          </div>}
          {state.keyPoints.length > 0 && <>
            <h3 className="summary-points-title">Điểm đáng chú ý</h3>
            <ul className="summary-points">{state.keyPoints.map((point, index) => <li key={index}>{point}</li>)}</ul>
          </>}
          {state.partial && <p className="summary-note">Tài liệu rất dài nên tóm tắt chỉ dựa trên phần đầu.</p>}
          <p className="summary-note">{view?.editedAt
            ? `Bạn đã chỉnh sửa lúc ${new Date(view.editedAt).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' })}.`
            : `${state.photo ? 'Mô tả' : 'Tóm tắt'} do AI tạo, có thể chưa chính xác; bạn có thể sửa lại.`}</p>
        </>}
        {state?.kind === 'working' && <p className="summary-empty"><span className="spinner spinner-tiny" /> {state.message}</p>}
        {state?.kind === 'missing' && <p className="summary-empty">{state.message}</p>}
        {error && <p className="summary-error" role="alert">{error}</p>}
      </div>}
      {!editing && <div className="summary-dialog-actions">
        {mayOpenOriginal && <button type="button" className="button-secondary summary-open-original" onClick={() => void viewFile()} disabled={opening}>
          <Icon name="eye" size={15} />{opening ? 'Đang mở…' : 'Mở bản gốc'}
        </button>}
        {view && state?.kind !== 'working' && <button type="button" className="button-secondary" onClick={() => setEditing(true)}>
          {state?.kind === 'ready' ? 'Sửa' : photo ? 'Tự viết mô tả' : 'Tự viết tóm tắt'}
        </button>}
        {state?.kind === 'missing' && state.canRequest
          && <button type="button" className="button-secondary" onClick={() => void request()} disabled={requesting}>
            {requesting ? 'Đang gửi…' : view?.status === 'FAILED' ? 'Thử lại' : 'Tóm tắt ngay'}
          </button>}
        <button type="button" className="button-secondary" onClick={() => dialog.current?.close()} autoFocus>Đóng</button>
      </div>}
    </div>
  </dialog>;
}
