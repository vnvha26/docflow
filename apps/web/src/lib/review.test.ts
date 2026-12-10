import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DocumentTypeField } from './document-types.ts';
import {
  actionLine, confidenceLabel, evidenceNote, formatDay, formatMoney, formatMoneyInput, fromForm, highlight, initialPaneMode, inlineOriginalKind, leadLabel, pageLabel,
  parseMoneyInput, recurrenceLabel, sameForm, toForm,
} from './review.ts';
import type { Evidence } from './review.ts';

const FIELDS: DocumentTypeField[] = [
  { key: 'dueDate', label: 'Hạn thanh toán', kind: 'date', description: '' },
  { key: 'totalAmount', label: 'Tổng tiền', kind: 'money', description: '', currencyField: 'currency' },
  { key: 'paymentDayOfMonth', label: 'Ngày đóng tiền', kind: 'integer', description: '', min: 1, max: 31 },
  { key: 'currency', label: 'Tiền tệ', kind: 'enum', description: '', enumValues: [{ value: 'VND', label: 'VND' }] },
  { key: 'providerName', label: 'Đơn vị', kind: 'string', description: '' },
];

const grounded: Evidence = { grounded: true, quote: 'Tổng tiền: 523.000 VNĐ', chunkId: 'c1', chunkOrdinal: 0, pageFrom: 2, pageTo: 2, charStart: 10, charEnd: 31 };

test('money is shown with Vietnamese grouping and read back from what people type', () => {
  assert.equal(formatMoneyInput(8_000_000), '8.000.000');
  assert.equal(formatMoneyInput(12.5), '12,5');
  assert.equal(formatMoney(523000, 'VND'), '523.000 ₫');
  assert.equal(formatMoney(15, 'USD'), '15 USD');
  assert.equal(parseMoneyInput('8.000.000'), 8_000_000);
  assert.equal(parseMoneyInput('8,500,000'), 8_500_000);
  assert.equal(parseMoneyInput('523.000 đ'), 523_000);
  assert.equal(parseMoneyInput('$1,200.50'), 1200.5);
  assert.equal(parseMoneyInput('800 USD'), 800);
  assert.equal(parseMoneyInput('1.234,5'), 1234.5);
  assert.equal(parseMoneyInput('523000'), 523_000);
  assert.equal(parseMoneyInput('12,50'), 12.5);
  assert.equal(parseMoneyInput(''), null);
  assert.ok(Number.isNaN(parseMoneyInput('năm trăm')!));
  assert.ok(Number.isNaN(parseMoneyInput('-500')!));
});

test('a form round-trips stored values and reports bad input per field', () => {
  const form = toForm(FIELDS, { dueDate: '2026-11-15', totalAmount: 523000, paymentDayOfMonth: 5, currency: 'VND', providerName: null });
  assert.deepEqual(form, { dueDate: '2026-11-15', totalAmount: '523.000', paymentDayOfMonth: '5', currency: 'VND', providerName: '' });
  assert.deepEqual(fromForm(FIELDS, form), { values: { dueDate: '2026-11-15', totalAmount: 523000, paymentDayOfMonth: 5, currency: 'VND', providerName: null }, errors: {} });
  const bad = fromForm(FIELDS, { ...form, totalAmount: 'abc', paymentDayOfMonth: '40', providerName: '  EVN  ' });
  assert.deepEqual(bad.errors, { totalAmount: 'Số tiền không hợp lệ.', paymentDayOfMonth: 'Cần số từ 1 đến 31.' });
  assert.deepEqual(fromForm(FIELDS, { ...form, totalAmount: '-100' }).errors, { totalAmount: 'Số tiền không hợp lệ.' });
  assert.equal(bad.values.providerName, 'EVN');
  assert.deepEqual(fromForm([{ ...FIELDS[4], required: true }], {}).errors, { providerName: 'Nhập đơn vị.' });
  assert.deepEqual(toForm(FIELDS, null).totalAmount, '');
  assert.ok(sameForm({ a: ' x ' }, { a: 'x', b: '' }));
  assert.ok(!sameForm({ a: 'x' }, { a: 'y' }));
});

test('evidence notes say where a value came from, or ask the user to check it', () => {
  assert.deepEqual(evidenceNote(grounded, true), { tone: 'grounded', text: 'Trang 2: «Tổng tiền: 523.000 VNĐ»' });
  assert.deepEqual(evidenceNote({ ...grounded, pageFrom: null }, true).text, '«Tổng tiền: 523.000 VNĐ»');
  assert.equal(evidenceNote({ ...grounded, grounded: false, quote: null, derived: true }, true).tone, 'derived');
  assert.equal(evidenceNote(undefined, true).tone, 'unverified');
  assert.equal(evidenceNote(undefined, false).tone, 'none');
  assert.deepEqual(evidenceNote({ ...grounded, grounded: false, quote: null, validationWarning: 'Ngày không hợp lệ.' }, false), {
    tone: 'warning', text: 'AI đọc được giá trị không hợp lệ: Ngày không hợp lệ.',
  });
});

test('reminder lines read naturally', () => {
  assert.deepEqual([leadLabel(10080), leadLabel(4320), leadLabel(0), leadLabel(120), leadLabel(45)], ['trước 7 ngày', 'trước 3 ngày', 'đúng ngày', 'trước 2 giờ', 'trước 45 phút']);
  assert.equal(recurrenceLabel('FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=5'), 'Hằng tháng, ngày 5');
  assert.equal(recurrenceLabel('FREQ=MONTHLY;INTERVAL=3'), '3 tháng một lần');
  assert.equal(recurrenceLabel('FREQ=YEARLY;INTERVAL=1'), 'Hằng năm');
  assert.equal(recurrenceLabel(null), null);
  assert.equal(actionLine({ amount: 523000, currency: 'VND', recurrence: null, leadMinutes: [10080, 4320, 0] }, ['2026-11-15']),
    '523.000 ₫ · Hạn 15/11/2026 · Nhắc trước 7 ngày, trước 3 ngày, đúng ngày');
  assert.equal(actionLine({ amount: null, currency: null, recurrence: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=5', leadMinutes: [] }, ['2027-01-05', '2027-02-05']),
    'Hằng tháng, ngày 5 · Kỳ tới 05/01/2027, 05/02/2027');
  assert.equal(formatDay('2027-01-05'), '05/01/2027');
  assert.equal(formatDay(null), '');
  assert.equal(confidenceLabel(0.876), '88% chắc chắn');
  assert.equal(confidenceLabel(null), 'Nhập tay');
});

test('the quoted text is highlighted inside its chunk, even when the quote crosses the chunk edge', () => {
  const chunk = { id: 'c1', ordinal: 0, content: 'Hóa đơn. Tổng tiền: 523.000 VNĐ.', pageFrom: 1, pageTo: 1, charStart: 100, charEnd: 132 };
  assert.deepEqual(highlight(chunk, 109, 131), ['Hóa đơn. ', 'Tổng tiền: 523.000 VNĐ', '.']);
  assert.deepEqual(highlight(chunk, 90, 104), ['', 'Hóa ', 'đơn. Tổng tiền: 523.000 VNĐ.']);
  assert.deepEqual(highlight(chunk, 200, 210), [chunk.content, '', '']);
  assert.deepEqual(highlight(chunk, null, null), [chunk.content, '', '']);
  assert.equal(pageLabel(chunk), 'Trang 1');
  assert.equal(pageLabel({ pageFrom: 2, pageTo: 3 }), 'Trang 2–3');
  assert.equal(pageLabel({ pageFrom: null, pageTo: null }), null);
});

test('review pane picks the original by default unless a specific text chunk is targeted or no original exists', () => {
  assert.equal(initialPaneMode(true, null), 'original');
  assert.equal(initialPaneMode(true, 'chunk-1'), 'text');
  assert.equal(initialPaneMode(false, null), 'text');
  assert.equal(inlineOriginalKind('application/pdf'), 'pdf');
  assert.equal(inlineOriginalKind('image/jpeg'), 'image');
  assert.equal(inlineOriginalKind('image/webp'), 'image');
  assert.equal(inlineOriginalKind('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'docx');
  assert.equal(inlineOriginalKind('text/plain'), 'text');
  assert.equal(inlineOriginalKind('text/markdown'), 'text');
  assert.equal(inlineOriginalKind('application/octet-stream'), 'unsupported');
});
