import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import { ApiError, StaleSessionError } from '../../lib/api';
import type { User } from '../../lib/api';
import { documentTypesApi } from '../../lib/document-types';
import type { DocumentTypeInfo } from '../../lib/document-types';
import { canAskDocument, documentsApi } from '../../lib/documents';
import type { DocumentSummary } from '../../lib/documents';
import { flattenTree, foldersApi } from '../../lib/folders';
import type { Folder } from '../../lib/folders';
import {
  DRAFT_POLL_MS, MAX_PINNED, MAX_QUESTION, SUGGESTIONS, citationLink, sourcesSummary, citationPage, citationSourceLabels, draftText, errorText, isWaiting,
  matchesMention, mentionAt, mergeTurn, pinDocument, qaApi, questionError, quotaLeft, removeMention, scopeNames, scopeText, splitAnswer,
} from '../../lib/qa';
import type { Citation, Conversation, ConversationDetail, Mention, PinnedDocument, QaScope, Quota, Turn } from '../../lib/qa';
import { searchApi } from '../../lib/search';
import { ConfirmDialog } from '../documents/FolderDialogs';
import { openOriginal } from '../documents/original-file';
import '../documents/documents.css';
import './ask.css';

const SCOPES: QaScope[] = ['ALL', 'DOCUMENT', 'DOC_TYPE', 'FOLDER'];
const message = (failure: unknown, fallback: string) => (failure instanceof Error && failure.message ? failure.message : fallback);
const timeLabel = (value: string) => new Date(value).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });

interface Draft { scope: QaScope; documentId: string; docType: string; folderId: string }

export interface AskWorkspaceProps {
  user: User;
  variant: 'page' | 'popup';
  activeId: string | null;
  docParam: string | null;
  focusTick?: number;
  onSelect: (id: string | null) => void;
  onClose?: () => void;
  onNavigate?: () => void;
  onPendingChange?: (pending: boolean) => void;
}

export function AskPage({ user }: { user: User }) {
  const [params, setParams] = useSearchParams();
  const activeId = params.get('c');
  const docParam = params.get('doc');

  useEffect(() => {
    const previous = document.title;
    document.title = 'Hỏi đáp — DocFlow';
    return () => { document.title = previous; };
  }, []);

  const select = useCallback((id: string | null) => {
    const next = new URLSearchParams();
    if (id) next.set('c', id);
    setParams(next);
  }, [setParams]);

  return <section className="ask-page-wrap" aria-labelledby="ask-page-title">
    <header className="ask-page-head">
      <span className="editorial-kicker">TRỢ LÝ TÀI LIỆU</span>
      <h1 id="ask-page-title">Hỏi đáp</h1>
      <p>Câu trả lời chỉ dựa trên tài liệu của bạn, kèm trích dẫn để bạn kiểm tra lại.</p>
    </header>
    <AskWorkspace user={user} variant="page" activeId={activeId} docParam={docParam} onSelect={select} />
  </section>;
}

export function AskWorkspace({ user, variant, activeId, docParam, focusTick = 0, onSelect, onClose, onNavigate, onPendingChange }: AskWorkspaceProps) {
  const popup = variant === 'popup';
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [quota, setQuota] = useState<Quota | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [draft, setDraft] = useState<Draft>({ scope: docParam ? 'DOCUMENT' : 'ALL', documentId: docParam ?? '', docType: '', folderId: '' });
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [docCursor, setDocCursor] = useState<string | null>(null);
  const [docFilter, setDocFilter] = useState('');
  const [searchedDocs, setSearchedDocs] = useState<DocumentSummary[] | null>(null);
  const [loadingMoreDocs, setLoadingMoreDocs] = useState(false);
  const [types, setTypes] = useState<DocumentTypeInfo[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [drawer, setDrawer] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<Conversation | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [openSources, setOpenSources] = useState<ReadonlySet<string>>(() => new Set());
  const [opening, setOpening] = useState<string | null>(null);
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
  const [pinned, setPinned] = useState<PinnedDocument[]>([]);
  const [mention, setMention] = useState<Mention | null>(null);
  const [mentionFound, setMentionFound] = useState<DocumentSummary[] | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const thread = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const ticket = useRef(0);

  useEffect(() => {
    const change = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);

  const refreshList = useCallback(async () => {
    try {
      const page = await qaApi.list(user.id);
      setConversations(page.items);
      setNextCursor(page.nextCursor);
      setQuota(page.quota);
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(message(failure, 'Chưa tải được danh sách cuộc trò chuyện.'));
    }
  }, [user.id]);

  useEffect(() => { void refreshList(); }, [refreshList]);

  useEffect(() => {
    let active = true;
    documentTypesApi.list(user.id).then((list) => { if (active) setTypes(list); }).catch(() => undefined);
    foldersApi.tree().then((tree) => { if (active) setFolders(tree.folders); }).catch(() => undefined);
    documentsApi.list(undefined, { sort: 'updated', limit: 50 }).then(async (page) => {
      let items = page.items;
      if (docParam && !items.some((item) => item.id === docParam)) {
        const extra = await documentsApi.get(docParam).catch(() => null);
        if (extra) items = [extra, ...items];
      }
      if (active) {
        setDocuments(items);
        setDocCursor(page.nextCursor);
      }
    }).catch(() => undefined);
    return () => { active = false; };
  }, [user.id, docParam]);

  useEffect(() => {
    const query = docFilter.trim();
    if (!query || draft.scope !== 'DOCUMENT') {
      setSearchedDocs(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      searchApi.search(user.id, new URLSearchParams({ q: query, mode: 'keyword' }))
        .then((found) => { if (active) setSearchedDocs(found.items.map((entry) => entry.document)); })
        .catch(() => { if (active) setSearchedDocs(null); });
    }, 250);
    return () => { active = false; window.clearTimeout(timer); };
  }, [docFilter, draft.scope, user.id]);

  useEffect(() => {
    const query = mention?.query.trim() ?? '';
    if (query.length < 2) {
      setMentionFound(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      searchApi.search(user.id, new URLSearchParams({ q: query, mode: 'keyword' }))
        .then((found) => { if (active) setMentionFound(found.items.map((entry) => entry.document)); })
        .catch(() => { if (active) setMentionFound(null); });
    }, 200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [mention?.query, user.id]);

  async function loadMoreDocs() {
    if (!docCursor || loadingMoreDocs) return;
    setLoadingMoreDocs(true);
    try {
      const page = await documentsApi.list(docCursor, { sort: 'updated', limit: 50 });
      setDocuments((current) => [...current, ...page.items.filter((item) => !current.some((seen) => seen.id === item.id))]);
      setDocCursor(page.nextCursor);
    } catch {
      return;
    } finally {
      setLoadingMoreDocs(false);
    }
  }

  useEffect(() => {
    if (!activeId && docParam) setDraft((current) => ({ ...current, scope: 'DOCUMENT', documentId: docParam }));
  }, [activeId, docParam, focusTick]);

  useEffect(() => {
    if (popup && focusTick > 0) window.setTimeout(() => composer.current?.focus(), 40);
  }, [popup, focusTick]);

  useEffect(() => {
    if (!activeId) { setDetail(null); return; }
    const mine = ++ticket.current;
    setLoadingDetail(true);
    setError('');
    qaApi.detail(user.id, activeId)
      .then((next) => { if (mine === ticket.current) setDetail(next); })
      .catch((failure) => {
        if (mine !== ticket.current || failure instanceof StaleSessionError) return;
        setDetail(null);
        setError(failure instanceof ApiError && failure.status === 404 ? 'Cuộc trò chuyện này không còn nữa.' : message(failure, 'Chưa mở được cuộc trò chuyện.'));
      })
      .finally(() => { if (mine === ticket.current) setLoadingDetail(false); });
  }, [activeId, user.id]);

  const pendingTurn = detail?.turns.find((turn) => turn.status === 'PENDING') ?? null;
  const pendingId = pendingTurn?.id ?? null;
  const pendingConversationId = pendingTurn?.conversationId ?? null;

  useEffect(() => {
    onPendingChange?.(Boolean(pendingId) || conversations.some((item) => item.pending));
  }, [pendingId, conversations, onPendingChange]);

  useEffect(() => {
    if (!pendingId || !pendingConversationId || !visible) return;
    let stopped = false;
    let timer = 0;
    const poll = async () => {
      try {
        const { turn } = await qaApi.turn(user.id, pendingId);
        if (stopped) return;
        setDetail((current) => (current && current.conversation.id === pendingConversationId ? { ...current, turns: mergeTurn(current.turns, turn) } : current));
        if (turn.status === 'PENDING') {
          timer = window.setTimeout(() => void poll(), DRAFT_POLL_MS);
        } else {
          void refreshList();
        }
      } catch (failure) {
        if (stopped || failure instanceof StaleSessionError) return;
        if (failure instanceof ApiError && failure.status === 404) {
          setDetail((current) => (current?.conversation.id === pendingConversationId ? null : current));
          setError('Cuộc trò chuyện này không còn nữa.');
          void refreshList();
          return;
        }
        timer = window.setTimeout(() => void poll(), DRAFT_POLL_MS * 4);
      }
    };
    timer = window.setTimeout(() => void poll(), DRAFT_POLL_MS);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [pendingId, pendingConversationId, visible, user.id, refreshList]);

  useEffect(() => {
    const element = thread.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [detail?.turns.length, pendingTurn?.status, pendingTurn?.draft, activeId]);

  const pinsAllowed = (detail?.conversation.scope.scope ?? draft.scope) !== 'DOCUMENT';

  useEffect(() => {
    if (!pinsAllowed) { setPinned([]); setMention(null); }
  }, [pinsAllowed]);

  function open(id: string | null) {
    setDrawer(false);
    setFocused(null);
    setError('');
    setPinned([]);
    setMention(null);
    if (!id) setDraft({ scope: 'ALL', documentId: '', docType: '', folderId: '' });
    onSelect(id);
    window.setTimeout(() => composer.current?.focus(), 0);
  }

  async function ask(question: string) {
    const problem = questionError(question);
    if (problem) { setError(problem); return; }
    setSending(true);
    setError('');
    const documentIds = pinsAllowed ? pinned.map((item) => item.id) : [];
    try {
      if (detail) {
        const { turn } = await qaApi.send(user.id, detail.conversation.id, question.trim(), documentIds);
        setDetail((current) => (current ? { ...current, turns: mergeTurn(current.turns, turn) } : current));
      } else {
        const body = { question: question.trim(), scope: draft.scope,
          ...(draft.scope === 'DOCUMENT' ? { documentId: draft.documentId } : {}),
          ...(draft.scope === 'DOC_TYPE' ? { docType: draft.docType } : {}),
          ...(draft.scope === 'FOLDER' ? { folderId: draft.folderId } : {}),
          ...(documentIds.length ? { documentIds } : {}) };
        const created = await qaApi.create(user.id, body);
        ticket.current += 1;
        setDetail({ conversation: created.conversation, turns: [created.turn], truncated: false });
        onSelect(created.conversation.id);
      }
      setText('');
      setPinned([]);
      setMention(null);
      void refreshList();
    } catch (failure) {
      if (failure instanceof StaleSessionError) return;
      if (failure instanceof ApiError && Object.keys(failure.fieldErrors).length) setError(Object.values(failure.fieldErrors)[0]);
      else setError(message(failure, 'Chưa gửi được câu hỏi. Vui lòng thử lại.'));
    } finally {
      setSending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void ask(text);
  }

  function typed(value: string, caret: number) {
    setText(value);
    const next = mentionAt(value, caret);
    setMention(next);
    if (!next || next.query !== mention?.query) setMentionIndex(0);
  }

  function choose(document: DocumentSummary) {
    if (!mention) return;
    setPinned((current) => pinDocument(current, { id: document.id, title: document.title }));
    const next = removeMention(text, mention);
    setText(next);
    setMention(null);
    window.setTimeout(() => {
      const element = composer.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(next.length, next.length);
    }, 0);
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (mention && mentionOptions.length) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setMentionIndex((index) => (index + step + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.nativeEvent.isComposing) {
        event.preventDefault();
        choose(mentionOptions[Math.min(mentionIndex, mentionOptions.length - 1)]);
        return;
      }
    }
    if (mention && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setMention(null);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!blocked) void ask(text);
    }
  }

  async function retry(turn: Turn) {
    setError('');
    try {
      const { turn: next } = await qaApi.retry(user.id, turn.id);
      setDetail((current) => (current ? { ...current, turns: mergeTurn(current.turns, next) } : current));
      void refreshList();
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(message(failure, 'Chưa thử lại được.'));
    }
  }

  async function saveTitle(id: string) {
    const clean = title.trim();
    setRenaming(null);
    if (!clean) return;
    try {
      const updated = await qaApi.rename(user.id, id, clean);
      setConversations((items) => items.map((item) => (item.id === id ? updated : item)));
      setDetail((current) => (current?.conversation.id === id ? { ...current, conversation: updated } : current));
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(message(failure, 'Chưa đổi được tên.'));
    }
  }

  async function remove(conversation: Conversation) {
    await qaApi.remove(user.id, conversation.id);
    setConversations((items) => items.filter((item) => item.id !== conversation.id));
    if (activeId === conversation.id) open(null);
    void refreshList();
  }

  async function loadMore() {
    if (!nextCursor) return;
    try {
      const page = await qaApi.list(user.id, { cursor: nextCursor });
      setConversations((items) => [...items, ...page.items.filter((item) => !items.some((seen) => seen.id === item.id))]);
      setNextCursor(page.nextCursor);
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(message(failure, 'Chưa tải thêm được.'));
    }
  }

  async function viewOriginal(citation: Citation) {
    setOpening(citation.documentId);
    try {
      const document = await documentsApi.get(citation.documentId);
      if (!document.originalAvailable) throw new Error('Bản gốc của tài liệu này không còn.');
      await openOriginal(document, 'view');
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(message(failure, 'Chưa mở được bản gốc.'));
    } finally {
      setOpening(null);
    }
  }

  function toggleSources(turnId: string) {
    setOpenSources((current) => {
      const next = new Set(current);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }

  function focusCitation(turnId: string, index: number) {
    const key = `${turnId}:${index}`;
    setFocused(key);
    setOpenSources((current) => (current.has(turnId) ? current : new Set(current).add(turnId)));
    window.requestAnimationFrame(() => {
      window.document.getElementById(`cite-${variant}-${key}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  const left = quotaLeft(quota);
  const scopeMissing = !detail && ((draft.scope === 'DOCUMENT' && !draft.documentId) || (draft.scope === 'DOC_TYPE' && !draft.docType) || (draft.scope === 'FOLDER' && !draft.folderId));
  const unavailable = detail?.conversation.scope.unavailable ?? false;
  const waiting = detail ? isWaiting(detail.turns) : false;
  const blocked = sending || waiting || scopeMissing || unavailable || left === 0 || !text.trim();
  const recentForDocument = !detail && docParam ? conversations.find((item) => item.scope.documentId === docParam) : undefined;
  const folderRows = flattenTree(folders);
  const chosenDoc = draft.documentId ? documents.find((item) => item.id === draft.documentId) : undefined;
  const visibleDocs = searchedDocs
    ? (chosenDoc && !searchedDocs.some((item) => item.id === chosenDoc.id) ? [chosenDoc, ...searchedDocs] : searchedDocs)
    : documents;
  const scopeDocumentId = detail?.conversation.scope.scope === 'DOCUMENT' ? detail.conversation.scope.documentId : draft.scope === 'DOCUMENT' ? draft.documentId : null;
  const canPin = pinsAllowed && pinned.length < MAX_PINNED;
  const mentionPool = mention && canPin
    ? (mentionFound ?? documents.filter((item) => matchesMention(item.title, mention.query)))
    : [];
  const mentionOptions = mentionPool
    .filter((item) => canAskDocument(item) && item.id !== scopeDocumentId && !pinned.some((pin) => pin.id === item.id))
    .slice(0, 6);
  const fullPageUrl = activeId
    ? `/ask?c=${encodeURIComponent(activeId)}`
    : draft.scope === 'DOCUMENT' && draft.documentId ? `/ask?doc=${encodeURIComponent(draft.documentId)}` : '/ask';

  return <section className={popup ? 'ask-page is-popup' : 'ask-page'}>
    <aside className={`ask-sidebar${drawer ? ' is-open' : ''}`} aria-label="Cuộc trò chuyện">
      <div className="ask-sidebar-head">
        <button type="button" className="ask-new" onClick={() => open(null)}><Icon name="chat" size={16} />Cuộc trò chuyện mới</button>
        {popup && <button type="button" className="ask-icon-btn" onClick={() => setDrawer(false)} aria-label="Đóng lịch sử"><Icon name="close" size={16} /></button>}
      </div>
      <ol className="ask-list">
        {conversations.map((item) => <li key={item.id} className={item.id === activeId ? 'is-active' : undefined}>
          {renaming === item.id
            ? <form className="ask-rename" onSubmit={(event) => { event.preventDefault(); void saveTitle(item.id); }}>
              <input autoFocus value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} onBlur={() => void saveTitle(item.id)}
                onKeyDown={(event) => { if (event.key === 'Escape') setRenaming(null); }} aria-label="Tên cuộc trò chuyện" />
            </form>
            : <button type="button" className="ask-item" onClick={() => open(item.id)}>
              <strong>{item.title}</strong>
              <span>{item.pending && <i className="ask-dot" aria-label="Đang trả lời" />}{scopeText(item.scope)} · {timeLabel(item.updatedAt)}</span>
            </button>}
          {renaming !== item.id && <span className="ask-item-actions">
            <button type="button" className="text-button" aria-label={`Đổi tên ${item.title}`} title="Đổi tên" onClick={() => { setRenaming(item.id); setTitle(item.title); }}>Sửa</button>
            <button type="button" className="text-button danger" aria-label={`Xóa ${item.title}`} title="Xóa" onClick={() => setConfirmDelete(item)}><Icon name="trash" size={14} /></button>
          </span>}
        </li>)}
      </ol>
      {!conversations.length && <p className="ask-empty-list">Chưa có cuộc trò chuyện nào.</p>}
      {nextCursor && <button type="button" className="text-button ask-more" onClick={() => void loadMore()}>Xem thêm</button>}
      {quota && <p className={`ask-quota${left !== null && left <= 5 ? ' is-low' : ''}`}>Còn {left}/{quota.limit} lượt hỏi trong giờ này</p>}
    </aside>

    <div className="ask-main">
      <header className="ask-head">
        <button type="button" className="ask-drawer button-secondary" onClick={() => setDrawer((value) => !value)} aria-expanded={drawer} title="Lịch sử cuộc trò chuyện">
          <Icon name="summary" size={15} />{!popup && 'Lịch sử'}
        </button>
        {detail
          ? <div className="ask-title">
            {popup ? <strong title={detail.conversation.title}>{detail.conversation.title}</strong> : <h2 title={detail.conversation.title}>{detail.conversation.title}</h2>}
            <span className={`ask-scope${unavailable ? ' is-gone' : ''}`}>{scopeText(detail.conversation.scope)}{unavailable ? ' · đang ở Thùng rác' : ''}</span>
          </div>
          : <div className="ask-title">
            {popup ? <strong>Hỏi đáp tài liệu</strong> : <h2>Cuộc trò chuyện mới</h2>}
          </div>}
        {popup && <div className="ask-head-actions">
          {detail && <button type="button" className="ask-icon-btn" onClick={() => open(null)} aria-label="Cuộc trò chuyện mới" title="Cuộc trò chuyện mới"><Icon name="chat" size={16} /></button>}
          <Link className="ask-icon-btn" to={fullPageUrl} aria-label="Mở toàn trang Hỏi đáp" title="Mở toàn trang"><Icon name="expand" size={16} /></Link>
          {onClose && <button type="button" className="ask-icon-btn" onClick={onClose} aria-label="Đóng hộp thoại hỏi đáp" title="Đóng (Esc)"><Icon name="close" size={17} /></button>}
        </div>}
      </header>

      <div className="ask-thread" ref={thread} aria-live="polite">
        {!detail && !activeId && <div className="ask-start">
          <div className="ask-scopes" role="radiogroup" aria-label="Phạm vi hỏi">
            {SCOPES.map((scope) => <button key={scope} type="button" role="radio" aria-checked={draft.scope === scope}
              className={draft.scope === scope ? 'is-active' : undefined} onClick={() => setDraft({ ...draft, scope })}>{scopeNames[scope]}</button>)}
          </div>
          {draft.scope === 'DOCUMENT' && <div className="ask-pick">
            <label htmlFor={`ask-doc-${variant}`}>Tài liệu</label>
            {(documents.length > 8 || docCursor !== null || docFilter !== '') && <input type="search" className="ask-doc-search" value={docFilter}
              onChange={(event) => setDocFilter(event.target.value)} placeholder="Gõ tên tài liệu để lọc nhanh…" aria-label="Tìm tên tài liệu" />}
            <select id={`ask-doc-${variant}`} value={draft.documentId} onChange={(event) => setDraft({ ...draft, documentId: event.target.value })}>
              <option value="">{docFilter.trim() && visibleDocs.length === 0 ? 'Không tìm thấy tài liệu khớp tên' : 'Chọn tài liệu…'}</option>
              {visibleDocs.map((item) => {
                const usable = canAskDocument(item);
                return <option key={item.id} value={item.id} disabled={!usable}>{usable ? item.title : `${item.title} (chưa đọc được)`}</option>;
              })}
            </select>
            {!docFilter.trim() && docCursor && <button type="button" className="text-button ask-doc-more" onClick={() => void loadMoreDocs()} disabled={loadingMoreDocs}>
              {loadingMoreDocs ? 'Đang tải…' : 'Tải thêm danh sách tài liệu…'}
            </button>}
          </div>}
          {draft.scope === 'DOC_TYPE' && <label className="ask-pick">Loại tài liệu
            <select value={draft.docType} onChange={(event) => setDraft({ ...draft, docType: event.target.value })}>
              <option value="">Chọn loại…</option>
              {types.map((type) => <option key={type.code} value={type.code}>{type.name}</option>)}
            </select>
          </label>}
          {draft.scope === 'FOLDER' && <label className="ask-pick">Thư mục (gồm thư mục con)
            <select value={draft.folderId} onChange={(event) => setDraft({ ...draft, folderId: event.target.value })}>
              <option value="">Chọn thư mục…</option>
              {folderRows.map((row) => <option key={row.folder.id} value={row.folder.id}>{`${'  '.repeat(row.depth)}${row.folder.name}`}</option>)}
            </select>
          </label>}
          {recentForDocument && <p className="ask-recent">Bạn đã hỏi về tài liệu này: <button type="button" className="text-button" onClick={() => open(recentForDocument.id)}>mở “{recentForDocument.title}”</button></p>}
          <p className="ask-suggest-label">Gợi ý</p>
          <div className="ask-suggestions">
            {SUGGESTIONS[draft.scope].map((suggestion) => <button key={suggestion} type="button" className="ask-suggestion" disabled={scopeMissing || sending || left === 0}
              onClick={() => void ask(suggestion)}>{suggestion}</button>)}
          </div>
        </div>}

        {loadingDetail && !detail && <div className="ask-skeleton" aria-hidden="true"><span /><span /></div>}
        {detail?.truncated && <p className="ask-note">Chỉ hiển thị 100 lượt gần nhất.</p>}
        {detail?.turns.map((turn) => <TurnView key={turn.id} variant={variant} turn={turn} focused={focused} opening={opening}
          sourcesOpen={!popup || openSources.has(turn.id)} onToggleSources={() => toggleSources(turn.id)}
          onCite={(index) => focusCitation(turn.id, index)} onRetry={() => void retry(turn)} onOriginal={(citation) => void viewOriginal(citation)} onNavigate={onNavigate} />)}
      </div>

      {error && <p className="ask-error" role="alert">{error}</p>}
      {unavailable && <p className="ask-note">Tài liệu hoặc thư mục của cuộc trò chuyện này đang ở Thùng rác. Khôi phục để hỏi tiếp, hoặc mở cuộc trò chuyện mới.</p>}
      {pinsAllowed && pinned.length > 0 && <div className="ask-pins" aria-label="Tài liệu được ghim cho câu hỏi này">
        {pinned.map((item) => <span key={item.id} className="ask-pin"><Icon name="file" size={13} /><span>{item.title}</span>
          <button type="button" onClick={() => setPinned((current) => current.filter((pin) => pin.id !== item.id))} aria-label={`Bỏ ghim ${item.title}`}><Icon name="close" size={12} /></button>
        </span>)}
      </div>}
      {mention && canPin && <ul className="ask-mentions" role="listbox" id={`mentions-${variant}`} aria-label="Chọn tài liệu để ghim">
        {mentionOptions.map((item, index) => <li key={item.id} role="option" aria-selected={index === mentionIndex}>
          <button type="button" className={index === mentionIndex ? 'is-active' : undefined} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(item)}>
            <Icon name="file" size={14} /><span>{item.title}</span>
          </button>
        </li>)}
        {!mentionOptions.length && <li className="ask-mentions-empty">{mention.query.trim().length < 2 && !documents.length ? 'Gõ tên tài liệu…' : 'Không có tài liệu phù hợp.'}</li>}
      </ul>}
      <form className="ask-composer" onSubmit={submit}>
        <textarea ref={composer} value={text} rows={1} maxLength={MAX_QUESTION} placeholder={waiting ? 'Đang trả lời câu trước…' : 'Hỏi về tài liệu của bạn… (gõ @ để ghim tài liệu)'}
          onChange={(event) => typed(event.target.value, event.target.selectionStart ?? event.target.value.length)} onKeyDown={keyDown}
          onBlur={() => window.setTimeout(() => setMention(null), 120)} aria-label="Câu hỏi" disabled={unavailable}
          aria-autocomplete="list" aria-expanded={Boolean(mention && canPin)} aria-controls={mention && canPin ? `mentions-${variant}` : undefined} />
        <button type="submit" className="ask-send" disabled={blocked} aria-label="Gửi câu hỏi" title="Gửi (Enter)"><Icon name="send" size={18} /></button>
      </form>
      <p className="ask-hint">
        Enter gửi · Shift+Enter xuống dòng{canPin ? ' · @ ghim tài liệu' : ''}
        {popup && quota ? ` · Còn ${left}/${quota.limit}` : ''}
        {text.length > MAX_QUESTION - 100 ? ` · ${text.length}/${MAX_QUESTION}` : ''}
      </p>
    </div>
    {drawer && <button type="button" className="ask-backdrop" aria-label="Đóng lịch sử" onClick={() => setDrawer(false)} />}
    {confirmDelete && <ConfirmDialog kicker="XÓA CUỘC TRÒ CHUYỆN" title={`Xóa “${confirmDelete.title}”?`} label="Xóa cuộc trò chuyện" cancelLabel="Giữ lại"
      onSubmit={() => remove(confirmDelete)} onClose={() => setConfirmDelete(null)}>
      <p className="dialog-note">Các câu hỏi và câu trả lời trong cuộc trò chuyện này sẽ bị xóa vĩnh viễn.</p>
    </ConfirmDialog>}
  </section>;
}

interface TurnProps {
  variant: 'page' | 'popup';
  turn: Turn;
  focused: string | null;
  opening: string | null;
  sourcesOpen: boolean;
  onToggleSources: () => void;
  onCite: (index: number) => void;
  onRetry: () => void;
  onOriginal: (citation: Citation) => void;
  onNavigate?: () => void;
}

function TurnView({ variant, turn, focused, opening, sourcesOpen, onToggleSources, onCite, onRetry, onOriginal, onNavigate }: TurnProps) {
  const known = turn.citations.map((citation) => citation.index);
  const draft = turn.status === 'PENDING' ? draftText(turn.draft) : '';
  return <article className="ask-turn">
    <p className="ask-bubble ask-user">{turn.question}</p>
    {turn.pinnedDocuments && turn.pinnedDocuments.length > 0 && <p className="ask-pinned-note">
      Ghim: {turn.pinnedDocuments.map((item) => item.title).join(', ')}
    </p>}
    <div className={`ask-bubble ask-bot is-${turn.status.toLowerCase()}`}>
      {turn.status === 'PENDING' && !draft && <p className="ask-thinking"><span className="spinner spinner-tiny" />Đang tìm trong tài liệu và tổng hợp câu trả lời…</p>}
      {turn.status === 'PENDING' && draft && <>
        <p className="ask-answer is-draft">{draft}<span className="ask-caret" aria-hidden="true" /></p>
        <p className="ask-note">Đang soạn — trích dẫn sẽ được kiểm tra khi trả lời xong.</p>
      </>}
      {turn.status === 'ANSWERED' && turn.answer && <p className="ask-answer">
        {splitAnswer(turn.answer, known).map((part, index) => (part.kind === 'text'
          ? <span key={index}>{part.text}</span>
          : <button key={index} type="button" className="ask-cite" onClick={() => onCite(part.index)} aria-label={`Xem nguồn ${part.index}`}>{part.index}</button>))}
      </p>}
      {turn.status === 'NOT_FOUND' && <div className="ask-notfound">
        <p>{turn.answer ?? 'Không tìm thấy thông tin này trong tài liệu của bạn.'}</p>
        <p className="ask-note">Thử hỏi cách khác, mở rộng phạm vi, hoặc <Link to={`/search?q=${encodeURIComponent(turn.question.slice(0, 300))}`} onClick={onNavigate}>tìm trong Tìm kiếm</Link>.</p>
      </div>}
      {turn.status === 'FAILED' && <div className="ask-failed">
        <p>{errorText(turn.errorCode)}</p>
        <button type="button" className="button-secondary" onClick={onRetry}><Icon name="restore" size={15} />Thử lại</button>
      </div>}
      {turn.retrievalMode === 'keyword' && turn.status !== 'PENDING' && <p className="ask-note">Đang dùng tìm theo từ khóa do tìm theo ý nghĩa tạm thời chưa sẵn sàng.</p>}
      {turn.citations.length > 0 && variant === 'popup' && <button type="button" className={`ask-sources-toggle${sourcesOpen ? ' is-open' : ''}`}
        aria-expanded={sourcesOpen} aria-controls={`sources-${variant}-${turn.id}`} onClick={onToggleSources}>
        <span>{sourcesSummary(turn.citations)}</span><Icon name="chevron" size={14} />
      </button>}
      {turn.citations.length > 0 && sourcesOpen && <ol id={`sources-${variant}-${turn.id}`} className="ask-sources" aria-label="Nguồn trích dẫn">
        {turn.citations.map((citation) => {
          const key = `${turn.id}:${citation.index}`;
          const page = citationPage(citation);
          return <li key={key} id={`cite-${variant}-${key}`} className={focused === key ? 'is-focused' : undefined}>
            <span className="ask-source-index">{citation.index}</span>
            <div>
              <p className="ask-source-title"><strong>{citation.documentTitle}</strong>{page ? ` · ${page}` : ''} · {citationSourceLabels[citation.source]}</p>
              <blockquote>{citation.quote}</blockquote>
              <div className="ask-source-actions">
                <Link className="button-secondary" to={citationLink(citation)} onClick={onNavigate}><Icon name="file" size={14} />{citation.chunkId ? 'Xem đúng đoạn' : 'Xem tài liệu'}</Link>
                <button type="button" className="button-secondary" onClick={() => onOriginal(citation)} disabled={opening === citation.documentId}>
                  <Icon name="eye" size={14} />{opening === citation.documentId ? 'Đang mở…' : 'Mở bản gốc'}
                </button>
              </div>
            </div>
          </li>;
        })}
      </ol>}
    </div>
  </article>;
}
