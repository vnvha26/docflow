import { JsonSchema } from '../ai/json-schema';
import { OTHER_TYPE } from '../document-types/document-types';

export const CLASSIFY_PROMPT_VERSION = 'c1';
export const CLASSIFY_FULL_LIMIT = 10_000;
export const CLASSIFY_HEAD = 7_000;
export const CLASSIFY_TAIL = 3_000;
export const CLASSIFY_REASON_CHARS = 240;
export const CLASSIFY_GAP = '\n[...]\n';

export interface ClassifyOutput { typeCode: string; confidence: number; reason: string }
export interface TypeChoice { code: string; name: string; hint: string }
export interface ClassifyDecision { typeCode: string; confidence: number; accepted: boolean }

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function headOf(text: string, length: number): string {
  const end = isLowSurrogate(text.charCodeAt(length)) ? length - 1 : length;
  return text.slice(0, end);
}

function tailOf(text: string, length: number): string {
  const start = text.length - length;
  return text.slice(isLowSurrogate(text.charCodeAt(start)) ? start + 1 : start);
}

export function classifyExcerpt(text: string): string {
  if (text.length <= CLASSIFY_FULL_LIMIT) return text;
  return `${headOf(text, CLASSIFY_HEAD)}${CLASSIFY_GAP}${tailOf(text, CLASSIFY_TAIL)}`;
}

export function classifyInput(title: string, text: string): string {
  const name = title.replace(/\.[A-Za-z0-9]{1,8}$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `Tên tệp: ${name}\n\n${classifyExcerpt(text)}`;
}

export function classifySchema(codes: readonly string[]): JsonSchema {
  return {
    type: 'object',
    properties: {
      typeCode: { type: 'string', enum: [...codes] },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      reason: { type: 'string', maxLength: CLASSIFY_REASON_CHARS },
    },
    required: ['typeCode', 'confidence', 'reason'],
    additionalProperties: false,
  };
}

export function classifyInstructions(types: readonly TypeChoice[]): string {
  const list = types.map((type) => `- ${type.code} (${type.name}): ${type.hint}`).join('\n');
  return [
    'Xác định loại nghiệp vụ của tài liệu. Chỉ chọn một mã trong danh sách:',
    list,
    `Chọn ${OTHER_TYPE} khi tài liệu không khớp rõ ràng với loại nào, khi chỉ nhắc tới loại đó (ví dụ bài viết, giáo trình nói về hóa đơn) hoặc khi không đủ thông tin.`,
    '"confidence": mức chắc chắn từ 0 đến 1; chỉ từ 0.8 trở lên khi tài liệu chính là loại đó và có các dấu hiệu rõ (tiêu đề, bên liên quan, số tiền, ngày).',
    `"reason": một câu tiếng Việt ngắn nêu dấu hiệu chính, tối đa ${CLASSIFY_REASON_CHARS} ký tự.`,
  ].join('\n');
}

export function decideType(output: Partial<ClassifyOutput>, codes: readonly string[], min: number): ClassifyDecision {
  const raw = typeof output.confidence === 'number' && Number.isFinite(output.confidence) ? output.confidence : 0;
  const confidence = Math.round(Math.min(1, Math.max(0, raw)) * 1000) / 1000;
  const known = typeof output.typeCode === 'string' && codes.includes(output.typeCode);
  if (!known || output.typeCode === OTHER_TYPE || confidence < min) return { typeCode: OTHER_TYPE, confidence, accepted: false };
  return { typeCode: output.typeCode as string, confidence, accepted: true };
}
