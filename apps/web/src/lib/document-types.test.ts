import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docTypeLabel, docTypeOptions, OTHER_TYPE, typeName, UNCLASSIFIED } from './document-types.ts';
import type { DocumentTypeInfo } from './document-types.ts';

const types: DocumentTypeInfo[] = [
  { code: 'UTILITY_BILL', name: 'Hóa đơn tiện ích', schemaVersion: 1, fields: [] },
  { code: 'RENTAL_CONTRACT', name: 'Hợp đồng thuê nhà', schemaVersion: 1, fields: [] },
  { code: OTHER_TYPE, name: 'Tài liệu khác', schemaVersion: 1, fields: [] },
];

test('a business type is named on the document line, but not OTHER, an unknown code or no type', () => {
  assert.equal(typeName(types, 'UTILITY_BILL'), 'Hóa đơn tiện ích');
  assert.equal(typeName(types, OTHER_TYPE), null);
  assert.equal(typeName(types, 'GONE'), null);
  assert.equal(typeName(types, null), null);
  assert.equal(typeName([], 'UTILITY_BILL'), null);
});

test('the type filter lists every type in order, then documents not yet typed; its label follows the choice', () => {
  assert.deepEqual(docTypeOptions(types), [
    { value: 'UTILITY_BILL', label: 'Hóa đơn tiện ích' },
    { value: 'RENTAL_CONTRACT', label: 'Hợp đồng thuê nhà' },
    { value: OTHER_TYPE, label: 'Tài liệu khác' },
    { value: UNCLASSIFIED, label: 'Chưa nhận loại' },
  ]);
  assert.equal(docTypeLabel(types, undefined), 'Tất cả');
  assert.equal(docTypeLabel(types, 'RENTAL_CONTRACT'), 'Hợp đồng thuê nhà');
  assert.equal(docTypeLabel(types, UNCLASSIFIED), 'Chưa nhận loại');
  assert.equal(docTypeLabel(types, 'GONE'), 'GONE');
});
