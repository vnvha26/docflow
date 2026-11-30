import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { documentsApi, summaryState } from '../../lib/documents';
import type { DocumentSummary, SummaryView } from '../../lib/documents';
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
      setError(caught instanceof ApiError ? caught.message : 'Không tải được tóm tắt. Vui lòng thử lại.');
    }
  }, [document.id, userId]);

  useEffect(() => { void load(); }, [load]);

  const state = view ? summaryState(view, document) : null;
  const working = state?.kind === 'working' && !editing;
  const photo = document.problem === 'IMAGE_NO_TEXT' || Boolean(view?.details);
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(() => { void load(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [working, load]);

  async function request() {
    setRequesting(true);
    try {
      setView(await documentsApi.requestSummary(document.id, userId));
      setError(null);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Không gửi được yêu cầu tóm tắt. Vui lòng thử lại.');
    } finally {
      setRequesting(false);
    }
  }

  return <dialog ref={dialog} className="summary-dialog" aria-labelledby="summary-dialog-title" onClose={onClose}
    onClick={(event) => { if (event.target === dialog.current) dialog.current.close(); }}>
    <div className="summary-dialog-body">
      <header>
        <span className="auth-kicker">{photo ? 'MÔ TẢ ẢNH' : 'TÓM TẮT'}{editing ? ' · ĐANG SỬA' : ''}</span>
        <h2 id="summary-dialog-title">{document.title}</h2>
      </header>
      {editing && view && <SummaryEditor documentId={document.id} userId={userId} view={view} photo={photo}
        onSaved={(next) => { setView(next); setEditing(false); }} onConflict={() => { setEditing(false); void load(); }} onCancel={() => setEditing(false)} />}
      {!editing && <div aria-live="polite">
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
