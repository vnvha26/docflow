import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_PINNED, citationLink, citationPage, draftText, errorText, isWaiting, matchesMention, mentionAt, mergeTurn, pinDocument, questionError, quoteRange, quotaLeft,
  removeMention, scopeText, sourcesSummary, splitAnswer,
} from './qa.ts';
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
  assert.equal(citationLink(citation), '/review?doc=d1&chunk=c1&quote=Ti%E1%BB%81n+c%E1%BB%8Dc+10.000.000+%C4%91%E1%BB%93ng');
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

test('citation links carry a short quote for chunk sources only', () => {
  const base = { index: 1, source: 'chunk' as const, documentId: 'd1', documentTitle: 'a.txt', chunkId: 'c1', pageFrom: null, pageTo: null };
  assert.equal(citationLink({ ...base, quote: ' Tiền  đặt cọc\n16 triệu ' }), '/review?doc=d1&chunk=c1&quote=Ti%E1%BB%81n+%C4%91%E1%BA%B7t+c%E1%BB%8Dc+16+tri%E1%BB%87u');
  const long = new URLSearchParams(citationLink({ ...base, quote: 'ă'.repeat(400) }).split('?')[1]).get('quote');
  assert.equal(Array.from(long ?? '').length, 160);
  assert.equal(citationLink({ ...base, source: 'summary', chunkId: null, quote: 'x y z' }), '/review?doc=d1');
});

test('quote ranges tolerate spacing, case and tone-mark style and map back to the original text', () => {
  const text = 'Điều 3.\nTiền   đặt cọc là 16.000.000 đồng, hoàn trả trong 15 ngày.';
  const range = quoteRange(text, 'tiền đặt cọc là 16.000.000 đồng');
  assert.ok(range);
  assert.equal(text.slice(range[0], range[1]), 'Tiền   đặt cọc là 16.000.000 đồng');
  const styled = quoteRange('Hoá đơn tháng 10', 'hóa đơn');
  assert.deepEqual(styled, [0, 7]);
  assert.equal(quoteRange(text, 'không có trong đoạn'), null);
  assert.equal(quoteRange(text, 'ab'), null, 'very short quotes are not highlighted');
  const emoji = '😀 Giá thuê 8 triệu';
  const at = quoteRange(emoji, 'giá thuê');
  assert.equal(emoji.slice(at![0], at![1]), 'Giá thuê');
  const nfd = 'Tiê\u0300n nha\u0300.';
  const nfdAt = quoteRange(nfd, 'tiền nhà');
  assert.equal(nfd.slice(nfdAt![0], nfdAt![1]), 'Tiê\u0300n nha\u0300');
});

test('collapsed sources show the count and up to two distinct titles', () => {
  assert.equal(sourcesSummary([{ documentTitle: 'hoa-don-dien.txt' }, { documentTitle: 'hoa-don-dien.txt' }, { documentTitle: 'nuoc.txt' }]), '3 nguồn trích dẫn · hoa-don-dien.txt, nuoc.txt');
  assert.equal(sourcesSummary([{ documentTitle: 'a' }, { documentTitle: 'b' }, { documentTitle: 'c' }, { documentTitle: 'd' }]), '4 nguồn trích dẫn · a, b +2');
  assert.equal(sourcesSummary([{ documentTitle: 'x'.repeat(40) }]), `1 nguồn trích dẫn · ${'x'.repeat(27)}…`);
});

test('mentionAt finds the @ token right before the caret only', () => {
  assert.deepEqual(mentionAt('So sánh @hop', 12), { start: 8, end: 12, query: 'hop' });
  assert.deepEqual(mentionAt('@', 1), { start: 0, end: 1, query: '' });
  assert.equal(mentionAt('email a@b.vn', 12), null);
  assert.equal(mentionAt('So sánh @hop dong', 17), null);
  assert.deepEqual(mentionAt('So sánh @hop dong', 12), { start: 8, end: 12, query: 'hop' });
});

test('removeMention drops the token and joins the rest with one space', () => {
  assert.equal(removeMention('So sánh @hop với', { start: 8, end: 12, query: 'hop' }), 'So sánh với');
  assert.equal(removeMention('@hop', { start: 0, end: 4, query: 'hop' }), '');
});

test('matchesMention ignores accents, case and separators', () => {
  assert.equal(matchesMention('Hợp-đồng thuê nhà.pdf', 'hop dong'), true);
  assert.equal(matchesMention('Hóa đơn điện', 'nuoc'), false);
  assert.equal(matchesMention('Bất kỳ', ''), true);
});

test('pinDocument skips duplicates and stops at the limit', () => {
  let pinned = pinDocument([], { id: 'a', title: 'A' });
  pinned = pinDocument(pinned, { id: 'a', title: 'A' });
  assert.equal(pinned.length, 1);
  for (let index = 0; index < MAX_PINNED + 2; index++) pinned = pinDocument(pinned, { id: `x${index}`, title: 'X' });
  assert.equal(pinned.length, MAX_PINNED);
});

test('draftText hides citation marks, including a half-written one', () => {
  assert.equal(draftText('Tiền điện là 612.300 đồng [1]. Hạn [2'), 'Tiền điện là 612.300 đồng. Hạn');
  assert.equal(draftText(null), '');
});

test('draftText hides the raw [S1] source codes the model writes while streaming', () => {
  assert.equal(draftText('Tiền cọc là 16.000.000 đồng [S2]. Hạn trả [S1, S3] là ngày 5 [s4].'), 'Tiền cọc là 16.000.000 đồng. Hạn trả là ngày 5.');
  assert.equal(draftText('Giá trị hợp đồng [S1][S2] và phạt [S1; S2]'), 'Giá trị hợp đồng và phạt');
  for (const tail of [' [', ' [S', ' [S1', ' [S1,', ' [S1, S']) assert.equal(draftText(`Tiền điện là 612.300 đồng${tail}`), 'Tiền điện là 612.300 đồng');
  assert.equal(draftText('Theo mục [Ghi chú] của tài liệu'), 'Theo mục [Ghi chú] của tài liệu');
});
