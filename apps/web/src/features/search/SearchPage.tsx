import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import type { User } from '../../lib/api';
import { docTypeLabel, docTypeOptions, documentTypesApi, typeName } from '../../lib/document-types';
import type { DocumentTypeInfo } from '../../lib/document-types';
import {
  TYPE_FILTERS, canAskDocument, canSummarizeDocument, canViewOriginal, fileBadgeKind, fileBadgeText, infoLine, problemMessage, typeFilterLabels,
} from '../../lib/documents';
import type { DocumentSummary, DocumentTypeFilter } from '../../lib/documents';
import { flattenTree, foldersApi, pathLabel, UNFILED } from '../../lib/folders';
import type { Folder } from '../../lib/folders';
import {
  MAX_COUNTERPARTY, MAX_QUERY, SORTS, advancedCount, chunkLink, clearFilters, effectiveSort, filterChips, hasFilters, localToday, pageText,
  paramsFromState, presetLabels, presetRange, searchApi, sortLabels, sourceLabels, splitHighlights, stateFromParams, toRequest,
} from '../../lib/search';
import type { DatePreset, Range, SearchItem, SearchResult, SearchSort, SearchState } from '../../lib/search';
import { openAskChat } from '../../lib/qa';
import { FilterMenu } from '../documents/TypeFilterMenu';
import { OriginalPreviewModal } from '../documents/OriginalPreviewModal';
import { SummaryDialog } from '../documents/SummaryDialog';
import '../documents/documents.css';
import './search.css';

const TYPING_DELAY = 350;
const PRESETS: DatePreset[] = ['next30', 'month', 'year'];
const message = (failure: unknown, fallback: string) => (failure instanceof Error && failure.message ? failure.message : fallback);

function Marked({ text, ranges }: { text: string; ranges: readonly Range[] }) {
  return <>{splitHighlights(text, ranges).map((part, index) => (part.mark ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>))}</>;
}

type Advanced = Pick<SearchState, 'dateFrom' | 'dateTo' | 'dateScope' | 'amountMin' | 'amountMax' | 'currency' | 'counterparty' | 'fileType'>;
const advancedOf = (state: SearchState): Advanced => ({
  dateFrom: state.dateFrom, dateTo: state.dateTo, dateScope: state.dateScope, amountMin: state.amountMin, amountMax: state.amountMax,
  currency: state.currency, counterparty: state.counterparty, fileType: state.fileType,
});

const MODES: [SearchState['mode'], string, string][] = [
  ['hybrid', 'Thông minh', 'Tìm theo từ khóa và theo ý nghĩa'],
  ['keyword', 'Chỉ từ khóa', 'Chỉ tìm đúng các từ đã gõ'],
];

function matchLabel(matchedBy: SearchItem['matchedBy']): string {
  if (matchedBy.includes('keyword') && matchedBy.includes('semantic')) return 'Khớp từ khóa và ý nghĩa';
  return matchedBy.includes('keyword') ? 'Khớp từ khóa' : 'Gần nghĩa';
}

export function SearchPage({ user }: { user: User }) {
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => stateFromParams(params), [params]);
  const request = useMemo(() => toRequest(state), [state]);
  const requestKey = request.params.toString();
  const [text, setText] = useState(state.q);
  const [panel, setPanel] = useState(() => advancedCount(state) > 0 || Object.keys(request.errors).length > 0);
  const [advanced, setAdvanced] = useState<Advanced>(() => advancedOf(state));
  const [types, setTypes] = useState<DocumentTypeInfo[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const [summaryOf, setSummaryOf] = useState<DocumentSummary | null>(null);
  const [previewOf, setPreviewOf] = useState<DocumentSummary | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const ticket = useRef(0);

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    const previous = document.title;
    document.title = 'Tìm kiếm — DocFlow';
    return () => { document.title = previous; };
  }, []);
  useEffect(() => { setText(state.q); }, [state.q]);
  useEffect(() => { setAdvanced(advancedOf(state)); }, [state]);

  useEffect(() => {
    let active = true;
    documentTypesApi.list(user.id).then((list) => { if (active) setTypes(list); }).catch(() => undefined);
    foldersApi.tree().then((tree) => { if (active) setFolders(tree.folders); }).catch(() => undefined);
    return () => { active = false; };
  }, [user.id]);

  const update = useCallback((patch: Partial<SearchState>) => {
    setParams(paramsFromState({ ...stateFromParams(params), ...patch }), { replace: true });
  }, [params, setParams]);

  useEffect(() => {
    if (text.trim() === state.q) return;
    const timer = window.setTimeout(() => update({ q: text.trim() }), TYPING_DELAY);
    return () => window.clearTimeout(timer);
  }, [text, state.q, update]);

  const hasValidationErrors = Object.keys(request.errors).length > 0;

  useEffect(() => {
    if (hasValidationErrors) {
      setLoading(false);
      setPanel(true);
      return;
    }
    const mine = ++ticket.current;
    setLoading(true);
    setError('');
    searchApi.search(user.id, new URLSearchParams(requestKey))
      .then((next) => { if (mine === ticket.current) setResult(next); })
      .catch((failure) => { if (mine === ticket.current) setError(message(failure, 'Chưa tìm được lúc này. Vui lòng thử lại.')); })
      .finally(() => { if (mine === ticket.current) setLoading(false); });
  }, [requestKey, hasValidationErrors, user.id]);

  async function loadMore() {
    if (!result?.nextCursor) return;
    const mine = ticket.current;
    setMore(true);
    try {
      const next = await searchApi.search(user.id, new URLSearchParams(requestKey), result.nextCursor);
      if (mine === ticket.current) setResult({ ...next, items: [...result.items, ...next.items.filter((item) => !result.items.some((seen) => seen.document.id === item.document.id))] });
    } catch (failure) {
      setError(message(failure, 'Chưa tải thêm được kết quả.'));
    } finally {
      setMore(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    update({ q: text.trim() });
  }

  function applyAdvanced(event?: FormEvent) {
    event?.preventDefault();
    update(advanced);
  }

  function preset(kind: DatePreset) {
    const range = presetRange(kind, localToday());
    setAdvanced((current) => ({ ...current, ...range }));
    update({ ...advanced, ...range });
  }

  function resetFilters() {
    setParams(paramsFromState(clearFilters(state)), { replace: true });
  }

  const folderRows = flattenTree(folders);
  const typeOptions = docTypeOptions(types);
  const filterCount = advancedCount(state);
  const searching = state.q !== '';
  const filtered = hasFilters(state);
  const items = result?.items ?? [];
  const sort = effectiveSort(state);
  const chips = filterChips(state, {
    docType: (code) => docTypeLabel(types, code),
    folder: (id) => (id === UNFILED ? 'Chưa phân loại' : pathLabel(folders, id) || 'Thư mục'),
  });
  const fixes = result?.corrections ?? [];
  const fieldError = (key: keyof SearchState) => request.errors[key] && <small className="search-field-error" role="alert">{request.errors[key]}</small>;

  return <section className="search-page">
    <header className="search-head">
      <span className="editorial-kicker">TÌM MỌI THỨ</span>
      <h1>Tìm kiếm</h1>
      <p>Gõ có dấu hay không dấu đều được. Chế độ “Thông minh” tìm cả theo ý nghĩa, ví dụ “tiền cọc” ra cả đoạn “đặt cọc”.</p>
    </header>

    <form className="search-bar" role="search" onSubmit={submit}>
      <Icon name="search" size={18} />
      <input ref={input} type="search" value={text} maxLength={MAX_QUERY} onChange={(event) => setText(event.target.value)}
        placeholder="hoa don dien, đặt cọc thuê nhà, bảo hành…" aria-label="Từ khóa tìm kiếm" enterKeyHint="search" />
      {text && <button type="button" className="search-clear" onClick={() => { setText(''); update({ q: '' }); input.current?.focus(); }} aria-label="Xóa từ khóa"><Icon name="close" size={15} /></button>}
      {loading && <span className="spinner spinner-tiny" aria-label="Đang tìm" />}
      <div className="search-mode" role="radiogroup" aria-label="Cách tìm">
        {MODES.map(([mode, label, hint]) => <button key={mode} type="button" role="radio" aria-checked={state.mode === mode} title={hint}
          className={state.mode === mode ? 'is-active' : undefined} onClick={() => update({ mode })}>{label}</button>)}
      </div>
      <button type="submit" className="search-submit">Tìm</button>
    </form>

    <div className="search-filters">
      <button type="button" className={`search-more${panel ? ' is-open' : ''}${filterCount ? ' is-active' : ''}`} aria-expanded={panel} aria-controls="search-advanced"
        onClick={() => setPanel((open) => !open)}>
        Bộ lọc{filterCount > 0 && <span className="search-count">{filterCount}</span>}<Icon name="chevron" size={14} />
      </button>
      <FilterMenu name="Loại" icon="file" value={state.docType || undefined} options={typeOptions}
        currentLabel={docTypeLabel(types, state.docType || undefined)} onChange={(next) => update({ docType: next ?? '' })} />
      <label className={`search-folder${state.folderId ? ' is-active' : ''}`}>
        <Icon name="folder" size={14} />
        <span className="sr-only">Thư mục</span>
        <select value={state.folderId} onChange={(event) => update({ folderId: event.target.value })} aria-label="Thư mục (gồm cả thư mục con)">
          <option value="">Mọi thư mục</option>
          <option value={UNFILED}>Chưa phân loại</option>
          {folderRows.map((row) => <option key={row.folder.id} value={row.folder.id}>{`${'  '.repeat(row.depth)}${row.folder.name}`}</option>)}
        </select>
      </label>
      {filtered && <button type="button" className="text-button search-reset" onClick={resetFilters}>Bỏ lọc</button>}
      <label className="search-sort">
        <span className="sr-only">Sắp xếp</span>
        <select value={sort} onChange={(event) => update({ sort: event.target.value as SearchSort })} aria-label="Sắp xếp kết quả">
          {SORTS.filter((value) => searching || value !== 'relevance').map((value) => <option key={value} value={value}>{sortLabels[value]}</option>)}
        </select>
      </label>
    </div>

    {chips.length > 0 && <ul className="search-chips" aria-label="Bộ lọc đang bật">
      {chips.map((chip) => <li key={chip.key}>
        <span>{chip.label}</span>
        <button type="button" onClick={() => update(chip.clear)} aria-label={`Bỏ lọc ${chip.label}`}><Icon name="close" size={13} /></button>
      </li>)}
    </ul>}

    {panel && <form id="search-advanced" className="search-advanced" onSubmit={applyAdvanced} noValidate>
      <fieldset>
        <legend>Khoảng ngày</legend>
        <div className="search-presets">
          {PRESETS.map((kind) => <button key={kind} type="button" className="search-chip" onClick={() => preset(kind)}>{presetLabels[kind]}</button>)}
        </div>
        <div className="search-pair">
          <label>Từ ngày<input type="date" value={advanced.dateFrom} onChange={(event) => setAdvanced({ ...advanced, dateFrom: event.target.value })} /></label>
          <label>Đến ngày<input type="date" value={advanced.dateTo} onChange={(event) => setAdvanced({ ...advanced, dateTo: event.target.value })} /></label>
        </div>
        {fieldError('dateTo')}
        <div className="search-scope" role="radiogroup" aria-label="Loại ngày">
          {([['business', 'Ngày trên giấy tờ (hạn, hết hạn…)'], ['uploaded', 'Ngày tải lên']] as const).map(([value, label]) => <label key={value}>
            <input type="radio" name="dateScope" checked={advanced.dateScope === value} onChange={() => setAdvanced({ ...advanced, dateScope: value })} />{label}
          </label>)}
        </div>
      </fieldset>
      <fieldset>
        <legend>Số tiền</legend>
        <div className="search-pair">
          <label>Từ<input inputMode="decimal" value={advanced.amountMin} placeholder="500.000" onChange={(event) => setAdvanced({ ...advanced, amountMin: event.target.value })} /></label>
          <label>Đến<input inputMode="decimal" value={advanced.amountMax} placeholder="2.000.000" onChange={(event) => setAdvanced({ ...advanced, amountMax: event.target.value })} /></label>
        </div>
        {fieldError('amountMin')}{fieldError('amountMax')}
        <label>Tiền tệ
          <select value={advanced.currency} onChange={(event) => setAdvanced({ ...advanced, currency: event.target.value as Advanced['currency'] })}>
            <option value="">Tất cả</option><option value="VND">VND</option><option value="USD">USD</option>
          </select>
        </label>
      </fieldset>
      <fieldset>
        <legend>Khác</legend>
        <label>Bên liên quan<input value={advanced.counterparty} maxLength={MAX_COUNTERPARTY} placeholder="EVN, chủ nhà, cửa hàng…"
          onChange={(event) => setAdvanced({ ...advanced, counterparty: event.target.value })} /></label>
        <label>Định dạng
          <select value={advanced.fileType} onChange={(event) => setAdvanced({ ...advanced, fileType: event.target.value as DocumentTypeFilter | '' })}>
            <option value="">Tất cả</option>
            {TYPE_FILTERS.map((type) => <option key={type} value={type}>{typeFilterLabels[type]}</option>)}
          </select>
        </label>
      </fieldset>
      <div className="search-advanced-actions">
        <button type="submit" className="button-secondary search-apply">Áp dụng</button>
      </div>
    </form>}

    <div className="search-summary" aria-live="polite">
      {error && <p className="search-error" role="alert">{error}</p>}
      {!error && hasValidationErrors && !panel && <p className="search-error" role="alert">Kiểm tra lại các bộ lọc chưa hợp lệ trong “Bộ lọc”.</p>}
      {fixes.length > 0 && <p className="search-fixed">Đã tìm cả {fixes.map((fix, index) => <span key={fix.from}>{index > 0 && ', '}<strong>{fix.to}</strong> (thay cho “{fix.from}”)</span>)}.</p>}
      {result?.semanticDegraded && <p className="search-degraded">Tìm theo ý nghĩa tạm thời chưa sẵn sàng — đang hiển thị kết quả theo từ khóa.</p>}
      {!error && result && <div className="search-results-bar">
        <strong>{searching ? `Kết quả cho “${state.q}”` : filtered ? 'Kết quả lọc' : sort === 'newest' ? 'Tài liệu mới tải lên' : `Mọi tài liệu · ${sortLabels[sort]}`}</strong>
        <span>{result.totalHint ?? items.length}</span>
      </div>}
    </div>

    {loading && !result && !error && <div className="search-skeleton" aria-hidden="true"><span /><span /><span /></div>}
    {!error && !loading && result && !items.length && <div className="documents-empty search-empty">
      <strong>Không có kết quả phù hợp</strong>
      <p>{searching || filtered ? 'Thử gõ ít từ hơn, bỏ bớt bộ lọc hoặc chuyển sang chế độ Thông minh để tìm theo ý nghĩa.' : 'Tải lên tài liệu đầu tiên để tìm kiếm nhanh theo nội dung, mã số và ý nghĩa.'}</p>
    </div>}
    {items.length > 0 && <ol className="search-results">
      {items.map((item) => <SearchCard key={item.document.id} item={item} query={state.q} fixes={fixes} types={types} folders={folders}
        onOpen={() => setPreviewOf(item.document)} onSummary={() => setSummaryOf(item.document)}
        onFilterFolder={(folderId) => update({ folderId })} />)}
    </ol>}
    {result?.nextCursor && <button type="button" className="button-secondary search-load" onClick={() => void loadMore()} disabled={more}>
      {more ? 'Đang tải…' : 'Xem thêm kết quả'}
    </button>}
    {previewOf && <OriginalPreviewModal key={previewOf.id} document={previewOf} userId={user.id} onSummary={() => setSummaryOf(previewOf)} onClose={() => setPreviewOf(null)} />}
    {summaryOf && <SummaryDialog key={summaryOf.id} document={summaryOf} userId={user.id} onClose={() => setSummaryOf(null)} />}
  </section>;
}

interface CardProps {
  item: SearchItem;
  query: string;
  fixes: readonly { from: string; to: string }[];
  types: readonly DocumentTypeInfo[];
  folders: readonly Folder[];
  onOpen: () => void;
  onSummary: () => void;
  onFilterFolder: (folderId: string) => void;
}

function SearchCard({ item, query, fixes, types, folders, onOpen, onSummary, onFilterFolder }: CardProps) {
  const { document, match } = item;
  const folder = document.folderId ? pathLabel([...folders], document.folderId) : '';
  const viewable = canViewOriginal(document);
  const maySummarize = canSummarizeDocument(document);
  const mayAsk = canAskDocument(document);
  const problem = problemMessage(document);
  const page = match ? pageText(match) : null;
  return <li className="search-card">
    <button type="button" className={`document-type type-${fileBadgeKind(document)}`} onClick={onOpen} disabled={!viewable} tabIndex={-1}
      aria-label={`Xem ${document.title}`}>{fileBadgeText(document)}</button>
    <div className="search-card-body">
      <div className="search-card-title">
        {viewable
          ? <button type="button" className="search-title file-open" onClick={onOpen} title="Bấm để xem nhanh bản gốc">
            <Marked text={document.title} ranges={item.titleHighlights} />
          </button>
          : <strong className="search-title"><Marked text={document.title} ranges={item.titleHighlights} /></strong>}
        {item.matchedBy.length > 0 && <span className={`search-badge${item.matchedBy.includes('keyword') ? '' : ' is-semantic'}`}>{matchLabel(item.matchedBy)}</span>}
      </div>
      <p className="search-meta">
        {infoLine(document, typeName(types, document.typeCode))}
        {document.extractedHeadline && document.extractionStatus === 'CONFIRMED' && <span className="extraction-headline"> · {document.extractedHeadline}</span>}
        {document.extractionStatus === 'PENDING' && <> <Link className="extraction-pill" to={`/review?doc=${document.id}`}>Chờ duyệt</Link></>}
      </p>
      {folder && document.folderId && <button type="button" className="document-folder search-folder-chip" onClick={() => onFilterFolder(document.folderId!)}
        title="Lọc kết quả trong thư mục này"><Icon name="folder" size={13} />{folder}</button>}
      {problem && <p className="document-problem">{problem}</p>}
      {match && <blockquote className="search-snippet">
        <span className="search-source">{sourceLabels[match.source]}{page ? ` · ${page}` : ''}</span>
        <Marked text={match.snippet} ranges={match.highlights} />
      </blockquote>}
      <div className="search-actions">
        {viewable && <button type="button" className="button-secondary" onClick={onOpen}><Icon name="eye" size={15} />Xem bản gốc</button>}
        <button type="button" className="button-secondary" onClick={onSummary} disabled={!maySummarize}
          title={maySummarize ? undefined : 'Tệp chưa đọc được nội dung chữ để tóm tắt'}>
          <Icon name="summary" size={15} />Xem tóm tắt
        </button>
        <button type="button" className="button-secondary" onClick={() => openAskChat({ documentId: document.id })} disabled={!mayAsk}
          title={mayAsk ? undefined : 'Tệp chưa đọc được nội dung chữ để hỏi đáp'}>
          <Icon name="chat" size={15} />Hỏi tài liệu này
        </button>
        {match?.chunkId
          ? <Link className="button-secondary" to={chunkLink(document.id, match.chunkId, query, fixes)}><Icon name="file" size={15} />Xem đúng đoạn</Link>
          : <Link className="button-secondary" to={`/review?doc=${document.id}`}><Icon name="file" size={15} />Thông tin & nhắc hạn</Link>}
      </div>
    </div>
  </li>;
}
