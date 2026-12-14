import { UNCLASSIFIED } from './document-types.ts';
import { authClient } from './api.ts';
import type { DuplicateCheck } from './duplicates.ts';

export type DocumentStatus = 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED' | 'UNSUPPORTED';

export interface DocumentSummary {
  id: string;
  title: string;
  createdAt: string;
  typeCode: string | null;
  folderId: string | null;
  status: DocumentStatus;
  problem: string | null;
  file: { name: string; mimeType: string; byteSize: number };
  originalAvailable: boolean;
  originalDeleting: boolean;
  updatedAt: string;
  pageCount: number | null;
  summaryStatus: SummaryStatus | null;
  organizing: boolean;
  extractionStatus?: 'PENDING' | 'CONFIRMED' | null;
  extractedHeadline?: string | null;
}

export type SummaryStatus = 'PENDING' | 'READY' | 'FAILED';

export interface PhotoDetails {
  setting: 'indoor' | 'outdoor' | 'unknown';
  place: string | null;
  peopleCount: number | null;
  people: string | null;
  weather: string | null;
  timeOfDay: 'day' | 'night' | 'dawn_dusk' | 'unknown';
  mainObjects: string[];
  tags: string[];
}

export interface SummaryView {
  status: SummaryStatus | 'NONE';
  text: string | null;
  keyPoints: string[];
  details: PhotoDetails | null;
  partial: boolean;
  problem: string | null;
  canRequest: boolean;
  editedAt: string | null;
  updatedAt: string | null;
}

export interface SummaryForm {
  text: string;
  keyPoints: string;
  setting: PhotoDetails['setting'];
  place: string;
  peopleCount: string;
  people: string;
  weather: string;
  timeOfDay: PhotoDetails['timeOfDay'];
  mainObjects: string;
  tags: string;
}

export interface SummaryEdit { text: string; keyPoints: string[]; details: PhotoDetails | null; expectedUpdatedAt: string | null }

export const SUMMARY_TEXT_LIMIT = 4_000;
export const SUMMARY_POINTS_LIMIT = 10;
export const SETTING_OPTIONS: [PhotoDetails['setting'], string][] = [['unknown', 'Không rõ'], ['indoor', 'Trong nhà'], ['outdoor', 'Ngoài trời']];
export const WEATHER_OPTIONS: [string, string][] = [
  ['', 'Không rõ / trong nhà'], ['sunny', 'Nắng'], ['partly_cloudy', 'Có mây'], ['overcast', 'Nhiều mây, âm u'], ['rainy', 'Mưa'],
  ['foggy', 'Sương mù'], ['snowy', 'Tuyết'], ['stormy', 'Giông bão'],
];
export const TIME_OPTIONS: [PhotoDetails['timeOfDay'], string][] = [['unknown', 'Không rõ'], ['day', 'Ban ngày'], ['night', 'Ban đêm'], ['dawn_dusk', 'Bình minh / hoàng hôn']];

export const splitItems = (value: string, max: number) =>
  [...new Set(value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean))].slice(0, max);

export function summaryForm(view: SummaryView): SummaryForm {
  const details = view.details;
  return {
    text: view.text ?? '', keyPoints: view.keyPoints.join('\n'),
    setting: details?.setting ?? 'unknown', place: details?.place ?? '', peopleCount: details?.peopleCount?.toString() ?? '',
    people: details?.people ?? '', weather: details?.weather ?? '', timeOfDay: details?.timeOfDay ?? 'unknown',
    mainObjects: details?.mainObjects.join(', ') ?? '', tags: details?.tags.join(', ') ?? '',
  };
}

export function summaryEdit(form: SummaryForm, view: SummaryView, photo: boolean): { edit: SummaryEdit } | { errors: Partial<Record<keyof SummaryForm, string>> } {
  const errors: Partial<Record<keyof SummaryForm, string>> = {};
  const text = form.text.trim();
  if (!text) errors.text = 'Tóm tắt không được để trống.';
  else if (text.length > SUMMARY_TEXT_LIMIT) errors.text = `Tóm tắt tối đa ${SUMMARY_TEXT_LIMIT.toLocaleString('vi-VN')} ký tự.`;
  const keyPoints = form.keyPoints.split('\n').map((point) => point.trim()).filter(Boolean);
  if (keyPoints.length > SUMMARY_POINTS_LIMIT) errors.keyPoints = `Tối đa ${SUMMARY_POINTS_LIMIT} điểm, mỗi điểm một dòng.`;
  else if (keyPoints.some((point) => point.length > 300)) errors.keyPoints = 'Mỗi điểm tối đa 300 ký tự.';
  let details: PhotoDetails | null = null;
  if (photo) {
    const count = form.peopleCount.trim();
    const peopleCount = count === '' ? null : Number(count);
    if (peopleCount !== null && (!Number.isInteger(peopleCount) || peopleCount < 0 || peopleCount > 10_000)) errors.peopleCount = 'Số người là số nguyên từ 0 đến 10.000.';
    if (form.place.trim().length > 120) errors.place = 'Địa điểm tối đa 120 ký tự.';
    if (form.people.trim().length > 300) errors.people = 'Mô tả người tối đa 300 ký tự.';
    const mainObjects = splitItems(form.mainObjects, 8);
    const tags = splitItems(form.tags, 8);
    if (mainObjects.some((item) => item.length > 80)) errors.mainObjects = 'Mỗi chủ thể tối đa 80 ký tự.';
    if (tags.some((item) => item.length > 40)) errors.tags = 'Mỗi từ khóa tối đa 40 ký tự.';
    details = {
      setting: form.setting, place: form.place.trim() || null, peopleCount, people: peopleCount ? form.people.trim() || null : null,
      weather: form.setting === 'indoor' ? null : form.weather || null, timeOfDay: form.timeOfDay, mainObjects, tags,
    };
  }
  if (Object.keys(errors).length) return { errors };
  return { edit: { text, keyPoints: photo ? [] : keyPoints, details, expectedUpdatedAt: view.updatedAt } };
}


export type SummaryState =
  | { kind: 'ready'; text: string; keyPoints: string[]; partial: boolean; photo: PhotoView | null }
  | { kind: 'working'; message: string }
  | { kind: 'missing'; message: string; canRequest: boolean };

export interface PhotoFact { label: string; value: string }
export interface PhotoView { facts: PhotoFact[]; people: string | null; lists: { label: string; items: string[] }[] }

const SETTING_LABELS: Record<string, string> = { indoor: 'Trong nhà', outdoor: 'Ngoài trời' };
const WEATHER_LABELS: Record<string, string> = {
  sunny: 'Nắng', partly_cloudy: 'Có mây', overcast: 'Nhiều mây, âm u', rainy: 'Mưa', foggy: 'Sương mù', snowy: 'Tuyết', stormy: 'Giông bão',
};
const TIME_LABELS: Record<string, string> = { day: 'Ban ngày', night: 'Ban đêm', dawn_dusk: 'Bình minh / hoàng hôn' };

export function photoView(details: PhotoDetails): PhotoView {
  const count = details.peopleCount === null ? null
    : details.peopleCount === 0 ? 'Không có người' : `${details.peopleCount.toLocaleString('vi-VN')} người`;
  const facts: [string, string | null | undefined][] = [
    ['Không gian', SETTING_LABELS[details.setting]],
    ['Địa điểm', details.place],
    ['Số người', count],
    ['Thời tiết', details.weather ? WEATHER_LABELS[details.weather] ?? details.weather : null],
    ['Thời điểm', TIME_LABELS[details.timeOfDay]],
  ];
  return {
    facts: facts.filter((fact): fact is [string, string] => Boolean(fact[1])).map(([label, value]) => ({ label, value })),
    people: details.peopleCount ? details.people : null,
    lists: [
      { label: 'Chủ thể chính', items: details.mainObjects },
      { label: 'Từ khóa', items: details.tags },
    ].filter((list) => list.items.length > 0),
  };
}

export function summaryState(view: SummaryView, document: Pick<DocumentSummary, 'status' | 'problem'>): SummaryState {
  if (view.status === 'READY' && view.text) {
    return { kind: 'ready', text: view.text, keyPoints: view.keyPoints, partial: view.partial, photo: view.details ? photoView(view.details) : null };
  }
  if (view.status === 'PENDING') return { kind: 'working', message: isPhotoDocument(document) ? 'Đang mô tả ảnh…' : 'Đang tóm tắt tài liệu…' };
  if (view.status === 'NONE' && isProcessing(document)) return { kind: 'working', message: 'Tài liệu đang được đọc nội dung; tóm tắt sẽ có ngay sau đó.' };
  if (view.status === 'FAILED') {
    if (view.problem === 'NO_TEXT') return { kind: 'missing', message: 'Tài liệu không còn nội dung chữ để tóm tắt.', canRequest: view.canRequest };
    if (view.problem === 'NO_SOURCE') return { kind: 'missing', message: 'Ảnh không còn bản gốc nên không mô tả được.', canRequest: view.canRequest };
    if (view.problem === 'IMAGE_TOO_LARGE') return { kind: 'missing', message: 'Ảnh lớn hơn 20 MB nên không mô tả tự động.', canRequest: false };
    return { kind: 'missing', message: 'Chưa tóm tắt được do máy chủ AI không phản hồi hoặc trả kết quả lỗi.', canRequest: view.canRequest };
  }
  if (view.canRequest) return { kind: 'missing', message: isPhotoDocument(document) ? 'Ảnh chưa có mô tả.' : 'Tài liệu chưa có tóm tắt.', canRequest: true };
  return { kind: 'missing', message: 'Tài liệu này không có nội dung chữ nên không tóm tắt được.', canRequest: false };
}

const isPhotoDocument = (document: Pick<DocumentSummary, 'problem'>) => document.problem === 'IMAGE_NO_TEXT';

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export const isProcessing = (document: Pick<DocumentSummary, 'status'>) => document.status === 'PENDING' || document.status === 'PROCESSING';

export type DocumentTypeFilter = 'pdf' | 'docx' | 'txt' | 'md' | 'image';
export type DocumentStateFilter = 'review' | 'processing' | 'problem';
export type DocumentSort = 'created' | 'updated' | 'name' | 'name-desc';
export interface DocumentFilters {
  type?: DocumentTypeFilter;
  docType?: string;
  state?: DocumentStateFilter;
  folder?: string;
  sort?: DocumentSort;
  limit?: number;
}
export const sortLabels: Record<DocumentSort, string> = {
  created: 'Mới tải lên trước', updated: 'Mới cập nhật trước', name: 'Tên A → Z', 'name-desc': 'Tên Z → A',
};
export const STATE_FILTERS: DocumentStateFilter[] = ['review', 'processing', 'problem'];
export const stateFilterLabels: Record<DocumentStateFilter, string> = {
  review: 'Chờ duyệt', processing: 'Đang xử lý', problem: 'Chưa đọc được',
};
export const UNFILED = 'none';

export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
export const MARKDOWN_MIME = 'text/markdown';
export const isImage = (document: Pick<DocumentSummary, 'file'>) => IMAGE_MIMES.includes(document.file.mimeType);

export const TYPE_FILTERS: DocumentTypeFilter[] = ['pdf', 'docx', 'txt', 'md', 'image'];
export const typeFilterLabels: Record<DocumentTypeFilter, string> = { pdf: 'PDF', docx: 'DOCX', txt: 'TXT', md: 'Markdown', image: 'Ảnh' };
const filterMime: Record<DocumentTypeFilter, string[]> = {
  pdf: ['application/pdf'], docx: [DOCX_MIME], txt: ['text/plain'], md: [MARKDOWN_MIME], image: IMAGE_MIMES,
};

export const isProblemDocument = (document: Pick<DocumentSummary, 'status' | 'problem'>) =>
  (document.status === 'FAILED' || document.status === 'UNSUPPORTED') && document.problem !== 'IMAGE_NO_TEXT';

export const canSummarizeDocument = (document: Pick<DocumentSummary, 'status' | 'problem' | 'summaryStatus'>) =>
  document.status === 'SUCCEEDED' || document.problem === 'IMAGE_NO_TEXT' || document.summaryStatus === 'READY' || document.summaryStatus === 'PENDING';

export const canAskDocument = (document: Pick<DocumentSummary, 'status' | 'problem' | 'summaryStatus' | 'extractionStatus'>) =>
  canSummarizeDocument(document) || document.extractionStatus === 'CONFIRMED';

type FilterableDocument = Pick<DocumentSummary, 'file' | 'folderId' | 'typeCode' | 'status' | 'problem' | 'originalDeleting' | 'organizing' | 'summaryStatus' | 'extractionStatus'>;

export function matchesFilters(document: FilterableDocument, filters: DocumentFilters): boolean {
  if (filters.folder !== undefined && document.folderId !== (filters.folder === UNFILED ? null : filters.folder)) return false;
  if (filters.type && !filterMime[filters.type].includes(document.file.mimeType)) return false;
  if (filters.docType && document.typeCode !== (filters.docType === UNCLASSIFIED ? null : filters.docType)) return false;
  if (filters.state === 'review' && document.extractionStatus !== 'PENDING') return false;
  if (filters.state === 'processing' && !isChanging(document)) return false;
  if (filters.state === 'problem' && !isProblemDocument(document)) return false;
  return true;
}

const awaitingType = (document: Pick<DocumentSummary, 'status' | 'typeCode' | 'summaryStatus'>) =>
  document.status === 'SUCCEEDED' && document.typeCode === null && document.summaryStatus === 'PENDING';

export const isChanging = (document: Pick<DocumentSummary, 'status' | 'originalDeleting' | 'organizing' | 'typeCode' | 'summaryStatus'>) =>
  isProcessing(document) || document.originalDeleting || document.organizing || awaitingType(document);

const problemMessages: Record<string, string> = {
  NO_TEXT_LAYER: 'PDF này là ảnh scan.',
  EMPTY_TEXT: 'Tệp không có nội dung chữ.',
  LEGACY_VIETNAMESE_FONT: 'Văn bản dùng font tiếng Việt cũ (TCVN3/VNI). Hãy chuyển sang Unicode, ví dụ bằng công cụ chuyển mã của Unikey, rồi tải lại.',
  UNREADABLE_TEXT: 'Chữ trong tệp dùng font nhúng không đọc được. Hãy xuất lại PDF hoặc lưu sang DOCX rồi tải lại.',
  PDF_ENCRYPTED: 'PDF đang có mật khẩu. Hãy gỡ mật khẩu rồi tải lại.',
  FILE_DAMAGED: 'Tệp bị hỏng hoặc không đúng định dạng nên không đọc được.',
  TOO_MANY_PAGES: 'Tài liệu dài quá 1.000 trang.',
  OCR_TOO_MANY_PAGES: 'Bản scan quá dài để nhận dạng chữ tự động.',
  NO_DOCUMENT_TEXT: 'Tệp chỉ có hình ảnh, không có nội dung chữ.',
  OCR_UNAVAILABLE: 'Máy chủ nhận dạng chữ (OCR) tạm thời không phản hồi. DocFlow sẽ tự đọc lại sau ít phút, không cần tải lại.',
  TEXT_TOO_LONG: 'Nội dung quá dài (hơn 2 triệu ký tự).',
  FILE_TOO_COMPLEX: 'Tệp quá phức tạp để đọc trong thời gian cho phép.',
  SOURCE_UNAVAILABLE: 'Bản tạm của tệp không còn nên chưa đọc được. Hãy tải lại đúng tệp này để xử lý tiếp.',
};

export function problemMessage(document: Pick<DocumentSummary, 'status' | 'problem'>): string | null {
  if (document.status !== 'FAILED' && document.status !== 'UNSUPPORTED') return null;
  if (document.problem === IMAGE_NO_TEXT) return null;
  return (document.problem && problemMessages[document.problem])
    ?? (document.status === 'FAILED' ? 'Chưa đọc được tệp do lỗi tạm thời. Tải lại đúng tệp này để thử lại.' : 'Không đọc được nội dung tệp này.');
}

export interface UploadDecision { mode: 'new' }
export interface UploadResult { document: DocumentSummary; duplicate: boolean; renamed: boolean; conflict?: DuplicateCheck }

export interface StorageUsage { encryptedBytes: number; quotaBytes: number }

export const MAX_UPLOAD_MB = 50;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
export const ACCEPTED_EXTENSIONS = ['pdf', 'docx', 'txt', 'md', 'markdown', 'png', 'jpg', 'jpeg', 'webp'];
export const ACCEPT_ATTRIBUTE = [...ACCEPTED_EXTENSIONS.map((extension) => `.${extension}`), 'application/pdf', DOCX_MIME, 'text/plain', MARKDOWN_MIME, ...IMAGE_MIMES].join(',');
const IMAGE_NO_TEXT = 'IMAGE_NO_TEXT';

const typeLabels: Record<string, string> = {
  'application/pdf': 'PDF',
  [DOCX_MIME]: 'DOCX',
  'text/plain': 'TXT',
  [MARKDOWN_MIME]: 'Markdown',
  'image/png': 'Ảnh PNG',
  'image/jpeg': 'Ảnh JPG',
  'image/webp': 'Ảnh WebP',
};

export type FileBadgeKind = 'pdf' | 'docx' | 'txt' | 'md' | 'image' | 'file';
export type SummaryButtonTone = 'ready' | 'pending' | 'failed' | 'idle';

const badgeTexts: Record<string, string> = {
  'application/pdf': 'PDF',
  [DOCX_MIME]: 'DOCX',
  'text/plain': 'TXT',
  [MARKDOWN_MIME]: 'MD',
  'image/png': 'PNG',
  'image/jpeg': 'JPG',
  'image/webp': 'WEBP',
};

export function fileBadgeKind(document: Pick<DocumentSummary, 'file'>): FileBadgeKind {
  const mime = document.file.mimeType;
  if (mime === 'application/pdf') return 'pdf';
  if (mime === DOCX_MIME) return 'docx';
  if (mime === 'text/plain') return 'txt';
  if (mime === MARKDOWN_MIME) return 'md';
  if (IMAGE_MIMES.includes(mime)) return 'image';
  return 'file';
}

export const fileBadgeText = (document: Pick<DocumentSummary, 'file'>) => badgeTexts[document.file.mimeType] ?? 'TỆP';

export function summaryButtonMeta(document: Pick<DocumentSummary, 'summaryStatus' | 'problem' | 'title'>): {
  tone: SummaryButtonTone; title: string; ariaLabel: string; shortLabel: string;
} {
  const photo = isPhotoDocument(document);
  const noun = photo ? 'mô tả ảnh' : 'tóm tắt';
  const shortLabel = photo ? 'Mô tả' : 'Tóm tắt';
  if (document.summaryStatus === 'READY') {
    return { tone: 'ready', title: `Xem ${noun} (đã sẵn sàng)`, ariaLabel: `Xem ${noun} ${document.title} (đã sẵn sàng)`, shortLabel };
  }
  if (document.summaryStatus === 'PENDING') {
    return { tone: 'pending', title: `Đang tạo ${noun}…`, ariaLabel: `Đang tạo ${noun} ${document.title}`, shortLabel };
  }
  if (document.summaryStatus === 'FAILED') {
    return { tone: 'failed', title: `Chưa tạo được ${noun} — bấm để xem hoặc thử lại`, ariaLabel: `${noun} lỗi cho ${document.title}, bấm để thử lại`, shortLabel };
  }
  return { tone: 'idle', title: `Xem ${noun}`, ariaLabel: `Xem ${noun} ${document.title}`, shortLabel };
}

export const fileTypeLabel = (document: Pick<DocumentSummary, 'file'>) => typeLabels[document.file.mimeType] ?? 'TỆP';

const statusLabels: Record<DocumentStatus, string> = {
  PENDING: 'Chờ đọc nội dung…', PROCESSING: 'Đang đọc nội dung…', SUCCEEDED: 'Đã đọc nội dung', FAILED: 'Chưa đọc được', UNSUPPORTED: 'Không đọc được',
};

type InfoFields = 'file' | 'pageCount' | 'status' | 'problem' | 'organizing';

export function infoLine(document: Pick<DocumentSummary, InfoFields>, typeName: string | null = null): string {
  const parts = typeName ? [typeName, fileTypeLabel(document)] : [fileTypeLabel(document)];
  if (document.pageCount) parts.push(`${document.pageCount.toLocaleString('vi-VN')} trang`);
  if (document.status === 'SUCCEEDED' || document.problem === IMAGE_NO_TEXT) parts.push(formatBytes(document.file.byteSize));
  else parts.push(statusLabels[document.status]);
  if (document.organizing) parts.push('Đang chờ phân loại');
  return parts.join(' · ');
}

export const canViewOriginal = (document: Pick<DocumentSummary, 'file' | 'originalAvailable'>) =>
  document.originalAvailable && ['application/pdf', 'text/plain', MARKDOWN_MIME, DOCX_MIME, ...IMAGE_MIMES].includes(document.file.mimeType);

export function precheck(file: File): string | null {
  const extension = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (!ACCEPTED_EXTENSIONS.includes(extension)) return 'Chỉ hỗ trợ tệp PDF, DOCX, TXT, Markdown và ảnh PNG, JPG, WebP.';
  if (file.size === 0) return 'Tệp rỗng, không có gì để lưu.';
  if (file.size > MAX_UPLOAD_BYTES) return `Tệp vượt quá ${MAX_UPLOAD_MB} MB.`;
  return null;
}

const decimal = (value: number, digits: number) => value.toFixed(digits).replace('.', ',');

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${decimal(bytes / 1024, bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 ** 3) return `${decimal(bytes / 1024 ** 2, 1)} MB`;
  return `${decimal(bytes / 1024 ** 3, 2)} GB`;
}

export function titleProblem(value: string): string | null {
  const title = value.trim();
  if (!title) return 'Nhập tên tài liệu.';
  if (title.length > 255) return 'Tên tài liệu không được vượt quá 255 ký tự.';
  return null;
}

export const documentsApi = {
  list(cursor?: string, filters: DocumentFilters = {}) {
    const query = new URLSearchParams({
      limit: String(filters.limit ?? 20), ...(cursor ? { cursor } : {}), ...(filters.type ? { type: filters.type } : {}), ...(filters.docType ? { docType: filters.docType } : {}),
      ...(filters.state ? { state: filters.state } : {}), ...(filters.folder ? { folder: filters.folder } : {}), ...(filters.sort && filters.sort !== 'created' ? { sort: filters.sort } : {}),
    });
    return authClient.request<{ items: DocumentSummary[]; nextCursor: string | null }>(`/documents?${query}`);
  },
  get(id: string) {
    return authClient.request<DocumentSummary>(`/documents/${encodeURIComponent(id)}`);
  },
  upload(file: File, userId: string, folderId: string | null = null, decision?: UploadDecision, autoOrganize = false, onProgress?: (percent: number) => void) {
    const form = new FormData();
    form.append('file', file, file.name);
    if (folderId) form.append('folderId', folderId);
    if (autoOrganize) form.append('autoOrganize', 'true');
    if (decision) form.append('onDuplicate', decision.mode);
    return authClient.upload<UploadResult>('/documents', form, { asUser: userId, onProgress });
  },
  check(sha256: string, size: number, folderId: string | null, userId: string) {
    return authClient.request<DuplicateCheck>('/documents/check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sha256, size, folderId }),
    }, { asUser: userId });
  },
  update(id: string, change: { title?: string; folderId?: string | null }, userId: string) {
    return authClient.request<{ document: DocumentSummary; renamed: boolean }>(
      `/documents/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(change) }, { asUser: userId });
  },
  usage() {
    return authClient.request<StorageUsage>('/documents/usage');
  },
  original(id: string, userId?: string) {
    return authClient.download(`/documents/${encodeURIComponent(id)}/original`, userId ? { asUser: userId } : {});
  },
  preview(id: string, userId?: string) {
    return authClient.download(`/documents/${encodeURIComponent(id)}/preview`, userId ? { asUser: userId } : {});
  },
  remove(id: string) {
    return authClient.request<void>(`/documents/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  summary(id: string, userId: string) {
    return authClient.request<SummaryView>(`/documents/${encodeURIComponent(id)}/summary`, {}, { asUser: userId });
  },
  editSummary(id: string, userId: string, edit: SummaryEdit) {
    return authClient.request<SummaryView>(`/documents/${encodeURIComponent(id)}/summary`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(edit),
    }, { asUser: userId });
  },
  requestSummary(id: string, userId: string) {
    return authClient.request<SummaryView>(`/documents/${encodeURIComponent(id)}/summary`, { method: 'POST' }, { asUser: userId });
  },
};
