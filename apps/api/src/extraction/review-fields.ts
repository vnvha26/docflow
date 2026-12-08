import { FieldDescriptor } from '../document-types/document-types';
import { FieldValue, normalizeField } from './field-schema';

export interface CheckedFields { values: Record<string, FieldValue>; errors: Record<string, string> }

const ORDERED_DATES: readonly [string, string, string][] = [
  ['startDate', 'endDate', 'Ngày hết hạn phải sau ngày bắt đầu.'],
  ['purchaseDate', 'warrantyEndDate', 'Ngày hết bảo hành phải sau ngày mua.'],
];

export function checkFields(fields: readonly FieldDescriptor[], input: Record<string, unknown>): CheckedFields {
  const values: Record<string, FieldValue> = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const normalized = normalizeField(field, input[field.key]);
    values[field.key] = normalized.value;
    if (normalized.warning) errors[field.key] = normalized.warning;
    else if (field.required && normalized.value === null) errors[field.key] = `Nhập ${field.label.toLowerCase()}.`;
  }
  for (const [from, to, message] of ORDERED_DATES) {
    const start = values[from];
    const end = values[to];
    if (typeof start === 'string' && typeof end === 'string' && end < start && !errors[to]) errors[to] = message;
  }
  for (const field of fields) {
    if (field.kind !== 'money' || !field.currencyField || values[field.key] === null) continue;
    if (values[field.currencyField] === null && fields.some((other) => other.key === field.currencyField)) values[field.currencyField] = 'VND';
  }
  return { values, errors };
}

export function readFields(raw: unknown): Record<string, FieldValue> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const values: Record<string, FieldValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' || typeof value === 'number' || value === null) values[key] = value;
  }
  return values;
}

export function formatMoney(amount: number, currency: FieldValue): string {
  const code = typeof currency === 'string' && currency ? currency : 'VND';
  const text = amount.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
  return code === 'VND' ? `${text} ₫` : `${text} ${code}`;
}

export function formatDay(value: FieldValue): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-');
  return `${day}/${month}/${year}`;
}

export function headline(typeCode: string | null, fields: Record<string, FieldValue>): string | null {
  const parts: (string | null)[] = [];
  const amount = (key: string) => (typeof fields[key] === 'number' ? formatMoney(fields[key] as number, fields.currency) : null);
  const labelled = (prefix: string, key: string) => {
    const day = formatDay(fields[key]);
    return day ? `${prefix} ${day}` : null;
  };
  switch (typeCode) {
    case 'UTILITY_BILL':
      parts.push(amount('totalAmount'), fields.paymentStatus === 'PAID' ? 'Đã thanh toán' : labelled('Hạn', 'dueDate'));
      break;
    case 'RENTAL_CONTRACT': {
      const rent = amount('monthlyRent');
      parts.push(rent ? `${rent}/tháng` : null, labelled('Hết hạn', 'endDate'));
      break;
    }
    case 'WARRANTY_PURCHASE':
      parts.push(typeof fields.itemName === 'string' ? fields.itemName : null, labelled('Bảo hành đến', 'warrantyEndDate'));
      break;
    default:
      return null;
  }
  const text = parts.filter((part): part is string => !!part).join(' · ');
  return text ? (text.length > 160 ? `${text.slice(0, 159)}…` : text) : null;
}
