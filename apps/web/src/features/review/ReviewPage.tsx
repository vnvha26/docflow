import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import { Modal } from '../../components/Modal';
import { announceTasksChange } from '../../lib/tasks';
import { ApiError } from '../../lib/api';
import type { User } from '../../lib/api';
import { documentTypesApi } from '../../lib/document-types';
import type { DocumentTypeField, DocumentTypeInfo } from '../../lib/document-types';
import { documentsApi } from '../../lib/documents';
import type { DocumentSummary } from '../../lib/documents';
import { MAX_LINK_QUOTE, openAskChat, quoteRange } from '../../lib/qa';
import {
  REVIEW_CHANGED, actionLine, announceReviewChange, confidenceLabel, evidenceNote, formatDay, fromForm, highlight, initialPaneMode, pageLabel, reviewApi, sameForm, toForm,
} from '../../lib/review';
import type { ExtractionDetail, FormValues, ObligationPreview, ReviewItem, ReviewPaneMode } from '../../lib/review';
import { openOriginal } from '../documents/original-file';
import { MAX_HIGHLIGHT, keywordRanges, splitHighlights } from '../../lib/search';
import type { Range } from '../../lib/search';
import { OriginalViewer } from './OriginalViewer';
import '../documents/documents.css';
import './review.css';

const message = (failure: unknown, fallback: string) => (failure instanceof Error && failure.message ? failure.message : fallback);
const EXT: Record<string, string> = { 'application/pdf': 'PDF', 'text/plain': 'TXT', 'text/markdown': 'MD' };
const badge = (mimeType: string) => EXT[mimeType] ?? (mimeType.startsWith('image/') ? 'ẢNH' : mimeType.includes('word') ? 'DOCX' : 'TỆP');

interface Draft { typeCode: string; baseType: string; values: FormValues; baseline: FormValues }

function initialDraft(detail: ExtractionDetail, types: DocumentTypeInfo[]): Draft {
  const source = detail.pending ?? detail.confirmed;
  const usable = types.filter((type) => type.fields.length > 0);
  const known = (code: string | null | undefined) => (code && usable.some((type) => type.code === code) ? code : null);
  const typeCode = known(source?.typeCode) ?? known(detail.document.typeCode) ?? usable[0]?.code ?? '';
  const fields = types.find((type) => type.code === typeCode)?.fields ?? [];
  const values = toForm(fields, detail.pending ? detail.pending.fields : detail.confirmed?.confirmedFields);
  return { typeCode, baseType: typeCode, values, baseline: values };
}

function focusRanges(content: string, quote: string, words: string): Range[] {
  const found = quote ? quoteRange(content, quote) : null;
  return found ? [found] : words ? keywordRanges(content, words) : [];
}

const isDirty = (draft: Draft) => draft.typeCode !== draft.baseType || !sameForm(draft.values, draft.baseline);

export function ReviewPage({ user }: { user: User }) {
  const [params, setParams] = useSearchParams();
  const focusDoc = params.get('doc');
  const focusChunk = params.get('chunk');
  const focusWords = params.get('hl')?.slice(0, MAX_HIGHLIGHT) ?? '';
  const focusQuote = params.get('quote')?.slice(0, MAX_LINK_QUOTE * 2) ?? '';
  const [types, setTypes] = useState<DocumentTypeInfo[]>([]);
  const [filter, setFilter] = useState('');
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [listError, setListError] = useState('');
  const [detail, setDetail] = useState<ExtractionDetail | null>(null);
  const [summary, setSummary] = useState<DocumentSummary | null>(null);
  const [detailError, setDetailError] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState<'' | 'save' | 'reject' | 'run'>('');
  const [preview, setPreview] = useState<ObligationPreview[] | null>(null);
  const [disabled, setDisabled] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const [pdfPage, setPdfPage] = useState<number | null>(null);
  const [paneMode, setPaneMode] = useState<ReviewPaneMode>('original');
  const [mobilePane, setMobilePane] = useState<'form' | 'doc'>('form');
  const [discardTo, setDiscardTo] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const textPane = useRef<HTMLDivElement>(null);
  const requested = useRef(0);
  const focusChunkRef = useRef(focusChunk);
  focusChunkRef.current = focusChunk;

  const selected = focusDoc ?? items?.[0]?.documentId ?? null;
  const type = types.find((item) => item.code === draft?.typeCode) ?? null;
  const fields: DocumentTypeField[] = type?.fields ?? [];
  const source = detail?.pending ?? detail?.confirmed ?? null;
  const evidence = source && source.typeCode === draft?.typeCode ? source.evidence : {};

  const loadQueue = useCallback(async () => {
    try {
      const page = await reviewApi.queue(user.id, { typeCode: filter || undefined });
      setItems(page.items);
      setNextCursor(page.nextCursor);
      setPendingCount(page.pendingCount);
      setListError('');
    } catch (failure) {
      setListError(message(failure, 'Chưa tải được hàng chờ duyệt.'));
    }
  }, [user.id, filter]);

  async function loadMoreQueue() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await reviewApi.queue(user.id, { typeCode: filter || undefined, cursor: nextCursor });
      setItems((current) => [...(current ?? []), ...page.items.filter((item) => !current?.some((seen) => seen.metadataId === item.metadataId))]);
      setNextCursor(page.nextCursor);
      setPendingCount(page.pendingCount);
    } catch (failure) {
      setListError(message(failure, 'Chưa tải thêm được hàng chờ.'));
    } finally {
      setLoadingMore(false);
    }
  }

  const loadDetail = useCallback(async (documentId: string, keepDraft = false) => {
    const ticket = ++requested.current;
    try {
      const [next, file] = await Promise.all([reviewApi.detail(user.id, documentId), documentsApi.get(documentId).catch(() => null)]);
      if (ticket !== requested.current) return;
      setDetail(next);
      setSummary(file);
      setDetailError('');
      if (!keepDraft) {
        setDraft(null);
        setStale(false);
        setErrors({});
        setFormError('');
        setDisabled(new Set());
        setActive(null);
        setPdfPage(null);
        setPaneMode(initialPaneMode(next.document.originalAvailable, focusChunkRef.current));
        setMobilePane(focusChunkRef.current ? 'doc' : 'form');
      }
    } catch (failure) {
      if (ticket !== requested.current) return;
      setDetail(null);
      setDetailError(failure instanceof ApiError && failure.status === 404 ? 'Không tìm thấy tài liệu này (có thể đã ở thùng rác).' : message(failure, 'Chưa tải được tài liệu.'));
    }
  }, [user.id]);

  useEffect(() => {
    document.title = 'Cần duyệt | DocFlow';
  }, []);

  useEffect(() => {
    void documentTypesApi.list(user.id).then(setTypes).catch(() => setTypes([]));
  }, [user.id]);

  useEffect(() => { void loadQueue(); }, [loadQueue]);

  useEffect(() => {
    if (!selected) { setDetail(null); setDraft(null); return; }
    setDetail(null);
    setDraft(null);
    void loadDetail(selected);
  }, [selected, loadDetail]);

  useEffect(() => {
    if (!detail || !types.length) return;
    setDraft((current) => (current && detail.document.id === selected && isDirty(current) ? current : initialDraft(detail, types)));
  }, [detail, types, selected]);

  useEffect(() => {
    if (!detail?.extracting || !selected) return;
    const tick = () => {
      if (document.hidden) return;
      void loadDetail(selected, true);
      void loadQueue();
    };
    const timer = window.setInterval(tick, 3000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [detail?.extracting, selected, loadDetail, loadQueue]);

  useEffect(() => {
    if (!draft?.typeCode || !selected || !fields.length) { setPreview(null); return; }
    const { values } = fromForm(fields, draft.values);
    const timer = window.setTimeout(() => {
      reviewApi.preview(user.id, selected, draft.typeCode, values).then(setPreview).catch(() => setPreview(null));
    }, 350);
    return () => window.clearTimeout(timer);
  }, [draft?.typeCode, draft?.values, fields, selected, user.id]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const activeEvidence = active ? evidence[active] : undefined;

  useEffect(() => {
    if (paneMode !== 'text' || !activeEvidence?.chunkId) return;
    const node = textPane.current?.querySelector<HTMLElement>(`[data-chunk="${activeEvidence.chunkId}"] mark`)
      ?? textPane.current?.querySelector<HTMLElement>(`[data-chunk="${activeEvidence.chunkId}"]`);
    node?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [activeEvidence, paneMode]);

  useEffect(() => {
    if (!focusChunk || !detail || detail.document.id !== focusDoc) return;
    setPaneMode('text');
  }, [focusChunk, focusDoc, detail?.document.id]);

  useEffect(() => {
    if (paneMode !== 'text' || !focusChunk || !detail || detail.document.id !== focusDoc) return;
    const node = textPane.current?.querySelector<HTMLElement>(`[data-chunk="${CSS.escape(focusChunk)}"] mark.review-keyword`)
      ?? textPane.current?.querySelector<HTMLElement>(`[data-chunk="${CSS.escape(focusChunk)}"]`);
    node?.scrollIntoView({ block: 'center' });
  }, [focusChunk, focusDoc, detail, paneMode]);

  function choose(documentId: string, force = false) {
    if (!force && documentId !== selected && draft && isDirty(draft)) {
      setDiscardTo(documentId);
      return;
    }
    setDiscardTo(null);
    setParams({ doc: documentId });
  }

  function setValue(key: string, value: string) {
    setDraft((current) => (current ? { ...current, values: { ...current.values, [key]: value } } : current));
    setErrors((current) => { const next = { ...current }; delete next[key]; return next; });
  }

  function setType(code: string) {
    setDraft((current) => (current ? { ...current, typeCode: code } : current));
    setErrors({});
  }

  function nextAfter(documentId: string): string | null {
    if (!items) return null;
    const index = items.findIndex((item) => item.documentId === documentId);
    const rest = items.filter((item) => item.documentId !== documentId);
    return rest[Math.min(Math.max(index, 0), rest.length - 1)]?.documentId ?? null;
  }

  async function save(event?: FormEvent) {
    event?.preventDefault();
    if (!detail || !draft || !type || busy) return;
    const checked = fromForm(fields, draft.values);
    if (Object.keys(checked.errors).length) { setErrors(checked.errors); setFormError('Kiểm tra lại các ô được đánh dấu.'); return; }
    const current = detail.pending ?? detail.confirmed;
    setBusy('save'); setFormError(''); setStale(false);
    try {
      const saved = await reviewApi.confirm(user.id, detail.document.id, {
        metadataId: current?.id ?? null, expectedRevision: current?.revision ?? detail.document.revision, typeCode: draft.typeCode,
        fields: checked.values, disabledSources: [...disabled],
      });
      const reminders = saved.obligations.reduce((total, obligation) => total + obligation.actions.length, 0);
      setNotice(reminders ? `Đã lưu thông tin “${saved.document.title}” và tạo ${reminders} việc cần nhắc.` : `Đã lưu thông tin “${saved.document.title}”.`);
      announceReviewChange();
      announceTasksChange();
      const wasPending = Boolean(detail.pending);
      const next = wasPending ? nextAfter(detail.document.id) : null;
      await loadQueue();
      if (next) choose(next, true);
      else { setDetail(saved); setDraft(initialDraft(saved, types)); }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) { setStale(true); setFormError(failure.message); }
      else if (failure instanceof ApiError && Object.keys(failure.fieldErrors).length) { setErrors(failure.fieldErrors); setFormError(message(failure, 'Kiểm tra lại các ô được đánh dấu.')); }
      else setFormError(message(failure, 'Chưa lưu được. Vui lòng thử lại.'));
    } finally {
      setBusy('');
    }
  }

  async function reject() {
    if (!detail?.pending || busy) return;
    setBusy('reject'); setFormError(''); setStale(false);
    try {
      await reviewApi.reject(user.id, detail.document.id, detail.pending.id, detail.pending.revision);
      setNotice(`Đã bỏ gợi ý cho “${detail.document.title}”.`);
      announceReviewChange();
      announceTasksChange();
      const next = nextAfter(detail.document.id);
      await loadQueue();
      if (next) choose(next, true); else await loadDetail(detail.document.id);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) setStale(true);
      setFormError(message(failure, 'Chưa bỏ được gợi ý. Vui lòng thử lại.'));
    } finally {
      setBusy('');
    }
  }

  async function rerun() {
    if (!detail || !draft || busy) return;
    setBusy('run'); setFormError('');
    try {
      await reviewApi.run(user.id, detail.document.id, draft.typeCode);
      setNotice('AI đang đọc lại tài liệu theo loại bạn chọn…');
      announceReviewChange();
      announceTasksChange();
      setDraft(null);
      await loadDetail(detail.document.id);
    } catch (failure) {
      setFormError(message(failure, 'Chưa gửi được yêu cầu. Vui lòng thử lại.'));
    } finally {
      setBusy('');
    }
  }

  function shortcut(event: ReactKeyboardEvent<HTMLFormElement>) {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void save(); }
  }

  function toggle(sourceKey: string) {
    setDisabled((current) => { const next = new Set(current); if (next.has(sourceKey)) next.delete(sourceKey); else next.add(sourceKey); return next; });
  }

  async function openFile() {
    if (!summary) return;
    try { await openOriginal(summary, 'view'); } catch (failure) { setFormError(message(failure, 'Chưa mở được bản gốc.')); }
  }

  function inspectEvidence(key: string) {
    setActive(key);
    const hit = evidence[key];
    if (hit?.pageFrom) setPdfPage(hit.pageFrom);
    if (hit?.chunkId) {
      setPaneMode('text');
      setMobilePane('doc');
    }
  }

  const usableTypes = useMemo(() => types.filter((item) => item.fields.length > 0), [types]);
  const canRun = Boolean(detail && !detail.confirmed && detail.document.status === 'SUCCEEDED' && detail.chunks.length);
  const dirty = draft ? isDirty(draft) : false;
  const highlightChunk = activeEvidence?.chunkId ? activeEvidence : null;
  const showActiveObligations = Boolean(detail && detail.confirmed && !detail.pending && !dirty && detail.obligations.length > 0);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const allDone = !selected && !filter && items !== null && items.length === 0 && pendingCount === 0 && !listError;

  if (allDone) {
    return <section className="review-all-done" aria-labelledby="review-done-title">
      <header className="review-done-head">
        <span className="editorial-kicker">NGƯỜI DÙNG XÁC NHẬN</span>
        <h1 id="review-done-title">Cần duyệt</h1>
        <p>Kiểm tra lại thông tin DocFlow đọc được đối chiếu với bản gốc. Không có gì trở thành lịch nhắc cho đến khi bạn xác nhận.</p>
      </header>
      <div className="documents-empty review-done-card">
        <span><Icon name="shield" size={24} /></span>
        <strong>Không còn gì cần duyệt</strong>
        <p>Khi DocFlow phát hiện số tiền, ngày gia hạn hoặc hạn bảo hành trong tài liệu mới, thông tin sẽ chờ bạn xác nhận tại đây.</p>
        <div className="review-placeholder-actions">
          <Link to="/" className="button-secondary">Về danh sách tài liệu</Link>
          <Link to="/tasks" className="button-secondary">Xem Việc cần làm</Link>
        </div>
      </div>
      {notice && <div className="toast-stack" role="status" aria-live="polite">
        <div className="toast-card">
          <span className="toast-icon" aria-hidden="true">✓</span>
          <div className="toast-body"><p>{notice}</p></div>
          <button type="button" className="toast-close" aria-label="Đóng thông báo" onClick={() => setNotice('')}><Icon name="close" size={15} /></button>
        </div>
      </div>}
    </section>;
  }

  return <section className={`review-page${selected ? '' : ' is-empty'}`}>
    <aside className="review-list" aria-label="Tài liệu chờ duyệt">
      <div className="review-list-head">
        <h1>Cần duyệt <span className="review-count">{pendingCount}</span></h1>
        <div className="review-filter" role="group" aria-label="Lọc theo loại">
          <button type="button" className={filter === '' ? 'active' : ''} onClick={() => setFilter('')}>Tất cả</button>
          {usableTypes.map((item) => <button type="button" key={item.code} className={filter === item.code ? 'active' : ''} onClick={() => setFilter(item.code)}>{item.name}</button>)}
        </div>
      </div>
      {listError && <p className="review-error" role="alert">{listError}</p>}
      {items === null && !listError && <div className="review-skeleton" aria-hidden="true"><span /><span /><span /></div>}
      {items?.length === 0 && <div className="review-empty">
        <Icon name="check" size={22} />
        <p>{filter ? 'Không có tài liệu loại này chờ duyệt.' : 'Không còn gì cần duyệt.'}</p>
        <span>{filter ? 'Thử chuyển sang mục “Tất cả” để xem các loại khác.' : 'Thông tin AI đọc được từ hóa đơn, hợp đồng, phiếu bảo hành sẽ hiện ở đây để bạn kiểm tra.'}</span>
      </div>}
      {Boolean(items?.length) && <ul>
        {items?.map((item) => <li key={item.metadataId}>
          <button type="button" className={`review-card${item.documentId === selected ? ' selected' : ''}`} onClick={() => choose(item.documentId)} aria-current={item.documentId === selected}>
            <span className="review-card-top"><span className="file-badge">{badge(item.mimeType)}</span><strong>{item.title}</strong></span>
            <span className="review-card-type">{types.find((entry) => entry.code === item.typeCode)?.name ?? 'Chưa rõ loại'} · {confidenceLabel(item.confidence)}</span>
            {item.headline && <span className="review-card-headline">{item.headline}</span>}
            <span className="review-card-meta">{item.filled}/{item.total} trường{item.ungrounded > 0 && <em> · {item.ungrounded} cần kiểm tra</em>}</span>
          </button>
        </li>)}
      </ul>}
      {nextCursor && <button type="button" className="text-button review-more" onClick={() => void loadMoreQueue()} disabled={loadingMore}>
        {loadingMore ? 'Đang tải…' : 'Xem thêm'}
      </button>}
    </aside>

    {selected && <div className="review-mobile-switch" role="tablist" aria-label="Chuyển khung trên màn hình nhỏ">
      <button type="button" role="tab" aria-selected={mobilePane === 'form'} className={mobilePane === 'form' ? 'active' : ''} onClick={() => setMobilePane('form')}>Thông tin & nhắc hạn</button>
      <button type="button" role="tab" aria-selected={mobilePane === 'doc'} className={mobilePane === 'doc' ? 'active' : ''} onClick={() => setMobilePane('doc')}>Nội dung tài liệu</button>
    </div>}

    <div className={`review-text${selected && mobilePane !== 'doc' ? ' is-mobile-hidden' : ''}`} aria-label="Nội dung tài liệu">
      {!selected && items === null && !listError && <div className="review-skeleton tall" aria-hidden="true"><span /><span /><span /></div>}
      {!selected && items !== null && <div className="review-placeholder review-done-state">
        <span className="review-done-icon"><Icon name="check" size={26} /></span>
        <strong>{filter ? 'Không có tài liệu nào khớp bộ lọc này' : 'Mọi giấy tờ đã được duyệt xong'}</strong>
        <p>Khi bạn tải lên hóa đơn, hợp đồng hay giấy bảo hành mới, thông tin AI trích xuất sẽ xuất hiện tại đây. Bạn cũng có thể mở bất kỳ tài liệu nào và chọn “Thông tin & nhắc hạn…” để nhập hoặc chỉnh sửa lại.</p>
        <div className="review-placeholder-actions">
          {filter && <button type="button" className="button-secondary" onClick={() => setFilter('')}>Xem tất cả loại</button>}
          <Link to="/" className="button-secondary">Về danh sách tài liệu</Link>
          <Link to="/tasks" className="button-secondary">Xem Việc cần làm</Link>
        </div>
      </div>}
      {selected && detailError && <div className="review-placeholder"><p role="alert">{detailError}</p><Link to="/" className="button-secondary">Về danh sách tài liệu</Link></div>}
      {selected && !detail && !detailError && <div className="review-skeleton tall" aria-hidden="true"><span /><span /><span /><span /></div>}
      {detail && <>
        <div className="review-text-head">
          <div className="review-text-title">
            <h2 title={detail.document.title}>{detail.document.title}</h2>
            <div className="review-mode-tabs" role="tablist" aria-label="Chế độ xem tài liệu">
              <button type="button" role="tab" aria-selected={paneMode === 'original'} className={paneMode === 'original' ? 'active' : ''}
                disabled={!detail.document.originalAvailable} onClick={() => setPaneMode('original')}>Bản gốc</button>
              <button type="button" role="tab" aria-selected={paneMode === 'text'} className={paneMode === 'text' ? 'active' : ''}
                onClick={() => setPaneMode('text')}>Văn bản đã đọc</button>
            </div>
          </div>
          <div className="review-head-actions">
            {detail.document.originalAvailable && summary && <button type="button" className="button-secondary" onClick={() => void openFile()} title="Mở bản gốc ở tab mới">
              <Icon name="eye" size={15} />Tab mới
            </button>}
            <button type="button" className="button-secondary" onClick={() => openAskChat({ documentId: detail.document.id })}>
              <Icon name="chat" size={15} />Hỏi tài liệu này
            </button>
          </div>
        </div>
        <div className="review-pane-body">
          {detail.document.originalAvailable && <OriginalViewer
            userId={user.id}
            documentId={detail.document.id}
            title={detail.document.title}
            mimeType={detail.document.mimeType}
            page={pdfPage}
            hidden={paneMode !== 'original'}
            onOpenNewTab={summary ? () => void openFile() : undefined}
            onSwitchToText={() => setPaneMode('text')}
          />}
          <div className="review-chunks" ref={textPane} hidden={paneMode !== 'text'}>
            {detail.chunks.length === 0 && <p className="review-muted">Tài liệu này không có nội dung chữ đọc được. Bạn vẫn có thể nhập thông tin bằng tay ở bên phải.</p>}
            {detail.chunks.map((chunk) => {
              const [before, mark, after] = highlightChunk && highlightChunk.chunkId !== null ? highlight(chunk, highlightChunk.charStart, highlightChunk.charEnd) : [chunk.content, '', ''];
              const page = pageLabel(chunk);
              return <div className={`review-chunk${chunk.id === focusChunk ? ' is-focused' : ''}`} data-chunk={chunk.id} key={chunk.id}>
                {page && <span className="review-page-label">{page}</span>}
                {!mark && (focusQuote || focusWords) && chunk.id === focusChunk
                  ? <p>{splitHighlights(chunk.content, focusRanges(chunk.content, focusQuote, focusWords)).map((part, index) => (part.mark
                    ? <mark key={index} className="review-keyword">{part.text}</mark> : <span key={index}>{part.text}</span>))}</p>
                  : <p>{before}{mark && <mark>{mark}</mark>}{after}</p>}
              </div>;
            })}
            {detail.chunksTruncated && <p className="review-muted">Tài liệu dài — chỉ hiện phần đầu và các đoạn được trích dẫn.</p>}
          </div>
        </div>
      </>}
    </div>

    {selected && <form className={`review-form${mobilePane !== 'form' ? ' is-mobile-hidden' : ''}`} onSubmit={(event) => void save(event)} onKeyDown={shortcut} noValidate>
      {detail && draft && <>
        <div className="review-form-body">
          <div className="review-status">
            {detail.pending && <span className="pill pill-amber">Chờ duyệt · {confidenceLabel(detail.pending.confidence)}</span>}
            {!detail.pending && detail.confirmed && <span className="pill pill-green">Đã xác nhận {detail.confirmed.confirmedAt ? formatDay(detail.confirmed.confirmedAt.slice(0, 10)) : ''}</span>}
            {!detail.pending && !detail.confirmed && <span className="pill">Chưa có thông tin</span>}
            {detail.extracting && <span className="pill pill-busy">AI đang đọc…</span>}
          </div>
          <label className="review-field">
            <span>Loại tài liệu</span>
            <select value={draft.typeCode} onChange={(event) => setType(event.target.value)}>
              {usableTypes.map((item) => <option key={item.code} value={item.code}>{item.name}</option>)}
            </select>
          </label>
          {canRun && source?.typeCode !== draft.typeCode && <button type="button" className="text-button review-rerun" onClick={() => void rerun()} disabled={Boolean(busy)}>
            {busy === 'run' ? 'Đang gửi…' : 'Cho AI đọc lại theo loại này'}
          </button>}
          {fields.map((field) => {
            const value = draft.values[field.key] ?? '';
            const note = evidenceNote(evidence[field.key], value.trim() !== '');
            const error = errors[field.key];
            const id = `review-${field.key}`;
            const common = {
              id, value, 'aria-invalid': Boolean(error), 'aria-describedby': `${id}-note`,
              onFocus: () => setActive(field.key),
              onChange: (event: { target: { value: string } }) => setValue(field.key, event.target.value),
            };
            return <div className={`review-field${error ? ' invalid' : ''}${active === field.key ? ' focused' : ''}`} key={field.key}>
              <label htmlFor={id}>{field.label}</label>
              {field.kind === 'enum'
                ? <select {...common}><option value="">— Không có —</option>{field.enumValues?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
                : <input {...common} type={field.kind === 'date' ? 'date' : 'text'} inputMode={field.kind === 'money' || field.kind === 'integer' ? 'decimal' : undefined}
                  maxLength={field.kind === 'string' ? field.maxLength ?? 200 : undefined} placeholder={field.kind === 'money' ? '0' : undefined} />}
              <span id={`${id}-note`} className="review-note-wrap">
                {error ? <span className="review-note warning">{error}</span>
                  : note.tone !== 'none' && <button type="button" className={`review-note ${note.tone}`} onClick={() => inspectEvidence(field.key)} tabIndex={-1}>{note.text}</button>}
              </span>
            </div>;
          })}
          {showActiveObligations && <div className="review-preview">
            <div className="review-preview-head">
              <h3>Nhắc việc đang chạy</h3>
              <Link className="review-tasks-link" to="/tasks">Mở Việc cần làm →</Link>
            </div>
            {detail.obligations.map((item) => <div className="review-obligation" key={item.id}><span><strong>{item.title}</strong>
              {item.actions.map((action) => <small key={action.id}>{action.title} — {actionLine(action, action.nextDue ? [action.nextDue] : [])}</small>)}</span></div>)}
          </div>}
          {!showActiveObligations && preview && <div className="review-preview">
            <h3>{detail.confirmed && !detail.pending ? 'Việc cần nhắc sau khi lưu' : 'Việc cần nhắc sẽ tạo'}</h3>
            {preview.length === 0 && <p className="review-muted">Chưa có mốc nào để nhắc. Điền hạn thanh toán, ngày hết hạn hoặc ngày hết bảo hành để DocFlow nhắc bạn.</p>}
            {preview.map((item) => <label className={`review-obligation${disabled.has(item.sourceKey) ? ' off' : ''}`} key={item.sourceKey}>
              <input type="checkbox" checked={!disabled.has(item.sourceKey)} onChange={() => toggle(item.sourceKey)} />
              <span>
                <strong>{item.title}</strong>
                {item.actions.map((action) => <small key={action.kind}>{action.title} — {actionLine(action, action.nextDates)}</small>)}
              </span>
            </label>)}
          </div>}
        </div>
        <div className="review-actions">
          {formError && <p className="review-error" role="alert">{formError}{stale && <> <button type="button" className="text-button" onClick={() => void loadDetail(detail.document.id)}>Tải lại</button></>}</p>}
          <div className="review-buttons">
            {detail.pending && <button type="button" className="button-secondary" onClick={() => void reject()} disabled={Boolean(busy)}>{busy === 'reject' ? 'Đang bỏ…' : 'Không phải / Từ chối'}</button>}
            <button type="submit" className="button-primary review-save" disabled={Boolean(busy) || !type} title="Ctrl+Enter">
              {busy === 'save' ? 'Đang lưu…' : detail.confirmed && !detail.pending ? (dirty ? 'Lưu thay đổi' : 'Lưu lại') : 'Xác nhận & lưu'}
            </button>
          </div>
        </div>
      </>}
      {detail && !draft && types.length > 0 && <p className="review-muted review-preparing">Đang chuẩn bị biểu mẫu…</p>}
    </form>}

    {discardTo && <Modal kicker="CHƯA LƯU THAY ĐỔI" title="Bỏ các thay đổi đang nhập?" onClose={() => setDiscardTo(null)}>
      <div className="dialog-form">
        <p className="dialog-note">Bạn đang sửa thông tin của tài liệu này nhưng chưa lưu. Nếu chuyển sang tài liệu khác, nội dung vừa nhập sẽ bị hủy.</p>
        <div className="summary-dialog-actions dialog-actions">
          <button type="button" className="button-secondary" onClick={() => setDiscardTo(null)} autoFocus>Tiếp tục sửa</button>
          <button type="button" className="button-danger" onClick={() => choose(discardTo, true)}>Bỏ thay đổi</button>
        </div>
      </div>
    </Modal>}

    {notice && <div className="toast-stack" role="status" aria-live="polite">
      <div className="toast-card">
        <span className="toast-icon" aria-hidden="true">✓</span>
        <div className="toast-body"><p>{notice}</p></div>
        <button type="button" className="toast-close" aria-label="Đóng thông báo" onClick={() => setNotice('')}><Icon name="close" size={15} /></button>
      </div>
    </div>}
  </section>;
}

export function usePendingReviews(user: User): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    const refresh = () => { reviewApi.count(user.id).then((result) => { if (alive) setCount(result.pendingCount); }).catch(() => undefined); };
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    refresh();
    const timer = window.setInterval(visible, 60_000);
    window.addEventListener(REVIEW_CHANGED, refresh);
    document.addEventListener('visibilitychange', visible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener(REVIEW_CHANGED, refresh);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [user.id]);
  return count;
}

