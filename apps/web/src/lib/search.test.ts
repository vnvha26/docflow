import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_SEARCH, advancedCount, chunkLink, clearFilters, effectiveSort, filterChips, hasFilters, isTypingTarget, keywordRanges, pageText, paramsFromState,
  presetRange, splitHighlights, stateFromParams, toRequest,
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

test('sort is kept in the URL only when it differs from the default for the current keyword', () => {
  assert.equal(paramsFromState({ ...EMPTY_SEARCH, q: 'điện', sort: 'relevance' }).toString(), 'q=%C4%91i%E1%BB%87n');
  assert.equal(paramsFromState({ ...EMPTY_SEARCH, q: 'điện', sort: 'amountDesc' }).toString(), 'q=%C4%91i%E1%BB%87n&sort=amountDesc');
  assert.equal(paramsFromState({ ...EMPTY_SEARCH, sort: 'newest' }).toString(), '');
  assert.equal(paramsFromState({ ...EMPTY_SEARCH, sort: 'oldest' }).toString(), 'sort=oldest');
  assert.equal(stateFromParams(new URLSearchParams('sort=price')).sort, '');
  assert.equal(stateFromParams(new URLSearchParams('sort=amountAsc')).sort, 'amountAsc');
  assert.equal(effectiveSort({ q: '', sort: 'relevance' }), 'newest');
  assert.equal(effectiveSort({ q: 'x', sort: '' }), 'relevance');
  assert.equal(effectiveSort({ q: '', sort: 'oldest' }), 'oldest');
  assert.equal(clearFilters({ ...EMPTY_SEARCH, q: 'x', sort: 'oldest', docType: 'OTHER' }).sort, 'oldest', 'clearing filters keeps the sort');
});

test('active filter chips describe each filter and clear only their own fields', () => {
  const names = { docType: (code: string) => (code === 'UTILITY_BILL' ? 'Hóa đơn tiện ích' : code), folder: (id: string) => (id === 'none' ? 'Chưa phân loại' : 'Học tập › Học máy') };
  const state = {
    ...EMPTY_SEARCH, docType: 'UTILITY_BILL', folderId: '11111111-1111-4111-8111-111111111111', dateFrom: '2026-12-01', dateTo: '2026-12-31',
    amountMin: '500000', currency: 'VND' as const, counterparty: ' EVN ', fileType: 'pdf' as const,
  };
  const chips = filterChips(state, names, '2026-12-10');
  assert.deepEqual(chips.map((chip) => chip.label), [
    'Hóa đơn tiện ích', 'Học tập › Học máy', 'Tháng này', 'Từ 500.000 đ', 'Tiền tệ: VND', 'Bên liên quan: EVN', 'Định dạng: PDF',
  ]);
  const amount = chips.find((chip) => chip.key === 'amount')!;
  const after = { ...state, ...amount.clear };
  assert.equal(after.amountMin, '');
  assert.equal(after.docType, 'UTILITY_BILL', 'removing one chip keeps the other filters');
  assert.equal(filterChips({ ...EMPTY_SEARCH, dateFrom: '2026-01-05', dateScope: 'uploaded' }, names, '2026-12-10')[0].label, 'Tải lên: Từ 05/01/2026');
  assert.equal(filterChips({ ...EMPTY_SEARCH, amountMin: '1.000', amountMax: '2.000', currency: 'USD' }, names)[0].label, '1.000 – 2.000 USD');
  assert.equal(filterChips({ ...EMPTY_SEARCH, amountMin: '500000' }, names)[0].label, 'Từ 500.000');
  assert.deepEqual(filterChips(EMPTY_SEARCH, names), []);
});

test('chunk links carry the keyword so the review page can highlight it', () => {
  assert.equal(chunkLink('d1', 'c1', ' tiền cọc '), '/review?doc=d1&chunk=c1&hl=ti%E1%BB%81n+c%E1%BB%8Dc');
  assert.equal(chunkLink('d1', 'c1', 'hop dogn', [{ to: 'dong' }]), '/review?doc=d1&chunk=c1&hl=hop+dogn+dong');
  assert.equal(chunkLink('d1', 'c1', ''), '/review?doc=d1&chunk=c1');
  assert.equal(new URLSearchParams(chunkLink('d', 'c', 'x'.repeat(500)).split('?')[1]).get('hl')?.length, 120);
});

test('keyword ranges ignore accents and tone styles and map back to the original text', () => {
  const text = 'Bên B đặt cọc 2 tháng tiền nhà; hoá đơn điện';
  const ranges = keywordRanges(text, 'dat coc hóa đơn');
  assert.deepEqual(ranges.map(([start, end]) => text.slice(start, end)), ['đặt', 'cọc', 'hoá', 'đơn']);
  assert.deepEqual(keywordRanges(text, 'a'), [], 'one-letter words are not highlighted');
  assert.deepEqual(keywordRanges('', 'dat'), []);
});
