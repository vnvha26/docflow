import { createHash } from 'node:crypto';
import type { JsonSchema } from '../ai/json-schema';
import type { PlanDoc, PlanFolder } from './organize-plan';

export const EMBED_INPUT_MAX = 8_000;
export const EXCERPT_CHARS = 2_000;

export interface EmbeddingSource {
  title: string;
  summary: { text: string | null; keyPoints: unknown; details: unknown } | null;
  excerpt: string | null;
  mimeType?: string;
}

const MIME_LABELS: Record<string, string> = {
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Tài liệu Word (DOCX)',
  'text/plain': 'Văn bản (TXT)',
  'text/markdown': 'Markdown',
  'image/png': 'Ảnh chụp (PNG)',
  'image/jpeg': 'Ảnh chụp (JPG)',
  'image/webp': 'Ảnh chụp (WebP)',
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : [];

const field = (details: unknown, key: string): unknown =>
  details && typeof details === 'object' && !Array.isArray(details) ? (details as Record<string, unknown>)[key] : undefined;

export function embeddingInput(source: EmbeddingSource): string {
  const lines = [`Tên: ${source.title.replace(/_+/g, ' ').trim()}`];
  const kind = source.mimeType ? MIME_LABELS[source.mimeType] : undefined;
  if (kind) lines.push(`Loại tệp: ${kind}`);
  const summary = source.summary?.text?.trim();
  if (summary) {
    lines.push(`Tóm tắt: ${summary}`);
    const points = strings(source.summary?.keyPoints);
    if (points.length) lines.push(`Điểm chính: ${points.join('; ')}`);
    const details = source.summary?.details;
    const place = field(details, 'place');
    if (typeof place === 'string' && place.trim()) lines.push(`Địa điểm: ${place.trim()}`);
    const objects = strings(field(details, 'mainObjects'));
    if (objects.length) lines.push(`Chủ thể: ${objects.join(', ')}`);
    const tags = strings(field(details, 'tags'));
    if (tags.length) lines.push(`Từ khóa: ${tags.join(', ')}`);
  } else if (source.excerpt?.trim()) {
    lines.push(`Nội dung: ${source.excerpt.trim().slice(0, EXCERPT_CHARS)}`);
  }
  return lines.join('\n').slice(0, EMBED_INPUT_MAX);
}

export function inputHash(model: string, text: string): string {
  return createHash('sha256').update(`${model}\n${text}`).digest('hex');
}

export function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

export function parseVector(text: string): number[] {
  return text.replace(/^\[|\]$/g, '').split(',').filter(Boolean).map(Number);
}

export const PICK_PROMPT_VERSION = 'o2';
export const NAME_LIMIT = 60;

export const PICK_INSTRUCTIONS = [
  'Nhiệm vụ: chọn thư mục phù hợp nhất để xếp tài liệu, trong danh sách thư mục cho sẵn (mã F1, F2, ...).',
  'Chỉ chọn khi tài liệu thật sự cùng chủ đề và phù hợp loại tệp với thư mục: cùng môn học, cùng dự án, cùng sự kiện hoặc chuyến đi, cùng loại giấy tờ.',
  'Không thư mục nào hợp thì choice = "NONE". Chỉ đặt sure = true khi gần như chắc chắn và không nhầm với thư mục tương tự khác.',
  'reason: một câu tiếng Việt ngắn giải thích vì sao, không nhắc tới mã thư mục.',
].join(' ');

export const NAME_INSTRUCTIONS = [
  `Nhiệm vụ: đặt tên tiếng Việt ngắn (tối đa ${NAME_LIMIT} ký tự) cho một thư mục mới chứa các tài liệu dưới đây, nêu chủ đề chung của chúng`,
  '(ví dụ tên môn học, tên chuyến đi, tên dự án). Không dùng dấu gạch chéo, không đặt tên chung chung như "Tài liệu" hay "Khác", tránh trùng tên thư mục đã có.',
  'parent: mã thư mục cha phù hợp trong danh sách cho sẵn, hoặc "ROOT" nếu nên đặt ở ngoài cùng.',
].join(' ');

const codes = (count: number) => Array.from({ length: count }, (_, index) => `F${index + 1}`);

export function pickSchema(count: number): JsonSchema {
  return {
    type: 'object',
    properties: {
      choice: { type: 'string', enum: [...codes(count), 'NONE'] },
      sure: { type: 'boolean' },
      reason: { type: 'string', maxLength: 200 },
    },
    required: ['choice', 'sure', 'reason'],
    additionalProperties: false,
  };
}

export function nameSchema(count: number): JsonSchema {
  return {
    type: 'object',
    properties: {
      name: { type: 'string', maxLength: NAME_LIMIT },
      parent: { type: 'string', enum: ['ROOT', ...codes(count)] },
    },
    required: ['name', 'parent'],
    additionalProperties: false,
  };
}

const describeFolder = (folder: Pick<PlanFolder, 'path' | 'purpose' | 'samples'>, index: number) => [
  `F${index + 1}: ${folder.path}`,
  ...(folder.purpose ? [`mục đích: ${folder.purpose}`] : []),
  ...(folder.samples.length ? [`ví dụ: ${folder.samples.join(', ')}`] : []),
].join(' — ');

export function pickInput(doc: PlanDoc, choices: readonly PlanFolder[]): string {
  return `Tài liệu cần xếp:\n${doc.text}\n\nCác thư mục có thể chọn:\n${choices.map(describeFolder).join('\n')}`;
}

export function nameInput(docs: readonly PlanDoc[], parents: readonly PlanFolder[]): string {
  const list = docs.map((doc, index) => `Tài liệu ${index + 1}:\n${doc.text}`).join('\n\n');
  const folders = parents.length ? parents.map(describeFolder).join('\n') : '(chưa có thư mục nào)';
  return `${list}\n\nCác thư mục có thể làm thư mục cha:\n${folders}`;
}

export function folderInput(folder: { path: string; purpose: string | null }): string {
  return [`Thư mục: ${folder.path}`, ...(folder.purpose ? [`Mục đích: ${folder.purpose}`] : [])].join('\n');
}
