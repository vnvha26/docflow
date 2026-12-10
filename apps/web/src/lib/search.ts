import { authClient } from './api.ts';
import type { DocumentSummary, DocumentTypeFilter } from './documents.ts';
import { TYPE_FILTERS, typeFilterLabels } from './documents.ts';
import { parseMoneyInput } from './review.ts';

export type Range = [number, number];
export type MatchSource = 'chunk' | 'summary' | 'fields';
export type SearchMode = 'hybrid' | 'keyword';
export type DateScope = 'business' | 'uploaded';
export type Currency = 'VND' | 'USD';
export type DatePreset = 'next30' | 'month' | 'year';
export type SearchSort = 'relevance' | 'newest' | 'oldest' | 'amountDesc' | 'amountAsc';
export const SORTS: SearchSort[] = ['relevance', 'newest', 'oldest', 'amountDesc', 'amountAsc'];

export interface SearchMatch {
  source: MatchSource;
  chunkId: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  snippet: string;
  highlights: Range[];
}

export interface SearchItem {
  document: DocumentSummary;
  score: number | null;
  matchedBy: ('keyword' | 'semantic')[];
  titleHighlights: Range[];
  match: SearchMatch | null;
}

export interface SearchResult {
  mode: SearchMode;
  sort?: SearchSort;
  corrections?: { from: string; to: string }[];
  semanticDegraded: boolean;
  totalHint: number | null;
  items: SearchItem[];
  nextCursor: string | null;
}

export interface SearchState {
  q: string;
  mode: SearchMode;
  sort: SearchSort | '';
  docType: string;
  fileType: DocumentTypeFilter | '';
  folderId: string;
  dateFrom: string;
  dateTo: string;
  dateScope: DateScope;
  amountMin: string;
  amountMax: string;
  currency: Currency | '';
  counterparty: string;
}

export const EMPTY_SEARCH: SearchState = {
  q: '', mode: 'hybrid', sort: '', docType: '', fileType: '', folderId: '', dateFrom: '', dateTo: '', dateScope: 'business',
  amountMin: '', amountMax: '', currency: '', counterparty: '',
};

export const MAX_QUERY = 300;
export const MAX_COUNTERPARTY = 120;
const FOLDER_ID = /^(none|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const ADVANCED: (keyof SearchState)[] = ['dateFrom', 'dateTo', 'amountMin', 'amountMax', 'currency', 'counterparty', 'fileType'];

function isCalendarDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2200) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export const presetLabels: Record<DatePreset, string> = { next30: '30 ngày tới', month: 'Tháng này', year: 'Năm nay' };
export const sortLabels: Record<SearchSort, string> = {
  relevance: 'Liên quan nhất', newest: 'Mới nhất', oldest: 'Cũ nhất', amountDesc: 'Số tiền cao nhất', amountAsc: 'Số tiền thấp nhất',
};

export const effectiveSort = (state: Pick<SearchState, 'q' | 'sort'>): SearchSort =>
  state.sort && !(state.sort === 'relevance' && !state.q.trim()) ? state.sort : state.q.trim() ? 'relevance' : 'newest';

export const sourceLabels: Record<MatchSource, string> = { chunk: 'Nội dung', summary: 'Tóm tắt', fields: 'Thông tin đã xác nhận' };

export function stateFromParams(params: URLSearchParams): SearchState {
  const pick = (key: string) => params.get(key)?.trim() ?? '';
  const fileType = pick('fileType');
  const currency = pick('currency');
  return {
    q: pick('q').slice(0, MAX_QUERY),
    mode: pick('mode') === 'keyword' ? 'keyword' : 'hybrid',
    sort: (SORTS as string[]).includes(pick('sort')) ? pick('sort') as SearchSort : '',
    docType: /^[A-Z][A-Z0-9_]{1,63}$/.test(pick('docType')) ? pick('docType') : '',
    fileType: (TYPE_FILTERS as string[]).includes(fileType) ? fileType as DocumentTypeFilter : '',
    folderId: FOLDER_ID.test(pick('folderId')) ? pick('folderId') : '',
    dateFrom: isCalendarDay(pick('dateFrom')) ? pick('dateFrom') : '',
    dateTo: isCalendarDay(pick('dateTo')) ? pick('dateTo') : '',
    dateScope: pick('dateScope') === 'uploaded' ? 'uploaded' : 'business',
    amountMin: pick('amountMin'),
    amountMax: pick('amountMax'),
    currency: currency === 'VND' || currency === 'USD' ? currency : '',
    counterparty: pick('counterparty').slice(0, MAX_COUNTERPARTY),
  };
}

export function paramsFromState(state: SearchState): URLSearchParams {
  const params = new URLSearchParams();
  const put = (key: string, value: string) => { if (value.trim()) params.set(key, value.trim()); };
  put('q', state.q);
  if (state.mode === 'keyword') params.set('mode', 'keyword');
  if (state.sort && state.sort !== (state.q.trim() ? 'relevance' : 'newest')) params.set('sort', state.sort);
  put('docType', state.docType);
  put('fileType', state.fileType);
  put('folderId', state.folderId);
  put('dateFrom', state.dateFrom);
  put('dateTo', state.dateTo);
  if ((state.dateFrom || state.dateTo) && state.dateScope === 'uploaded') params.set('dateScope', 'uploaded');
  put('amountMin', state.amountMin);
  put('amountMax', state.amountMax);
  put('currency', state.currency);
  put('counterparty', state.counterparty);
  return params;
}

export interface SearchRequest { params: URLSearchParams; errors: Partial<Record<keyof SearchState, string>> }

export function toRequest(state: SearchState): SearchRequest {
  const errors: SearchRequest['errors'] = {};
  const params = paramsFromState(state);
  for (const key of ['amountMin', 'amountMax'] as const) {
    if (!state[key].trim()) continue;
    const amount = parseMoneyInput(state[key]);
    if (amount === null || Number.isNaN(amount)) errors[key] = 'Số tiền không hợp lệ.';
    else if (amount < 0) errors[key] = 'Số tiền không được âm.';
    else params.set(key, String(amount));
  }
  const low = params.get('amountMin');
  const high = params.get('amountMax');
  if (low !== null && high !== null && Number(low) > Number(high)) errors.amountMax = 'Phải lớn hơn hoặc bằng số tiền tối thiểu.';
  if (state.dateFrom && state.dateTo && state.dateFrom > state.dateTo) errors.dateTo = 'Phải sau hoặc bằng ngày bắt đầu.';
  return { params, errors };
}

export function advancedCount(state: SearchState): number {
  return ADVANCED.filter((key) => String(state[key]).trim() !== '').length;
}

export const hasFilters = (state: SearchState) => advancedCount(state) > 0 || state.docType !== '' || state.folderId !== '';

export const clearFilters = (state: SearchState): SearchState => ({ ...EMPTY_SEARCH, q: state.q, mode: state.mode, sort: state.sort });

export interface FilterChip { key: string; label: string; clear: Partial<SearchState> }

const day = (value: string) => value.split('-').reverse().join('/');

function amountText(value: string): string {
  const amount = parseMoneyInput(value);
  return amount === null || Number.isNaN(amount) ? value.trim() : amount.toLocaleString('vi-VN');
}

export function filterChips(state: SearchState, names: { docType: (code: string) => string; folder: (id: string) => string }, today = localToday()): FilterChip[] {
  const chips: FilterChip[] = [];
  if (state.docType) chips.push({ key: 'docType', label: names.docType(state.docType), clear: { docType: '' } });
  if (state.folderId) chips.push({ key: 'folderId', label: names.folder(state.folderId), clear: { folderId: '' } });
  if (state.dateFrom || state.dateTo) {
    const preset = (['next30', 'month', 'year'] as DatePreset[]).find((kind) => {
      const range = presetRange(kind, today);
      return range.dateFrom === state.dateFrom && range.dateTo === state.dateTo;
    });
    const range = preset ? presetLabels[preset]
      : state.dateFrom && state.dateTo ? `${day(state.dateFrom)} – ${day(state.dateTo)}`
        : state.dateFrom ? `Từ ${day(state.dateFrom)}` : `Đến ${day(state.dateTo)}`;
    chips.push({ key: 'date', label: state.dateScope === 'uploaded' ? `Tải lên: ${range}` : range, clear: { dateFrom: '', dateTo: '', dateScope: 'business' } });
  }
  if (state.amountMin.trim() || state.amountMax.trim()) {
    const unit = state.currency === 'USD' ? ' USD' : state.currency === 'VND' ? ' đ' : '';
    const label = state.amountMin.trim() && state.amountMax.trim() ? `${amountText(state.amountMin)} – ${amountText(state.amountMax)}${unit}`
      : state.amountMin.trim() ? `Từ ${amountText(state.amountMin)}${unit}` : `Đến ${amountText(state.amountMax)}${unit}`;
    chips.push({ key: 'amount', label, clear: { amountMin: '', amountMax: '' } });
  }
  if (state.currency) chips.push({ key: 'currency', label: `Tiền tệ: ${state.currency}`, clear: { currency: '' } });
  if (state.counterparty.trim()) chips.push({ key: 'counterparty', label: `Bên liên quan: ${state.counterparty.trim()}`, clear: { counterparty: '' } });
  if (state.fileType) chips.push({ key: 'fileType', label: `Định dạng: ${typeFilterLabels[state.fileType]}`, clear: { fileType: '' } });
  return chips;
}

export const MAX_HIGHLIGHT = 120;

export function chunkLink(documentId: string, chunkId: string, q: string, corrections: readonly { to: string }[] = []): string {
  const params = new URLSearchParams({ doc: documentId, chunk: chunkId });
  const words = [q.trim(), ...corrections.map((fix) => fix.to.trim())].filter(Boolean).join(' ').slice(0, MAX_HIGHLIGHT);
  if (words) params.set('hl', words);
  return `/review?${params}`;
}

const iso = (date: Date) => date.toISOString().slice(0, 10);

export function presetRange(preset: DatePreset, today: string): { dateFrom: string; dateTo: string } {
  const [year, month] = today.split('-').map(Number);
  if (preset === 'next30') {
    const end = new Date(`${today}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 29);
    return { dateFrom: today, dateTo: iso(end) };
  }
  if (preset === 'month') return { dateFrom: iso(new Date(Date.UTC(year, month - 1, 1))), dateTo: iso(new Date(Date.UTC(year, month, 0))) };
  return { dateFrom: `${year}-01-01`, dateTo: `${year}-12-31` };
}

export function localToday(now = new Date()): string {
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return iso(local);
}

export interface Segment { text: string; mark: boolean }

export function splitHighlights(text: string, ranges: readonly Range[]): Segment[] {
  const segments: Segment[] = [];
  let at = 0;
  const ordered = [...ranges].filter(([start, end]) => start < end).sort((a, b) => a[0] - b[0]);
  for (const [rawStart, rawEnd] of ordered) {
    const start = Math.max(at, Math.min(rawStart, text.length));
    const end = Math.min(rawEnd, text.length);
    if (end <= start) continue;
    if (start > at) segments.push({ text: text.slice(at, start), mark: false });
    segments.push({ text: text.slice(start, end), mark: true });
    at = end;
  }
  if (at < text.length || !segments.length) segments.push({ text: text.slice(at), mark: false });
  return segments;
}

export function pageText(match: Pick<SearchMatch, 'pageFrom' | 'pageTo'>): string | null {
  if (match.pageFrom === null) return null;
  return match.pageTo !== null && match.pageTo !== match.pageFrom ? `Trang ${match.pageFrom}–${match.pageTo}` : `Trang ${match.pageFrom}`;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== 'string') return false;
  const element = target as HTMLElement;
  return element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName);
}

export const searchApi = {
  search(userId: string, params: URLSearchParams, cursor?: string) {
    const query = new URLSearchParams(params);
    query.set('limit', '20');
    if (cursor) query.set('cursor', cursor);
    return authClient.request<SearchResult>(`/search?${query}`, {}, { asUser: userId });
  },
};

const MARKS = /[̀-ͯ]/g;
const foldText = (value: string) => value.normalize('NFD').toLowerCase().replace(/đ/g, 'd').replace(MARKS, '');

export function keywordRanges(text: string, query: string): Range[] {
  const terms = [...new Set(foldText(query).split(/[^a-z0-9]+/).filter((term) => term.length >= 2))].slice(0, 12);
  if (!text || !terms.length) return [];
  let folded = '';
  const origin: number[] = [];
  let index = 0;
  for (const char of text) {
    const part = foldText(char);
    for (let i = 0; i < part.length; i++) origin.push(index);
    folded += part;
    index += char.length;
  }
  origin.push(index);
  const word = (char: string | undefined) => !!char && /[a-z0-9]/.test(char);
  const ranges: Range[] = [];
  for (const term of terms) {
    for (let at = folded.indexOf(term); at >= 0; at = folded.indexOf(term, at + 1)) {
      if (word(folded[at - 1])) continue;
      let end = at + term.length;
      while (word(folded[end])) end++;
      ranges.push([origin[at], origin[end]]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}
