import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  confirmLabel, confirmPayload, movesNotice, newFolderParent, newMoves, reviewRows, runNotice, suggestionLabel, undoNotice,
} from './organize.ts';
import type { OrganizeView, RecentMove, ReviewGroup } from './organize.ts';

const move = (id: string, folderPath: string): RecentMove => ({
  suggestionId: id, documentId: `doc-${id}`, title: `Tệp ${id}`, folderId: `f-${folderPath}`, folderPath, reason: null, appliedAt: '2026-12-02T10:00:00.000Z',
});
const item = (id: string) => ({ suggestionId: id, documentId: `d-${id}`, title: `${id}.pdf`, reason: `vì ${id}`, score: 0.8 });
const existing: ReviewGroup = {
  key: 'folder:f1', kind: 'EXISTING', groupKey: null, folderId: 'f1', folderPath: 'Học kỳ 5 / Giải tích 2', name: null, parentId: null, parentPath: null,
  items: [item('a')],
};
const fresh: ReviewGroup = {
  key: 'new:g1', kind: 'NEW', groupKey: 'g1', folderId: null, folderPath: null, name: 'Chuyến đi Đà Lạt', parentId: 'p1', parentPath: 'Ảnh',
  items: [item('b'), item('c')],
};
const view: OrganizeView = { waiting: 0, review: [existing, fresh], recent: [] };

test('new automatic moves: only those not seen before, and none on the first load', () => {
  assert.deepEqual(newMoves(null, [move('a', 'Giải tích 2')]), [], 'moves made before the page opened are not announced');
  assert.deepEqual(newMoves([move('a', 'X')], [move('a', 'X'), move('b', 'Y')]).map((entry) => entry.suggestionId), ['b']);
  assert.deepEqual(newMoves([move('a', 'X')], []), []);
});

test('the notice groups moves by folder', () => {
  assert.equal(movesNotice([move('a', 'Giải tích 2'), move('b', 'Giải tích 2'), move('c', 'Ảnh / Đà Lạt')]),
    'Đã tự chuyển 2 tệp vào “Giải tích 2”, 1 tệp vào “Ảnh / Đà Lạt”.');
  assert.equal(movesNotice([move('a', 'Hóa đơn')]), 'Đã tự chuyển “Tệp a” vào “Hóa đơn”.');
});

test('review rows: one row per file with where it would go', () => {
  const rows = reviewRows(view);
  assert.deepEqual(rows.map((row) => [row.suggestionId, row.title, row.reason]), [['a', 'a.pdf', 'vì a'], ['b', 'b.pdf', 'vì b'], ['c', 'c.pdf', 'vì c']]);
  assert.equal(suggestionLabel(rows[0], {}), 'Học kỳ 5 / Giải tích 2');
  assert.equal(suggestionLabel(rows[1], {}), 'Ảnh / Chuyến đi Đà Lạt (thư mục mới)');
  assert.equal(suggestionLabel(rows[2], { g1: 'Đà Lạt 2026' }), 'Ảnh / Đà Lạt 2026 (thư mục mới)', 'a renamed new folder shows its new name');
  assert.deepEqual(reviewRows(null), []);
});

test('confirm payload: each file follows the suggestion, goes to a chosen folder, or stays; renamed new folders are sent once', () => {
  const rows = reviewRows(view);
  const payload = confirmPayload(rows, { a: 'folder:f9', c: 'skip' }, { g1: '  Đà Lạt 2026 ' });
  assert.deepEqual(payload, {
    items: [
      { suggestionId: 'a', action: 'folder', folderId: 'f9' },
      { suggestionId: 'b', action: 'suggested' },
      { suggestionId: 'c', action: 'skip' },
    ],
    newFolders: [{ groupKey: 'g1', name: 'Đà Lạt 2026', parentId: 'p1' }],
  });
  assert.deepEqual(confirmPayload(rows, {}, {}).newFolders, [], 'an untouched name is not sent');
  assert.deepEqual(confirmPayload(rows, { b: 'skip', c: 'skip' }, { g1: 'X' }).newFolders, [], 'no file goes to the new folder: nothing to rename');
});

test('undo messages', () => {
  assert.equal(undoNotice({ undone: 2, skipped: 0 }), 'Đã đưa 2 tệp về “Chưa phân loại”.');
  assert.equal(undoNotice({ undone: 1, skipped: 1 }), 'Đã đưa 1 tệp về “Chưa phân loại”. 1 tệp đã được bạn chuyển chỗ khác nên giữ nguyên.');
  assert.equal(undoNotice({ undone: 0, skipped: 1 }), 'Tệp đã được bạn chuyển chỗ khác nên giữ nguyên.');
});

test('confirm button label tells how many files move and how many stay', () => {
  const rows = reviewRows(view);
  assert.equal(confirmLabel([], {}), 'Xác nhận');
  assert.equal(confirmLabel([rows[0]], {}), 'Xếp tệp này');
  assert.equal(confirmLabel([rows[0]], { a: 'skip' }), 'Giữ ở “Chưa phân loại”');
  assert.equal(confirmLabel(rows, {}), 'Xếp 3 tệp');
  assert.equal(confirmLabel(rows, { c: 'skip' }), 'Xếp 2 tệp · giữ lại 1');
  assert.equal(confirmLabel(rows, { a: 'skip', b: 'skip', c: 'skip' }), 'Giữ nguyên 3 tệp');
});

test('changing the parent of a suggested new folder updates the label and sends newFolders even without renaming', () => {
  const rows = reviewRows(view);
  const paths = new Map([['p1', 'Ảnh'], ['p2', 'Tài liệu cá nhân']]);
  assert.equal(newFolderParent(rows[1].group, {}), 'p1');
  assert.equal(newFolderParent(rows[1].group, { g1: null }), null);
  assert.equal(suggestionLabel(rows[1], {}, { g1: 'p2' }, paths), 'Tài liệu cá nhân / Chuyến đi Đà Lạt (thư mục mới)');
  assert.equal(suggestionLabel(rows[1], {}, { g1: null }, paths), 'Chuyến đi Đà Lạt (thư mục mới)');
  assert.deepEqual(confirmPayload(rows, {}, {}, { g1: null }).newFolders, [
    { groupKey: 'g1', name: 'Chuyến đi Đà Lạt', parentId: null },
  ]);
  assert.deepEqual(confirmPayload(rows, {}, {}, { g1: 'p1' }).newFolders, [], 'unchanged parent is not sent');
  assert.equal(runNotice({ queued: 3, skipped: 0 }), 'Đang đọc và phân loại 3 tài liệu…');
  assert.equal(runNotice({ queued: 0, skipped: 2 }), 'Các tài liệu đã chọn đều đã nằm trong thư mục.');
  assert.equal(runNotice({ queued: 0, skipped: 0 }), 'Không có tài liệu nào chưa phân loại cần xếp.');
});
