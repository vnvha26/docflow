import { FieldDescriptor } from '../document-types/document-types';
import { addMonths, FieldValue, normalizeField, QUOTE_MAX_CHARS } from './field-schema';
import { Evidence, EvidenceChunk, placeChunks, quoteSupports, resolveQuote, UNGROUNDED } from './evidence-resolver';

export const EXTRACT_PROMPT_VERSION = 'e1';
export const EXTRACT_GAP = '\n[...]\n';
export const UNGROUNDED_PENALTY = 0.75;
const HEAD_CHUNKS = 2;
const TAIL_CHUNKS = 1;

export interface ExtractOutput { fields: Record<string, { value: unknown; quote: unknown } | undefined>; confidence: number }
export interface FieldEvidence extends Evidence { validationWarning?: string; derived?: boolean }
export interface ExtractionResult {
  fields: Record<string, FieldValue>;
  evidence: Record<string, FieldEvidence>;
  confidence: number;
}

const KEYWORDS = [
  'thanh toán', 'tổng tiền', 'tổng cộng', 'số tiền', 'hạn', 'giá thuê', 'tiền thuê', 'đặt cọc', 'tiền cọc', 'thời hạn', 'báo trước',
  'gia hạn', 'chấm dứt', 'bảo hành', 'ngày', 'kỳ', 'mã khách hàng', 'bên a', 'bên b', 'bên cho thuê', 'bên thuê', 'địa chỉ', 'serial', 'model',
  'hóa đơn', 'vnđ', 'đồng',
];

function score(content: string): number {
  const lower = content.toLowerCase();
  let total = 0;
  for (const word of KEYWORDS) {
    let from = 0;
    for (let at = lower.indexOf(word, from); at >= 0; at = lower.indexOf(word, from)) { total++; from = at + word.length; }
  }
  total += (content.match(/\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,3}(?:[.,]\d{3})+/g) ?? []).length * 2;
  return total / Math.max(1, Math.sqrt(content.length / 500));
}

export function selectWindow(chunks: readonly EvidenceChunk[], limit: number): string {
  const ordered = [...chunks].sort((a, b) => a.ordinal - b.ordinal);
  const full = placeChunks(ordered);
  if (full.length <= limit) return full;
  const keep = new Set<number>();
  let used = 0;
  const take = (index: number) => {
    if (keep.has(index)) return true;
    const cost = ordered[index].content.length + EXTRACT_GAP.length;
    if (used + cost > limit) return false;
    keep.add(index);
    used += cost;
    return true;
  };
  for (let index = 0; index < Math.min(HEAD_CHUNKS, ordered.length); index++) take(index);
  for (let index = Math.max(0, ordered.length - TAIL_CHUNKS); index < ordered.length; index++) take(index);
  const ranked = ordered.map((chunk, index) => ({ index, score: score(chunk.content) })).sort((a, b) => b.score - a.score || a.index - b.index);
  for (const item of ranked) take(item.index);
  const picked = [...keep].sort((a, b) => a - b);
  if (!picked.length && ordered.length) {
    const end = limit > 0 && (full.charCodeAt(limit) & 0xfc00) === 0xdc00 ? limit - 1 : limit;
    return full.slice(0, Math.max(0, end));
  }
  let text = '';
  let previous = -2;
  for (const index of picked) {
    const chunk = ordered[index];
    const before = previous >= 0 ? ordered[previous] : null;
    if (before && index === previous + 1 && chunk.charStart < before.charEnd) text += chunk.content.slice(before.charEnd - chunk.charStart);
    else text += (text ? (index === previous + 1 ? '\n' : EXTRACT_GAP) : '') + chunk.content;
    previous = index;
  }
  return text;
}

export function extractInput(title: string, text: string): string {
  const name = title.replace(/\.[A-Za-z0-9]{1,8}$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `Tên tệp: ${name}\n\n${text}`;
}

function describe(field: FieldDescriptor): string {
  const kind = field.kind === 'date' ? 'ngày, ghi dạng YYYY-MM-DD'
    : field.kind === 'money' ? 'số tiền, ghi là số (ví dụ 523000 cho "523.000 đ")'
      : field.kind === 'integer' ? `số nguyên${field.min !== undefined ? ` từ ${field.min}` : ''}${field.max !== undefined ? ` đến ${field.max}` : ''}`
        : field.kind === 'enum' ? `một trong: ${(field.enumValues ?? []).map((option) => `${option.value} (${option.label})`).join(', ')}`
          : `chữ, tối đa ${field.maxLength ?? 200} ký tự`;
  return `- ${field.key} — ${field.label}: ${field.description} Kiểu: ${kind}.`;
}

export function extractInstructions(typeName: string, fields: readonly FieldDescriptor[]): string {
  return [
    `Tài liệu là "${typeName}". Trích các trường sau từ tài liệu:`,
    ...fields.map(describe),
    'Với mỗi trường trả {"value": ..., "quote": ...}:',
    '- Chỉ lấy thông tin ghi rõ trong tài liệu; không suy đoán, không tự tính. Không có thì "value": null và "quote": null.',
    `- "quote": chép nguyên văn một cụm ngắn trong tài liệu chứa giá trị đó (tối đa ${QUOTE_MAX_CHARS} ký tự), không sửa chữ, không thêm chữ.`,
    '- Ngày ghi YYYY-MM-DD (ví dụ "15/11/2026" thành "2026-11-15"). Số tiền ghi là số, không kèm đơn vị.',
    '"confidence": mức chắc chắn chung từ 0 đến 1 cho toàn bộ kết quả.',
  ].join('\n');
}

const VND_HINT = /(₫|vnđ|vnd|đồng|\d\s*đ(?!\p{L}))/iu;
const USD_HINT = /(\$|(?<!\p{L})usd(?!\p{L}))/iu;

export function buildResult(
  fields: readonly FieldDescriptor[], output: Partial<ExtractOutput>, chunks: readonly EvidenceChunk[],
): ExtractionResult {
  const full = placeChunks(chunks);
  const values: Record<string, FieldValue> = {};
  const evidence: Record<string, FieldEvidence> = {};
  let ungrounded = false;
  for (const field of fields) {
    const raw = output.fields?.[field.key];
    const normalized = normalizeField(field, raw?.value);
    values[field.key] = normalized.value;
    if (normalized.value === null) {
      if (normalized.warning) evidence[field.key] = { ...UNGROUNDED, validationWarning: normalized.warning };
      continue;
    }
    const found = resolveQuote(chunks, full, typeof raw?.quote === 'string' ? raw.quote : null);
    const supported = found.grounded && quoteSupports(field.kind, normalized.value, found.quote ?? '');
    if (!supported) ungrounded = true;
    evidence[field.key] = supported
      ? found
      : found.grounded
        ? { ...found, grounded: false, validationWarning: 'Đoạn trích không chứa giá trị này.' }
        : UNGROUNDED;
  }
  for (const field of fields) {
    if (field.kind !== 'money' || !field.currencyField || values[field.key] === null || (values[field.currencyField] !== undefined && values[field.currencyField] !== null)) continue;
    const item = evidence[field.key];
    if (!item?.grounded) continue;
    const quote = item.quote ?? '';
    const currency = VND_HINT.test(quote) ? 'VND' : USD_HINT.test(quote) ? 'USD' : null;
    const currencyField = fields.find((other) => other.key === field.currencyField);
    if (currency && currencyField?.enumValues?.some((option) => option.value === currency)) {
      values[field.currencyField] = currency;
      evidence[field.currencyField] = { ...item, derived: true };
    }
  }
  const keys = new Set(fields.map((field) => field.key));
  if (keys.has('warrantyEndDate') && keys.has('purchaseDate') && keys.has('warrantyMonths')
    && values.warrantyEndDate === null && typeof values.purchaseDate === 'string' && typeof values.warrantyMonths === 'number') {
    const derived = addMonths(values.purchaseDate, values.warrantyMonths);
    if (derived) {
      values.warrantyEndDate = derived;
      evidence.warrantyEndDate = { ...UNGROUNDED, derived: true };
    }
  }
  const base = typeof output.confidence === 'number' && Number.isFinite(output.confidence) ? Math.min(1, Math.max(0, output.confidence)) : 0;
  const confidence = Math.round(base * (ungrounded ? UNGROUNDED_PENALTY : 1) * 1000) / 1000;
  return { fields: values, evidence, confidence };
}
