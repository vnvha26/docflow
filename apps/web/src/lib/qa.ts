import { authClient } from './api.ts';

export type QaScope = 'ALL' | 'DOCUMENT' | 'DOC_TYPE' | 'FOLDER';
export type TurnStatus = 'PENDING' | 'ANSWERED' | 'NOT_FOUND' | 'FAILED';
export type CitationSource = 'chunk' | 'summary' | 'fields';

export interface Citation {
  index: number;
  source: CitationSource;
  documentId: string;
  documentTitle: string;
  chunkId: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  quote: string;
}

export interface PinnedDocument { id: string; title: string }

export interface Turn {
  id: string;
  conversationId: string;
  turnNumber: number;
  question: string;
  status: TurnStatus;
  answer: string | null;
  citations: Citation[];
  retrievalMode: 'hybrid' | 'keyword' | null;
  errorCode: string | null;
  createdAt: string;
  answeredAt: string | null;
  draft?: string | null;
  pinnedDocuments?: PinnedDocument[];
}

export interface ScopeInfo {
  scope: QaScope;
  documentId: string | null;
  docType: string | null;
  folderId: string | null;
  label: string | null;
  unavailable: boolean;
}

export interface Conversation {
  id: string;
  title: string;
  scope: ScopeInfo;
  createdAt: string;
  updatedAt: string;
  pending: boolean;
}

export interface Quota { used: number; limit: number; windowMinutes: number }
export interface ConversationPage { items: Conversation[]; nextCursor: string | null; quota: Quota }
export interface ConversationDetail { conversation: Conversation; turns: Turn[]; truncated: boolean }

export interface NewConversation {
  question: string;
  scope: QaScope;
  documentId?: string;
  docType?: string;
  folderId?: string;
  documentIds?: string[];
}

export const MAX_QUESTION = 1_000;
export const MIN_QUESTION = 2;
export const POLL_MS = 1_200;
export const DRAFT_POLL_MS = 450;
export const MAX_PINNED = 3;
export const ASK_OPEN = 'docflow:ask-open';

export interface AskOpenDetail { documentId?: string; conversationId?: string }

export function openAskChat(detail: AskOpenDetail = {}): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<AskOpenDetail>(ASK_OPEN, { detail }));
}

export const scopeNames: Record<QaScope, string> = { ALL: 'Tất cả tài liệu', DOCUMENT: '1 tài liệu', DOC_TYPE: 'Loại tài liệu', FOLDER: 'Thư mục' };
export const citationSourceLabels: Record<CitationSource, string> = { chunk: 'Đoạn văn', summary: 'Tóm tắt', fields: 'Thông tin đã xác nhận' };

export const SUGGESTIONS: Record<QaScope, string[]> = {
  ALL: ['Tháng này tôi có hóa đơn nào sắp đến hạn?', 'Tiền đặt cọc thuê nhà là bao nhiêu?', 'Sản phẩm nào của tôi còn bảo hành?'],
  DOCUMENT: ['Tóm tắt các điểm chính của tài liệu này.', 'Có mốc ngày hoặc hạn nào cần nhớ?', 'Số tiền phải trả là bao nhiêu?'],
  DOC_TYPE: ['Các tài liệu này có hạn nào sắp tới?', 'Tổng số tiền ghi trong các tài liệu là bao nhiêu?', 'Bên liên quan là ai?'],
  FOLDER: ['Thư mục này có những tài liệu gì quan trọng?', 'Có hạn nộp hoặc mốc ngày nào?', 'Tóm tắt nội dung chính.'],
};

const ERRORS: Record<string, string> = {
  DOCUMENT_NOT_READY: 'Tài liệu vẫn đang được đọc. Đợi đọc xong rồi bấm "Thử lại".',
  AI_UNAVAILABLE: 'Trợ lý AI tạm thời chưa phản hồi. Vui lòng thử lại sau ít phút.',
  AI_BAD_OUTPUT: 'Trợ lý AI trả lời không đúng định dạng. Vui lòng thử lại.',
  AI_OUTPUT_TRUNCATED: 'Câu trả lời quá dài nên bị cắt. Hãy hỏi cụ thể hơn rồi thử lại.',
  AI_INPUT_TOO_LONG: 'Nội dung cần đọc quá dài. Hãy thu hẹp phạm vi rồi thử lại.',
  LEASE_EXPIRED: 'Việc trả lời bị gián đoạn. Vui lòng thử lại.',
};

export function errorText(code: string | null): string {
  return (code && ERRORS[code]) ?? 'Chưa trả lời được câu hỏi này. Vui lòng thử lại.';
}

export function scopeText(scope: ScopeInfo): string {
  if (scope.scope === 'ALL') return scopeNames.ALL;
  const name = scope.label ?? (scope.scope === 'DOC_TYPE' ? scope.docType ?? '' : '');
  const kind = scope.scope === 'DOCUMENT' ? 'Tài liệu' : scope.scope === 'FOLDER' ? 'Thư mục' : 'Loại';
  return name ? `${kind}: ${name}` : scopeNames[scope.scope];
}

export type AnswerPart = { kind: 'text'; text: string } | { kind: 'cite'; index: number };

export function splitAnswer(answer: string, known: readonly number[]): AnswerPart[] {
  const parts: AnswerPart[] = [];
  const valid = new Set(known);
  let at = 0;
  for (const match of answer.matchAll(/\[(\d{1,2})\]/g)) {
    const index = Number(match[1]);
    if (!valid.has(index)) continue;
    if (match.index! > at) parts.push({ kind: 'text', text: answer.slice(at, match.index) });
    parts.push({ kind: 'cite', index });
    at = match.index! + match[0].length;
  }
  if (at < answer.length) parts.push({ kind: 'text', text: answer.slice(at) });
  return parts;
}

export function citationPage(citation: Pick<Citation, 'pageFrom' | 'pageTo'>): string | null {
  if (citation.pageFrom === null) return null;
  return citation.pageTo !== null && citation.pageTo !== citation.pageFrom ? `trang ${citation.pageFrom}–${citation.pageTo}` : `trang ${citation.pageFrom}`;
}

export const MAX_LINK_QUOTE = 160;

export function citationLink(citation: Citation): string {
  const query = new URLSearchParams({ doc: citation.documentId });
  if (citation.chunkId) {
    query.set('chunk', citation.chunkId);
    const quote = citation.quote.replace(/\s+/g, ' ').trim();
    if (quote) query.set('quote', Array.from(quote).slice(0, MAX_LINK_QUOTE).join(''));
  }
  return `/review?${query}`;
}

const MARKS = /[\u0300-\u036f]/g;
const foldChar = (char: string) => char.normalize('NFD').toLowerCase().replace(/đ/g, 'd').replace(MARKS, '');

function comparable(text: string): { value: string; starts: number[]; ends: number[] } {
  let value = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  let space = true;
  for (const char of text) {
    const next = index + char.length;
    if (/\s/.test(char)) {
      if (!space) {
        value += ' ';
        starts.push(index);
        ends.push(next);
      }
      space = true;
    } else {
      const folded = foldChar(char);
      if (folded.length) {
        value += folded;
        for (let unit = 0; unit < folded.length; unit++) {
          starts.push(index);
          ends.push(next);
        }
        space = false;
      } else if (ends.length && !space) {
        ends[ends.length - 1] = next;
      }
    }
    index = next;
  }
  return { value, starts, ends };
}

export function quoteRange(text: string, quote: string): [number, number] | null {
  const wanted = comparable(quote).value.trim();
  if (wanted.length < 4 || !text) return null;
  const haystack = comparable(text);
  const at = haystack.value.indexOf(wanted);
  if (at < 0) return null;
  return [haystack.starts[at], haystack.ends[at + wanted.length - 1]];
}

export function sourcesSummary(citations: readonly Pick<Citation, 'documentTitle'>[]): string {
  const titles = [...new Set(citations.map((citation) => citation.documentTitle))];
  const shown = titles.slice(0, 2).map((title) => (title.length > 28 ? `${title.slice(0, 27)}…` : title));
  const more = titles.length > 2 ? ` +${titles.length - 2}` : '';
  return `${citations.length} nguồn trích dẫn · ${shown.join(', ')}${more}`;
}

export function questionError(text: string): string | null {
  const clean = text.trim();
  if (clean.length < MIN_QUESTION) return 'Câu hỏi quá ngắn.';
  if (clean.length > MAX_QUESTION) return `Câu hỏi tối đa ${MAX_QUESTION.toLocaleString('vi-VN')} ký tự.`;
  return null;
}

export interface Mention { start: number; end: number; query: string }

export function mentionAt(text: string, caret: number): Mention | null {
  const before = text.slice(0, caret);
  const match = /(^|\s)@([^\s@]{0,40})$/u.exec(before);
  if (!match) return null;
  const start = caret - match[2].length - 1;
  return { start, end: caret, query: match[2] };
}

export function removeMention(text: string, mention: Mention): string {
  const head = text.slice(0, mention.start).replace(/\s+$/, '');
  const tail = text.slice(mention.end).replace(/^\s+/, '');
  return head && tail ? `${head} ${tail}` : head || tail;
}

const foldTitle = (value: string) => value.normalize('NFD').toLowerCase().replace(/đ/g, 'd').replace(MARKS, '').replace(/[-_.]+/g, ' ');

export function matchesMention(title: string, query: string): boolean {
  const wanted = foldTitle(query).trim();
  return !wanted || foldTitle(title).includes(wanted);
}

export function pinDocument(pinned: readonly PinnedDocument[], next: PinnedDocument): PinnedDocument[] {
  if (pinned.some((item) => item.id === next.id) || pinned.length >= MAX_PINNED) return [...pinned];
  return [...pinned, next];
}

export function draftText(draft: string | null | undefined): string {
  return (draft ?? '')
    .replace(/\s*\[\s*S?\d{1,2}(?:\s*[,;]\s*S?\d{1,2})*\s*\]/gi, '')
    .replace(/\s*\[[S\d,;\s]*$/i, '')
    .trimStart();
}

export const isWaiting = (turns: readonly Pick<Turn, 'status'>[]) => turns.some((turn) => turn.status === 'PENDING');

export function quotaLeft(quota: Quota | null): number | null {
  return quota ? Math.max(0, quota.limit - quota.used) : null;
}

export function mergeTurn(turns: readonly Turn[], next: Turn): Turn[] {
  const found = turns.some((turn) => turn.id === next.id);
  const merged = found ? turns.map((turn) => (turn.id === next.id ? next : turn)) : [...turns, next];
  return [...merged].sort((a, b) => a.turnNumber - b.turnNumber);
}

const json = (method: string, body?: unknown) => ({
  method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
});

export const qaApi = {
  list(userId: string, options: { documentId?: string; cursor?: string } = {}) {
    const query = new URLSearchParams({ limit: '30' });
    if (options.documentId) query.set('documentId', options.documentId);
    if (options.cursor) query.set('cursor', options.cursor);
    return authClient.request<ConversationPage>(`/conversations?${query}`, {}, { asUser: userId });
  },
  detail(userId: string, id: string) {
    return authClient.request<ConversationDetail>(`/conversations/${id}`, {}, { asUser: userId });
  },
  create(userId: string, body: NewConversation) {
    return authClient.request<{ conversation: Conversation; turn: Turn }>('/conversations', json('POST', body), { asUser: userId });
  },
  send(userId: string, conversationId: string, question: string, documentIds: readonly string[] = []) {
    const body = documentIds.length ? { question, documentIds } : { question };
    return authClient.request<{ turn: Turn }>(`/conversations/${conversationId}/messages`, json('POST', body), { asUser: userId });
  },
  turn(userId: string, questionId: string) {
    return authClient.request<{ turn: Turn }>(`/questions/${questionId}`, {}, { asUser: userId });
  },
  retry(userId: string, questionId: string) {
    return authClient.request<{ turn: Turn }>(`/questions/${questionId}/retry`, json('POST'), { asUser: userId });
  },
  rename(userId: string, id: string, title: string) {
    return authClient.request<Conversation>(`/conversations/${id}`, json('PATCH', { title }), { asUser: userId });
  },
  remove(userId: string, id: string) {
    return authClient.request<void>(`/conversations/${id}`, json('DELETE'), { asUser: userId });
  },
};
