import { JsonSchema, nullable } from '../ai/json-schema';
import { FieldDescriptor } from '../document-types/document-types';

export type FieldValue = string | number | null;
export const QUOTE_MAX_CHARS = 280;
const MONEY_MAX = 1e13;

export interface NormalizedField { value: FieldValue; warning?: string }

function valueSchema(field: FieldDescriptor): JsonSchema {
  switch (field.kind) {
    case 'enum': return { type: 'string', enum: (field.enumValues ?? []).map((option) => option.value) };
    case 'money': return { type: 'number' };
    case 'integer': return { type: 'integer' };
    case 'date': return { type: 'string', maxLength: 40 };
    default: return { type: 'string', maxLength: (field.maxLength ?? 200) * 2 };
  }
}

export function extractionSchema(fields: readonly FieldDescriptor[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  for (const field of fields) {
    properties[field.key] = {
      type: 'object',
      properties: { value: nullable(valueSchema(field)), quote: nullable({ type: 'string', maxLength: QUOTE_MAX_CHARS }) },
      required: ['value', 'quote'],
      additionalProperties: false,
    };
  }
  return {
    type: 'object',
    properties: {
      fields: { type: 'object', properties, required: fields.map((field) => field.key), additionalProperties: false },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
    },
    required: ['fields', 'confidence'],
    additionalProperties: false,
  };
}

function validDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2200) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseDate(raw: string): string | null {
  const text = raw.trim();
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (match) return validDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
  if (match) return validDate(Number(match[3]), Number(match[2]), Number(match[1]));
  match = /^ngày\s+(\d{1,2})\s+tháng\s+(\d{1,2})\s+năm\s+(\d{4})$/iu.exec(text);
  if (match) return validDate(Number(match[3]), Number(match[2]), Number(match[1]));
  return null;
}

export function parseMoney(raw: string | number): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const text = raw.replace(/\s|đồng|vnđ|vnd|đ|₫|usd|\$/giu, '');
  if (!text) return null;
  let normalized: string;
  if (/^\d{1,3}([.,]\d{3})+$/.test(text)) normalized = text.replace(/[.,]/g, '');
  else if (/^\d+([.,]\d{1,2})?$/.test(text)) normalized = text.replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(text)) normalized = text.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+\.\d{1,2}$/.test(text)) normalized = text.replace(/,/g, '');
  else return null;
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}

export function normalizeField(field: FieldDescriptor, raw: unknown): NormalizedField {
  if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) return { value: null };
  switch (field.kind) {
    case 'string': {
      if (typeof raw !== 'string' && typeof raw !== 'number') return { value: null, warning: 'Giá trị không phải chữ.' };
      const text = String(raw).normalize('NFC').replace(/\s+/g, ' ').trim();
      const max = field.maxLength ?? 200;
      if (text.length > max) return { value: null, warning: `Dài quá ${max} ký tự.` };
      return { value: text };
    }
    case 'date': {
      const value = typeof raw === 'string' ? parseDate(raw) : null;
      return value ? { value } : { value: null, warning: 'Ngày không hợp lệ.' };
    }
    case 'money': {
      const value = typeof raw === 'string' || typeof raw === 'number' ? parseMoney(raw) : null;
      if (value === null) return { value: null, warning: 'Số tiền không hợp lệ.' };
      if (value < (field.min ?? 0) || value > MONEY_MAX) return { value: null, warning: 'Số tiền nằm ngoài khoảng cho phép.' };
      return { value: Math.round(value * 100) / 100 };
    }
    case 'integer': {
      const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isInteger(value)) return { value: null, warning: 'Cần một số nguyên.' };
      if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) {
        return { value: null, warning: `Cần số từ ${field.min ?? '…'} đến ${field.max ?? '…'}.` };
      }
      return { value };
    }
    case 'enum': {
      const value = typeof raw === 'string' ? raw.trim() : '';
      return (field.enumValues ?? []).some((option) => option.value === value) ? { value } : { value: null, warning: 'Giá trị không nằm trong danh sách.' };
    }
  }
}

export function addMonths(date: string, months: number): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const total = Number(match[1]) * 12 + Number(match[2]) - 1 + months;
  const year = Math.floor(total / 12);
  const month = total % 12 + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return validDate(year, month, Math.min(Number(match[3]), last));
}
