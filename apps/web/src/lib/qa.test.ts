import { test } from 'node:test';
import assert from 'node:assert/strict';
import { citationLink, citationPage, errorText, isWaiting, mergeTurn, questionError, quotaLeft, scopeText, splitAnswer } from './qa.ts';
import type { Citation, Turn } from './qa.ts';

const citation: Citation = {
  index: 1, source: 'chunk', documentId: 'd1', documentTitle: 'Hợp đồng', chunkId: 'c1', pageFrom: 2, pageTo: 3, quote: 'Tiền cọc 10.000.000 đồng',
};

const turn = (patch: Partial<Turn>): Turn => ({
  id: 't1', conversationId: 'c', turnNumber: 1, question: 'Tiền cọc?', status: 'PENDING', answer: null, citations: [], retrievalMode: null,
  errorCode: null, createdAt: '2026-12-09T00:00:00Z', answeredAt: null, ...patch,
});

test('answers are split into plain text and known citation markers only', () => {
  assert.deepEqual(splitAnswer('Cọc 10 triệu [1]. Hạn [2][7].', [1, 2]), [
    { kind: 'text', text: 'Cọc 10 triệu ' }, { kind: 'cite', index: 1 }, { kind: 'text', text: '. Hạn ' }, { kind: 'cite', index: 2 }, { kind: 'text', text: '[7].' },
  ]);
  const html = splitAnswer('<img src=x onerror=alert(1)> [1]', [1]);
  assert.equal(html[0].kind, 'text', 'markup stays text and is rendered as text, never as HTML');
  assert.deepEqual(splitAnswer('', []), []);
});

test('citation helpers build page labels and review links', () => {
  assert.equal(citationPage(citation), 'trang 2–3');
  assert.equal(citationPage({ pageFrom: 4, pageTo: 4 }), 'trang 4');
  assert.equal(citationPage({ pageFrom: null, pageTo: null }), null);
  assert.equal(citationLink(citation), '/review?doc=d1&chunk=c1');
  assert.equal(citationLink({ ...citation, chunkId: null }), '/review?doc=d1');
});

test('scope labels, error texts and quota', () => {
  assert.equal(scopeText({ scope: 'ALL', documentId: null, docType: null, folderId: null, label: null, unavailable: false }), 'Tất cả tài liệu');
  assert.equal(scopeText({ scope: 'DOCUMENT', documentId: 'd1', docType: null, folderId: null, label: 'Hợp đồng', unavailable: false }), 'Tài liệu: Hợp đồng');
  assert.equal(scopeText({ scope: 'FOLDER', documentId: null, docType: null, folderId: 'f', label: null, unavailable: true }), 'Thư mục');
  assert.match(errorText('DOCUMENT_NOT_READY'), /đang được đọc/);
  assert.match(errorText('SOMETHING_ELSE'), /Vui lòng thử lại/);
  assert.equal(quotaLeft({ used: 41, limit: 40, windowMinutes: 60 }), 0);
  assert.equal(quotaLeft(null), null);
});

test('questions are validated and turns merged in order while one is waiting', () => {
  assert.equal(questionError(' a '), 'Câu hỏi quá ngắn.');
  assert.match(questionError('x'.repeat(1_001)) ?? '', /tối đa/);
  assert.equal(questionError('Tiền cọc?'), null);
  const first = turn({ status: 'ANSWERED', answer: 'Cọc [1].' });
  const second = turn({ id: 't2', turnNumber: 2 });
  const merged = mergeTurn([second], first);
  assert.deepEqual(merged.map((item) => item.id), ['t1', 't2']);
  assert.equal(isWaiting(merged), true);
  assert.equal(isWaiting(mergeTurn(merged, { ...second, status: 'NOT_FOUND' })), false);
});
