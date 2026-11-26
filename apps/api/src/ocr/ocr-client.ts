import { Inject, Injectable, Logger } from '@nestjs/common';
import { API_CONFIG, OcrConfig } from '../config';

export type OcrInput = 'pdf' | 'image';

export type OcrErrorCode = 'OCR_UNAVAILABLE' | 'OCR_REJECTED' | 'OCR_BAD_OUTPUT' | 'OCR_INVALID_FILE';

export interface OcrPage { text: string; photo: boolean }

export class OcrError extends Error {
  constructor(readonly code: OcrErrorCode, readonly detail: string) {
    super(code);
    this.name = 'OcrError';
  }
}

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const RETRYABLE_STATUS = new Set([408, 409, 425, 429]);

const IMAGE_LABELS = new Set(['image', 'chart', 'figure', 'header_image', 'footer_image']);
const PHOTO_IMAGE_SHARE = 0.6;
const PHOTO_TEXT_SHARE = 0.1;

export function isPhotoPage(pruned: unknown): boolean {
  const page = pruned as { width?: unknown; height?: unknown; layout_det_res?: { boxes?: unknown } } | null;
  const width = Number(page?.width);
  const height = Number(page?.height);
  const boxes = page?.layout_det_res?.boxes;
  if (!(width > 0) || !(height > 0) || !Array.isArray(boxes)) return false;
  let image = 0;
  let text = 0;
  for (const box of boxes as { label?: unknown; coordinate?: unknown }[]) {
    const corners = Array.isArray(box?.coordinate) ? box.coordinate.map(Number) : [];
    if (corners.length !== 4 || corners.some((value) => !Number.isFinite(value))) continue;
    const share = (Math.max(0, corners[2] - corners[0]) * Math.max(0, corners[3] - corners[1])) / (width * height);
    if (IMAGE_LABELS.has(String(box.label))) image += share;
    else text += share;
  }
  return Math.min(image, 1) >= PHOTO_IMAGE_SHARE && text < PHOTO_TEXT_SHARE;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (match, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? match;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : match;
  });
}

export function ocrMarkdownToText(markdown: string): string {
  return decodeEntities(markdown
    .replace(/<\s*\/t[dh]\s*>\s*<\s*t[dh]\b[^>]*>/gi, ' | ')
    .replace(/<\s*(\/tr|br|\/p|\/div|\/table)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/^#{1,6}[ \t]+/gm, ''));
}

@Injectable()
export class OcrClient {
  private readonly logger = new Logger(OcrClient.name);
  private readonly config: OcrConfig;

  constructor(@Inject(API_CONFIG) settings: { ocr: OcrConfig }) {
    this.config = settings.ocr;
  }

  get enabled(): boolean {
    return Boolean(this.config.baseUrl);
  }

  get maxPages(): number {
    return this.config.maxPages;
  }

  async read(file: Buffer, input: OcrInput, signal?: AbortSignal): Promise<OcrPage[]> {
    if (!this.config.baseUrl) throw new OcrError('OCR_UNAVAILABLE', 'chưa cấu hình OCR_BASE_URL');
    const started = Date.now();
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const body = JSON.stringify({
      file: file.toString('base64'),
      fileType: input === 'pdf' ? 0 : 1,
      visualize: false,
      returnMarkdownImages: false,
      prettifyMarkdown: true,
    });
    let response: Response;
    try {
      response = await fetch(`${this.config.baseUrl}/layout-parsing`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new OcrError('OCR_UNAVAILABLE', timeout.aborted ? `quá ${this.config.timeoutMs} ms` : 'không kết nối được');
    }
    let text: string;
    try {
      text = await readLimited(response);
    } catch (error) {
      if (error instanceof OcrError) throw error;
      if (signal?.aborted) throw error;
      throw new OcrError('OCR_UNAVAILABLE', timeout.aborted ? `quá ${this.config.timeoutMs} ms` : 'mất kết nối khi đọc trả lời');
    }
    if (response.status === 422) throw new OcrError('OCR_INVALID_FILE', 'HTTP 422');
    if (!response.ok) {
      const retryable = response.status >= 500 || RETRYABLE_STATUS.has(response.status);
      throw new OcrError(retryable ? 'OCR_UNAVAILABLE' : 'OCR_REJECTED', `HTTP ${response.status}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new OcrError('OCR_BAD_OUTPUT', 'trả lời không phải JSON');
    }
    const pages = pagesOf(parsed);
    if (!pages) throw new OcrError('OCR_BAD_OUTPUT', 'thiếu layoutParsingResults[].markdown.text');
    const photos = pages.filter((page) => page.photo).length;
    this.logger.log(`OCR ${input}: ${pages.length} trang (${photos} ảnh thường), ${Date.now() - started} ms.`);
    return pages.map((page) => ({ photo: page.photo, text: page.photo ? '' : ocrMarkdownToText(page.text) }));
  }
}

function pagesOf(body: unknown): OcrPage[] | null {
  const root = body as { errorCode?: unknown; result?: { layoutParsingResults?: unknown } } | null;
  if (typeof root !== 'object' || root === null || (root.errorCode !== undefined && root.errorCode !== 0)) return null;
  const results = root.result?.layoutParsingResults;
  if (!Array.isArray(results) || !results.length) return null;
  const pages: OcrPage[] = [];
  for (const item of results) {
    const page = item as { prunedResult?: unknown; markdown?: { text?: unknown } } | null;
    const text = page?.markdown?.text;
    if (typeof text !== 'string') return null;
    pages.push({ text, photo: isPhotoPage(page?.prunedResult) });
  }
  return pages;
}

async function readLimited(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new OcrError('OCR_BAD_OUTPUT', 'trả lời quá lớn');
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}
