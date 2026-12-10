import { authClient } from './api.ts';
import type { DocumentTypeField } from './document-types.ts';

export type FieldValue = string | number | null;
export type ExtractionState = 'PENDING' | 'CONFIRMED' | 'REJECTED' | 'SUPERSEDED';

export interface Evidence {
  grounded: boolean;
  quote: string | null;
  chunkId: string | null;
  chunkOrdinal: number | null;
  pageFrom: number | null;
  pageTo: number | null;
  charStart: number | null;
  charEnd: number | null;
  derived?: boolean;
  validationWarning?: string;
}

export interface Metadata {
  id: string;
  status: ExtractionState;
  typeCode: string | null;
  confidence: number | null;
  fields: Record<string, FieldValue>;
  evidence: Record<string, Evidence>;
  confirmedFields: Record<string, FieldValue> | null;
  revision: string;
  modelId: string;
  createdAt: string;
  confirmedAt: string | null;
}

export interface Chunk { id: string; ordinal: number; content: string; pageFrom: number | null; pageTo: number | null; charStart: number; charEnd: number }

export interface ActionView {
  id: string; kind: string; title: string; amount: number | null; currency: string | null; recurrence: string | null; leadMinutes: number[]; nextDue: string | null;
}
export interface ObligationView {
  id: string; sourceKey: string; title: string; status: string; counterparty: string | null; startDate: string | null; endDate: string | null; actions: ActionView[];
}

export interface ExtractionDetail {
  document: { id: string; title: string; typeCode: string | null; revision: string; mimeType: string; status: string; pageCount: number | null; originalAvailable: boolean };
  extracting: boolean;
  pending: Metadata | null;
  confirmed: Metadata | null;
  chunks: Chunk[];
  chunksTruncated: boolean;
  obligations: ObligationView[];
}

export interface PreviewAction {
  kind: string; title: string; amount: number | null; currency: string | null; recurrence: string | null;
  anchorDate: string; untilDate: string | null; leadMinutes: number[]; nextDates: string[];
}
export interface ObligationPreview { sourceKey: string; title: string; counterparty: string | null; startDate: string | null; endDate: string | null; actions: PreviewAction[] }

export interface ReviewItem {
  metadataId: string; documentId: string; title: string; typeCode: string | null; confidence: number | null; createdAt: string;
  mimeType: string; headline: string | null; filled: number; total: number; ungrounded: number;
}
export interface ReviewPage { items: ReviewItem[]; nextCursor: string | null; pendingCount: number }

export interface ConfirmPayload { metadataId: string | null; expectedRevision: string; typeCode: string; fields: Record<string, FieldValue>; disabledSources: string[] }

export type FormValues = Record<string, string>;

const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const reviewApi = {
  queue(userId: string, options: { typeCode?: string; cursor?: string } = {}) {
    const query = new URLSearchParams({ limit: '50' });
    if (options.typeCode) query.set('typeCode', options.typeCode);
    if (options.cursor) query.set('cursor', options.cursor);
    return authClient.request<ReviewPage>(`/review?${query}`, {}, { asUser: userId });
  },
  count(userId: string) {
    return authClient.request<{ pendingCount: number }>('/review/count', {}, { asUser: userId });
  },
  detail(userId: string, documentId: string) {
    return authClient.request<ExtractionDetail>(`/documents/${documentId}/extraction`, {}, { asUser: userId });
  },
  preview(userId: string, documentId: string, typeCode: string, fields: Record<string, FieldValue>) {
    return authClient.request<ObligationPreview[]>(`/documents/${documentId}/extraction/preview-obligations`, json({ typeCode, fields }), { asUser: userId });
  },
  run(userId: string, documentId: string, typeCode?: string) {
    return authClient.request<{ queued: 'CLASSIFY' | 'EXTRACT' }>(`/documents/${documentId}/extraction/run`, json(typeCode ? { typeCode } : {}), { asUser: userId });
  },
  confirm(userId: string, documentId: string, payload: ConfirmPayload) {
    return authClient.request<ExtractionDetail>(`/documents/${documentId}/extraction/confirm`, json(payload), { asUser: userId });
  },
  reject(userId: string, documentId: string, metadataId: string, expectedRevision: string) {
    return authClient.request<ExtractionDetail>(`/documents/${documentId}/extraction/reject`, json({ metadataId, expectedRevision }), { asUser: userId });
  },
};

export const REVIEW_CHANGED = 'docflow:review-changed';

export function announceReviewChange(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(REVIEW_CHANGED));
}

export function formatMoneyInput(value: number): string {
  const [whole, fraction] = String(Math.round(value * 100) / 100).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return fraction ? `${grouped},${fraction}` : grouped;
}

export function parseMoneyInput(raw: string): number | null {
  const text = raw.replace(/\s|đồng|vnđ|vnd|đ|₫|usd|\$/giu, '');
  if (!text) return null;
  if (/^\d{1,3}([.,]\d{3})+$/.test(text)) return Number(text.replace(/[.,]/g, ''));
  if (/^\d+([.,]\d{1,2})?$/.test(text)) return Number(text.replace(',', '.'));
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(text)) return Number(text.replace(/\./g, '').replace(',', '.'));
  if (/^\d{1,3}(,\d{3})+\.\d{1,2}$/.test(text)) return Number(text.replace(/,/g, ''));
  return Number.NaN;
}

export function formatMoney(amount: number, currency: string | null): string {
  const code = currency || 'VND';
  return code === 'VND' ? `${formatMoneyInput(amount)} ₫` : `${formatMoneyInput(amount)} ${code}`;
}

export function formatDay(value: string | null): string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const [year, month, day] = value.split('-');
  return `${day}/${month}/${year}`;
}

export function toForm(fields: readonly DocumentTypeField[], values: Record<string, FieldValue> | null | undefined): FormValues {
  const form: FormValues = {};
  for (const field of fields) {
    const value = values?.[field.key] ?? null;
    form[field.key] = value === null ? '' : field.kind === 'money' && typeof value === 'number' ? formatMoneyInput(value) : String(value);
  }
  return form;
}

export interface FormCheck { values: Record<string, FieldValue>; errors: Record<string, string> }

export function fromForm(fields: readonly DocumentTypeField[], form: FormValues): FormCheck {
  const values: Record<string, FieldValue> = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const raw = (form[field.key] ?? '').trim();
    if (!raw) {
      values[field.key] = null;
      if (field.required) errors[field.key] = `Nhập ${field.label.toLowerCase()}.`;
      continue;
    }
    if (field.kind === 'money') {
      const amount = parseMoneyInput(raw);
      if (amount === null || Number.isNaN(amount) || amount < (field.min ?? 0)) {
        errors[field.key] = 'Số tiền không hợp lệ.';
        values[field.key] = null;
      } else values[field.key] = Math.round(amount * 100) / 100;
    } else if (field.kind === 'integer') {
      const number = /^-?\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isInteger(number)) errors[field.key] = 'Cần một số nguyên.';
      else if ((field.min !== undefined && number < field.min) || (field.max !== undefined && number > field.max)) errors[field.key] = `Cần số từ ${field.min ?? '…'} đến ${field.max ?? '…'}.`;
      values[field.key] = Number.isInteger(number) ? number : null;
    } else {
      values[field.key] = raw;
    }
  }
  return { values, errors };
}

export function sameForm(a: FormValues, b: FormValues): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => (a[key] ?? '').trim() === (b[key] ?? '').trim());
}

export type EvidenceTone = 'grounded' | 'derived' | 'unverified' | 'warning' | 'none';

export function evidenceNote(evidence: Evidence | undefined, hasValue: boolean): { tone: EvidenceTone; text: string } {
  if (evidence?.validationWarning && !evidence.grounded) return { tone: 'warning', text: `AI đọc được giá trị không hợp lệ: ${evidence.validationWarning}` };
  if (!hasValue) return { tone: 'none', text: '' };
  if (evidence?.derived) return { tone: 'derived', text: 'DocFlow tự suy ra — hãy kiểm tra.' };
  if (evidence?.grounded && evidence.quote) {
    const page = evidence.pageFrom ? `Trang ${evidence.pageFrom}: ` : '';
    return { tone: 'grounded', text: `${page}«${evidence.quote}»` };
  }
  return { tone: 'unverified', text: 'Không tìm thấy trong văn bản — hãy kiểm tra.' };
}

export function leadLabel(minutes: number): string {
  if (minutes === 0) return 'đúng ngày';
  if (minutes % 1440 === 0) return `trước ${minutes / 1440} ngày`;
  if (minutes % 60 === 0) return `trước ${minutes / 60} giờ`;
  return `trước ${minutes} phút`;
}

export function recurrenceLabel(rule: string | null): string | null {
  if (!rule) return null;
  const interval = Number(/INTERVAL=(\d+)/.exec(rule)?.[1] ?? 1);
  const day = /BYMONTHDAY=(\d+)/.exec(rule)?.[1];
  if (rule.startsWith('FREQ=YEARLY')) return interval === 1 ? 'Hằng năm' : `${interval} năm một lần`;
  const every = interval === 1 ? 'Hằng tháng' : `${interval} tháng một lần`;
  return day ? `${every}, ngày ${day}` : every;
}

export function actionLine(action: { amount: number | null; currency: string | null; recurrence: string | null; leadMinutes: number[] }, dates: string[]): string {
  const parts: string[] = [];
  if (action.amount !== null) parts.push(formatMoney(action.amount, action.currency));
  const repeat = recurrenceLabel(action.recurrence);
  if (repeat) parts.push(repeat);
  if (dates.length) parts.push(`${action.recurrence ? 'Kỳ tới' : 'Hạn'} ${dates.map(formatDay).join(', ')}`);
  if (action.leadMinutes.length) parts.push(`Nhắc ${action.leadMinutes.map(leadLabel).join(', ')}`);
  return parts.join(' · ');
}

export function confidenceLabel(confidence: number | null): string {
  if (confidence === null) return 'Nhập tay';
  return `${Math.round(confidence * 100)}% chắc chắn`;
}

export function highlight(chunk: Chunk, start: number | null, end: number | null): [string, string, string] {
  if (start === null || end === null || end <= chunk.charStart || start >= chunk.charEnd) return [chunk.content, '', ''];
  const from = Math.max(0, start - chunk.charStart);
  const to = Math.min(chunk.content.length, end - chunk.charStart);
  return [chunk.content.slice(0, from), chunk.content.slice(from, to), chunk.content.slice(to)];
}

export function pageLabel(chunk: Pick<Chunk, 'pageFrom' | 'pageTo'>): string | null {
  if (!chunk.pageFrom) return null;
  return chunk.pageTo && chunk.pageTo !== chunk.pageFrom ? `Trang ${chunk.pageFrom}–${chunk.pageTo}` : `Trang ${chunk.pageFrom}`;
}

export type ReviewPaneMode = 'original' | 'text';
export type InlineOriginalKind = 'pdf' | 'image' | 'docx' | 'text' | 'unsupported';

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export function inlineOriginalKind(mimeType: string): InlineOriginalKind {
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType === DOCX_TYPE) return 'docx';
  if (mimeType === 'text/plain' || mimeType === 'text/markdown') return 'text';
  return 'unsupported';
}

export function initialPaneMode(originalAvailable: boolean, focusChunk: string | null): ReviewPaneMode {
  if (focusChunk) return 'text';
  return originalAvailable ? 'original' : 'text';
}
