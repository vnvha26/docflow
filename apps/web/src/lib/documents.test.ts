import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canAskDocument, canSummarizeDocument, canViewOriginal, DOCX_MIME, fileBadgeKind, fileBadgeText, fileTypeLabel, formatBytes, infoLine, isChanging,
  isProblemDocument, isProcessing, matchesFilters, MAX_UPLOAD_BYTES, photoView, precheck, problemMessage, splitItems, summaryButtonMeta, summaryEdit,
  summaryForm, summaryState, titleProblem,
} from './documents.ts';
import type { DocumentFilters, DocumentStatus, DocumentSummary, DocumentTypeFilter, PhotoDetails, SummaryView } from './documents.ts';

const doc = (patch: Partial<DocumentSummary> = {}): DocumentSummary => ({
  id: '00000000-0000-4000-8000-000000000001', title: 'Hợp đồng', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z',
  typeCode: null, folderId: null, status: 'SUCCEEDED', problem: null, file: { name: 'a.pdf', mimeType: 'application/pdf', byteSize: 1000 },
  originalAvailable: true, originalDeleting: false, pageCount: null, summaryStatus: null, organizing: false, ...patch,
});
const file = (mimeType: string) => ({ name: 'a', mimeType, byteSize: 1 });
const STATUSES: DocumentStatus[] = ['PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'UNSUPPORTED'];

test('filters: by file type; no filter keeps everything', () => {
  const mimes: Record<DocumentTypeFilter, string[]> = {
    pdf: ['application/pdf'], docx: [DOCX_MIME], txt: ['text/plain'], md: ['text/markdown'], image: ['image/png', 'image/jpeg', 'image/webp'],
  };
  for (const [type, own] of Object.entries(mimes) as [DocumentTypeFilter, string[]][]) {
    for (const other of Object.values(mimes).flat()) {
      assert.equal(matchesFilters(doc({ file: file(other) }), { type }), own.includes(other), `${type} vs ${other}`);
    }
  }
  const empty: DocumentFilters = {};
  for (const status of STATUSES) assert.equal(matchesFilters(doc({ status }), empty), true);
  assert.equal(matchesFilters(doc({ file: file('image/png') }), { type: 'pdf' }), false);
});

test('info line: type, pages, then size once read or the reading state; a missing original is flagged', () => {
  assert.equal(infoLine(doc({ pageCount: 3, file: { name: 'a.pdf', mimeType: 'application/pdf', byteSize: 1258291 } })), 'PDF · 3 trang · 1,2 MB');
  assert.equal(infoLine(doc({ file: file(DOCX_MIME), status: 'PENDING' })), 'DOCX · Chờ đọc nội dung…');
  assert.equal(infoLine(doc({ file: file('text/plain'), status: 'PROCESSING', pageCount: 0 })), 'TXT · Đang đọc nội dung…');
  assert.equal(infoLine(doc({ status: 'UNSUPPORTED' })), 'PDF · Không đọc được');
  assert.equal(infoLine(doc({ pageCount: 2, originalAvailable: false })), 'PDF · 2 trang · 1000 B', 'there is no separate "original" state any more');
  assert.equal(infoLine(doc({ originalAvailable: false, originalDeleting: true })), 'PDF · 1000 B', 'still being deleted: the page shows that separately');
  assert.equal(infoLine(doc({ status: 'PENDING', originalAvailable: false })), 'PDF · Chờ đọc nội dung…');
  assert.match(infoLine(doc({ pageCount: 1200 })), /^PDF · 1[.\s ]?200 trang · /);
  assert.equal(fileTypeLabel(doc({ file: file('application/zip') })), 'TỆP');
  assert.equal(infoLine(doc({ file: { name: 'a.md', mimeType: 'text/markdown', byteSize: 2048 } })), 'Markdown · 2,0 KB');
  assert.equal(infoLine(doc({ file: { name: 'a.jpg', mimeType: 'image/jpeg', byteSize: 2048 }, status: 'UNSUPPORTED', problem: 'IMAGE_NO_TEXT' })), 'Ảnh JPG · 2,0 KB',
    'an image is not an error: it simply has no text yet');
});

test('problem message: only for unread files whose details are kept; unknown codes get a general hint', () => {
  assert.equal(problemMessage(doc()), null);
  assert.equal(problemMessage(doc({ status: 'PENDING', problem: 'NO_TEXT_LAYER' })), null);
  assert.match(problemMessage(doc({ status: 'UNSUPPORTED', problem: 'NO_TEXT_LAYER' })) ?? '', /ảnh scan/);
  assert.match(problemMessage(doc({ status: 'UNSUPPORTED', problem: 'NO_DOCUMENT_TEXT' })) ?? '', /chỉ có hình ảnh/);
  assert.match(problemMessage(doc({ status: 'FAILED', problem: 'OCR_UNAVAILABLE' })) ?? '', /tự đọc lại/);
  assert.match(problemMessage(doc({ status: 'UNSUPPORTED', problem: 'SOMETHING_NEW' })) ?? '', /^Không đọc được nội dung/);
  assert.match(problemMessage(doc({ status: 'FAILED', problem: null })) ?? '', /Tải lại đúng tệp này/);
  assert.match(problemMessage(doc({ status: 'FAILED', problem: 'SOURCE_UNAVAILABLE' })) ?? '', /Bản tạm/);
  assert.equal(problemMessage(doc({ status: 'UNSUPPORTED', problem: 'IMAGE_NO_TEXT', file: file('image/png') })), null);
});

test('the page keeps asking while a file is being read or its original is being deleted', () => {
  assert.deepEqual(STATUSES.filter((status) => isProcessing({ status })), ['PENDING', 'PROCESSING']);
  assert.equal(isChanging(doc()), false);
  assert.equal(isChanging(doc({ status: 'PENDING' })), true);
  assert.equal(isChanging(doc({ originalDeleting: true })), true);
});

test('the original can be viewed only while it is stored and the type has a viewer', () => {
  for (const mimeType of ['application/pdf', 'text/plain', 'text/markdown', DOCX_MIME, 'image/png', 'image/jpeg', 'image/webp']) {
    assert.equal(canViewOriginal(doc({ file: file(mimeType) })), true, mimeType);
    assert.equal(canViewOriginal(doc({ file: file(mimeType), originalAvailable: false })), false, mimeType);
  }
  assert.equal(canViewOriginal(doc({ file: file('image/svg+xml') })), false);
});

test('precheck: extension, emptiness and the size limit, with the limit itself allowed', () => {
  const pick = (name: string, size: number) => ({ name, size }) as File;
  assert.equal(precheck(pick('hop-dong.pdf', 10)), null);
  assert.equal(precheck(pick('HOP-DONG.DOCX', 10)), null);
  assert.equal(precheck(pick('ghi.chu.txt', MAX_UPLOAD_BYTES)), null);
  for (const name of ['anh.png', 'ANH.JPEG', 'a.jpg', 'a.webp', 'ghi-chu.md', 'readme.markdown']) assert.equal(precheck(pick(name, 10)), null, name);
  assert.equal(precheck(pick('logo.svg', 10)), 'Chỉ hỗ trợ tệp PDF, DOCX, TXT, Markdown và ảnh PNG, JPG, WebP.');
  assert.equal(precheck(pick('bang.xlsx', 10)), 'Chỉ hỗ trợ tệp PDF, DOCX, TXT, Markdown và ảnh PNG, JPG, WebP.');
  assert.equal(precheck(pick('pdf', 10)), 'Chỉ hỗ trợ tệp PDF, DOCX, TXT, Markdown và ảnh PNG, JPG, WebP.');
  assert.equal(precheck(pick('khong-duoi', 10)), 'Chỉ hỗ trợ tệp PDF, DOCX, TXT, Markdown và ảnh PNG, JPG, WebP.');
  assert.equal(precheck(pick('rong.txt', 0)), 'Tệp rỗng, không có gì để lưu.');
  assert.equal(precheck(pick('to.pdf', MAX_UPLOAD_BYTES + 1)), 'Tệp vượt quá 50 MB.');
});

test('sizes are shown in the nearest unit', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1536), '1,5 KB');
  assert.equal(formatBytes(20 * 1024), '20 KB');
  assert.equal(formatBytes(150e6), '143,1 MB');
  assert.equal(formatBytes(1024 ** 3), '1,00 GB');
});

test('filters: a folder view keeps only that folder, "none" only unfiled documents', () => {
  const inside = doc({ folderId: 'f1' });
  assert.equal(matchesFilters(inside, { folder: 'f1' }), true);
  assert.equal(matchesFilters(inside, { folder: 'f2' }), false);
  assert.equal(matchesFilters(inside, { folder: 'none' }), false);
  assert.equal(matchesFilters(doc(), { folder: 'none' }), true);
  assert.equal(matchesFilters(doc(), { folder: 'f1' }), false);
  assert.equal(matchesFilters(inside, {}), true);
  assert.equal(matchesFilters(inside, { folder: 'f1', type: 'docx' }), false);
});

test('a document name must not be blank or longer than 255 characters', () => {
  assert.equal(titleProblem('Hợp đồng'), null);
  assert.equal(titleProblem('x'.repeat(255)), null);
  assert.equal(titleProblem('   '), 'Nhập tên tài liệu.');
  assert.equal(titleProblem('x'.repeat(256)), 'Tên tài liệu không được vượt quá 255 ký tự.');
});

test('summary dialog state: ready text, work in progress, failures with retry, and documents without text', () => {
  const view = (patch: Partial<SummaryView> = {}): SummaryView => ({ status: 'NONE', text: null, keyPoints: [], details: null, partial: false, problem: null, canRequest: false, editedAt: null, updatedAt: null, ...patch });
  assert.deepEqual(summaryState(view({ status: 'READY', text: 'Hợp đồng.', keyPoints: ['a'], partial: true }), doc()), { kind: 'ready', text: 'Hợp đồng.', keyPoints: ['a'], partial: true, photo: null });
  assert.equal(summaryState(view({ status: 'PENDING' }), doc()).kind, 'working');
  assert.equal(summaryState(view(), doc({ status: 'PROCESSING' })).kind, 'working', 'waits for reading to finish');
  const failed = summaryState(view({ status: 'FAILED', problem: 'AI_UNAVAILABLE', canRequest: true }), doc());
  assert.equal(failed.kind === 'missing' && failed.canRequest, true);
  assert.match(failed.kind === 'missing' ? failed.message : '', /máy chủ AI/);
  const noText = summaryState(view({ status: 'FAILED', problem: 'NO_TEXT' }), doc());
  assert.match(noText.kind === 'missing' ? noText.message : '', /không còn nội dung chữ/);
  assert.deepEqual(summaryState(view({ canRequest: true }), doc()), { kind: 'missing', message: 'Tài liệu chưa có tóm tắt.', canRequest: true });
  assert.deepEqual(summaryState(view(), doc({ status: 'UNSUPPORTED', problem: 'IMAGE_NO_TEXT' })),
    { kind: 'missing', message: 'Tài liệu này không có nội dung chữ nên không tóm tắt được.', canRequest: false });
});

test('photo description: short facts, the people note and lists are shown in Vietnamese, empty fields are left out', () => {
  const details: PhotoDetails = {
    setting: 'outdoor', place: 'bãi biển', peopleCount: 2, people: 'hai người lớn đang đi dạo', weather: 'sunny', timeOfDay: 'dawn_dusk',
    mainObjects: ['sóng biển', 'cát'], tags: ['biển', 'du lịch'],
  };
  assert.deepEqual(photoView(details), {
    facts: [
      { label: 'Không gian', value: 'Ngoài trời' }, { label: 'Địa điểm', value: 'bãi biển' }, { label: 'Số người', value: '2 người' },
      { label: 'Thời tiết', value: 'Nắng' }, { label: 'Thời điểm', value: 'Bình minh / hoàng hôn' },
    ],
    people: 'hai người lớn đang đi dạo',
    lists: [{ label: 'Chủ thể chính', items: ['sóng biển', 'cát'] }, { label: 'Từ khóa', items: ['biển', 'du lịch'] }],
  });
  const empty = photoView({ ...details, setting: 'unknown', place: null, peopleCount: 0, people: 'x', weather: null, timeOfDay: 'unknown', mainObjects: [], tags: [] });
  assert.deepEqual(empty, { facts: [{ label: 'Số người', value: 'Không có người' }], people: null, lists: [] });
  const view: SummaryView = { status: 'READY', text: 'Hai người đi dạo trên bãi biển.', keyPoints: [], details, partial: false, problem: null, canRequest: false, editedAt: null, updatedAt: null };
  const photo = doc({ status: 'UNSUPPORTED', problem: 'IMAGE_NO_TEXT', file: file('image/jpeg') });
  const ready = summaryState(view, photo);
  assert.equal(ready.kind === 'ready' && ready.photo?.facts.length, 5);
  assert.deepEqual(summaryState({ ...view, status: 'PENDING', text: null, details: null }, photo), { kind: 'working', message: 'Đang mô tả ảnh…' });
  assert.deepEqual(summaryState({ ...view, status: 'NONE', text: null, details: null, canRequest: true }, photo), { kind: 'missing', message: 'Ảnh chưa có mô tả.', canRequest: true });
  const gone = summaryState({ ...view, status: 'FAILED', text: null, details: null, problem: 'NO_SOURCE' }, photo);
  assert.match(gone.kind === 'missing' ? gone.message : '', /không còn bản gốc/);
});

test('editing a summary: the form starts from what is shown, empty or too long text is refused, and a photo sends its template back', () => {
  const at = '2026-11-26T10:00:00.000Z';
  const text: SummaryView = {
    status: 'READY', text: 'Hợp đồng thuê nhà.', keyPoints: ['Tiền thuê 8 triệu', 'Hạn 15/12'], details: null, partial: false, problem: null,
    canRequest: false, editedAt: null, updatedAt: at,
  };
  const form = summaryForm(text);
  assert.equal(form.keyPoints, 'Tiền thuê 8 triệu\nHạn 15/12');
  const saved = summaryEdit({ ...form, text: '  Hợp đồng thuê căn hộ.  ', keyPoints: 'Tiền thuê 8 triệu\n\n  Cọc 16 triệu ' }, text, false);
  assert.deepEqual(saved, { edit: { text: 'Hợp đồng thuê căn hộ.', keyPoints: ['Tiền thuê 8 triệu', 'Cọc 16 triệu'], details: null, expectedUpdatedAt: at } });
  assert.deepEqual(summaryEdit({ ...form, text: '   ' }, text, false), { errors: { text: 'Tóm tắt không được để trống.' } });
  assert.ok('errors' in summaryEdit({ ...form, keyPoints: Array(11).fill('ý').join('\n') }, text, false));

  const details: PhotoDetails = { setting: 'outdoor', place: 'bãi biển', peopleCount: 2, people: 'hai người', weather: 'sunny', timeOfDay: 'day', mainObjects: ['sóng'], tags: ['biển'] };
  const photo: SummaryView = { ...text, text: 'Hai người trên bãi biển.', keyPoints: [], details };
  const photoForm = summaryForm(photo);
  assert.deepEqual([photoForm.peopleCount, photoForm.mainObjects, photoForm.weather], ['2', 'sóng', 'sunny']);
  const changed = summaryEdit({ ...photoForm, setting: 'indoor', peopleCount: '', mainObjects: 'ghế, bàn, ghế,  ', tags: 'nhà\nbữa tối' }, photo, true);
  assert.deepEqual('edit' in changed && changed.edit.details, {
    setting: 'indoor', place: 'bãi biển', peopleCount: null, people: null, weather: null, timeOfDay: 'day', mainObjects: ['ghế', 'bàn'], tags: ['nhà', 'bữa tối'],
  });
  assert.deepEqual(summaryEdit({ ...photoForm, peopleCount: '2.5' }, photo, true), { errors: { peopleCount: 'Số người là số nguyên từ 0 đến 10.000.' } });
  assert.deepEqual(splitItems('a, b,a\n c', 2), ['a', 'b']);
  const none: SummaryView = { ...text, status: 'NONE', text: null, keyPoints: [], updatedAt: null };
  const fresh = summaryEdit({ ...summaryForm(none), text: 'Tự viết.' }, none, false);
  assert.equal('edit' in fresh && fresh.edit.expectedUpdatedAt, null, 'writing the first summary expects none to exist');
});

test('a document waiting to be organized says so and keeps being refreshed', () => {
  assert.equal(infoLine(doc({ organizing: true })), 'PDF · 1000 B · Đang chờ phân loại');
  assert.equal(isChanging(doc({ organizing: true })), true);
  assert.equal(isChanging(doc()), false);
});

test('file badges and summary button state reflect each file type and AI status', () => {
  assert.deepEqual(
    ['application/pdf', DOCX_MIME, 'text/plain', 'text/markdown', 'image/png', 'image/jpeg', 'image/webp', 'application/zip']
      .map((mime) => [fileBadgeKind(doc({ file: file(mime) })), fileBadgeText(doc({ file: file(mime) }))]),
    [['pdf', 'PDF'], ['docx', 'DOCX'], ['txt', 'TXT'], ['md', 'MD'], ['image', 'PNG'], ['image', 'JPG'], ['image', 'WEBP'], ['file', 'TỆP']],
  );
  assert.equal(summaryButtonMeta(doc({ summaryStatus: null })).tone, 'idle');
  assert.equal(summaryButtonMeta(doc({ summaryStatus: 'READY' })).tone, 'ready');
  assert.equal(summaryButtonMeta(doc({ summaryStatus: 'PENDING' })).tone, 'pending');
  assert.equal(summaryButtonMeta(doc({ summaryStatus: 'FAILED' })).tone, 'failed');
  const photo = doc({ problem: 'IMAGE_NO_TEXT', summaryStatus: 'READY' });
  assert.equal(summaryButtonMeta(photo).shortLabel, 'Mô tả');
  assert.match(summaryButtonMeta(photo).title, /mô tả ảnh/);
});

test('filters: by business type, with UNCLASSIFIED for documents that have none yet', () => {
  assert.equal(matchesFilters(doc({ typeCode: 'UTILITY_BILL' }), { docType: 'UTILITY_BILL' }), true);
  assert.equal(matchesFilters(doc({ typeCode: 'OTHER' }), { docType: 'UTILITY_BILL' }), false);
  assert.equal(matchesFilters(doc({ typeCode: null }), { docType: 'UTILITY_BILL' }), false);
  assert.equal(matchesFilters(doc({ typeCode: null }), { docType: 'UNCLASSIFIED' }), true);
  assert.equal(matchesFilters(doc({ typeCode: 'OTHER' }), { docType: 'UNCLASSIFIED' }), false);
});

test('info line: a known business type comes first', () => {
  assert.equal(infoLine(doc({ pageCount: 1 }), 'Hóa đơn tiện ích'), 'Hóa đơn tiện ích · PDF · 1 trang · 1000 B');
  assert.equal(infoLine(doc({ pageCount: 1 }), null), 'PDF · 1 trang · 1000 B');
});

test('the page keeps asking while a freshly read document still waits for its type', () => {
  assert.equal(isChanging(doc({ typeCode: null, summaryStatus: 'PENDING' })), true);
  assert.equal(isChanging(doc({ typeCode: 'OTHER', summaryStatus: 'PENDING' })), false);
  assert.equal(isChanging(doc({ typeCode: null, summaryStatus: 'READY' })), false, 'an old document without a type is not polled forever');
  assert.equal(isChanging(doc({ typeCode: null, summaryStatus: 'PENDING', status: 'UNSUPPORTED', problem: 'IMAGE_NO_TEXT' })), false, 'a photo never gets a type');
});

test('state filters and action guards distinguish unread OCR failures from ordinary photos and ready documents', () => {
  const ready = doc({ summaryStatus: 'READY' });
  const pendingReview = doc({ extractionStatus: 'PENDING' });
  const processing = doc({ status: 'PROCESSING' });
  const ocrFailed = doc({ status: 'FAILED', problem: 'OCR_UNAVAILABLE', file: file('image/jpeg') });
  const photo = doc({ status: 'UNSUPPORTED', problem: 'IMAGE_NO_TEXT', file: file('image/jpeg') });

  assert.equal(isProblemDocument(ocrFailed), true);
  assert.equal(isProblemDocument(photo), false);
  assert.equal(isProblemDocument(ready), false);

  assert.equal(matchesFilters(pendingReview, { state: 'review' }), true);
  assert.equal(matchesFilters(ready, { state: 'review' }), false);
  assert.equal(matchesFilters(processing, { state: 'processing' }), true);
  assert.equal(matchesFilters(ready, { state: 'processing' }), false);
  assert.equal(matchesFilters(ocrFailed, { state: 'problem' }), true);
  assert.equal(matchesFilters(photo, { state: 'problem' }), false);

  assert.equal(canSummarizeDocument(ocrFailed), false);
  assert.equal(canAskDocument(ocrFailed), false);
  assert.equal(canAskDocument({ ...ocrFailed, extractionStatus: 'CONFIRMED' }), true);
  assert.equal(canSummarizeDocument(photo), true);
  assert.equal(canAskDocument(photo), true);
  assert.equal(canSummarizeDocument(ready), true);
  assert.equal(canAskDocument(ready), true);
});
