import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_SEARCH, advancedCount, clearFilters, hasFilters, isTypingTarget, pageText, paramsFromState, presetRange, splitHighlights, stateFromParams, toRequest,
} from './search.ts';

test('search state round-trips through the URL and drops invalid values', () => {
  const state = { ...EMPTY_SEARCH, q: ' hóa đơn ', docType: 'UTILITY_BILL', fileType: 'pdf' as const, dateFrom: '2026-12-01', dateTo: '2026-12-31', dateScope: 'uploaded' as const, currency: 'VND' as const };
  const params = paramsFromState(state);
  assert.equal(params.toString(), 'q=h%C3%B3a+%C4%91%C6%A1n&docType=UTILITY_BILL&fileType=pdf&dateFrom=2026-12-01&dateTo=2026-12-31&dateScope=uploaded&currency=VND');
  assert.deepEqual(stateFromParams(params), { ...state, q: 'hóa đơn' });
  const junk = stateFromParams(new URLSearchParams('fileType=exe&docType=bad&folderId=not-a-uuid&dateFrom=12/01/2026&dateTo=2026-02-30&currency=EUR&mode=x&q=' + 'a'.repeat(400)));
  assert.deepEqual([junk.fileType, junk.docType, junk.folderId, junk.dateFrom, junk.dateTo, junk.currency, junk.mode, junk.q.length], ['', '', '', '', '', '', 'hybrid', 300]);
  const validFolders = [
    stateFromParams(new URLSearchParams('folderId=none')).folderId,
    stateFromParams(new URLSearchParams('folderId=11111111-1111-4111-8111-111111111111')).folderId,
  ];
  assert.deepEqual(validFolders, ['none', '11111111-1111-4111-8111-111111111111']);
  assert.equal(paramsFromState({ ...EMPTY_SEARCH, dateScope: 'uploaded' }).toString(), '', 'the date scope only matters with a date');
});

test('money and date filters are validated before calling the API', () => {
  const ok = toRequest({ ...EMPTY_SEARCH, amountMin: '500.000', amountMax: '1.000.000 đ' });
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.params.get('amountMin'), '500000');
  assert.equal(ok.params.get('amountMax'), '1000000');
  const bad = toRequest({ ...EMPTY_SEARCH, amountMin: '2.000.000', amountMax: '1.000', dateFrom: '2026-12-31', dateTo: '2026-12-01' });
  assert.ok(bad.errors.amountMax);
  assert.ok(bad.errors.dateTo);
  assert.ok(toRequest({ ...EMPTY_SEARCH, amountMin: 'abc' }).errors.amountMin);
  assert.ok(toRequest({ ...EMPTY_SEARCH, amountMin: '-100' }).errors.amountMin);
});

test('clearing filters keeps the active keyword and search mode', () => {
  const cleared = clearFilters({
    ...EMPTY_SEARCH, q: 'tiền điện', mode: 'keyword', docType: 'UTILITY_BILL', folderId: 'none', dateFrom: '2026-12-01', amountMin: '500000',
  });
  assert.deepEqual(cleared, { ...EMPTY_SEARCH, q: 'tiền điện', mode: 'keyword' });
});

test('advanced filter count and presets', () => {
  assert.equal(advancedCount(EMPTY_SEARCH), 0);
  assert.equal(hasFilters(EMPTY_SEARCH), false);
  assert.equal(advancedCount({ ...EMPTY_SEARCH, dateFrom: '2026-01-01', counterparty: 'EVN', docType: 'X' }), 2);
  assert.equal(hasFilters({ ...EMPTY_SEARCH, folderId: 'none' }), true);
  assert.deepEqual(presetRange('next30', '2026-12-08'), { dateFrom: '2026-12-08', dateTo: '2027-01-06' });
  assert.deepEqual(presetRange('month', '2028-02-10'), { dateFrom: '2028-02-01', dateTo: '2028-02-29' });
  assert.deepEqual(presetRange('year', '2026-12-08'), { dateFrom: '2026-01-01', dateTo: '2026-12-31' });
});

test('highlights split plain text into marked segments safely', () => {
  assert.deepEqual(splitHighlights('Hóa đơn tiền điện', [[8, 12], [0, 3]]), [
    { text: 'Hóa', mark: true }, { text: ' đơn ', mark: false }, { text: 'tiền', mark: true }, { text: ' điện', mark: false },
  ]);
  assert.deepEqual(splitHighlights('<b>x</b>', [[3, 4]]), [{ text: '<b>', mark: false }, { text: 'x', mark: true }, { text: '</b>', mark: false }]);
  assert.deepEqual(splitHighlights('abc', [[2, 99], [1, 2], [5, 4]]), [{ text: 'a', mark: false }, { text: 'b', mark: true }, { text: 'c', mark: true }]);
  assert.deepEqual(splitHighlights('', []), [{ text: '', mark: false }]);
});

test('page labels and typing targets', () => {
  assert.equal(pageText({ pageFrom: 3, pageTo: 3 }), 'Trang 3');
  assert.equal(pageText({ pageFrom: 3, pageTo: 4 }), 'Trang 3–4');
  assert.equal(pageText({ pageFrom: null, pageTo: null }), null);
  assert.equal(isTypingTarget({ tagName: 'INPUT', isContentEditable: false } as unknown as EventTarget), true);
  assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget), false);
  assert.equal(isTypingTarget(null), false);
});
