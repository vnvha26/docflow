import { Inject, Injectable, Logger } from '@nestjs/common';
import { API_CONFIG, ApiConfig, RerankConfig } from '../config';
import { QaSource } from './qa-text';

const PREFIX = '<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n';
const SUFFIX = '<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n';
const INSTRUCT = 'Given a question in Vietnamese about the user\'s personal documents, judge whether the document passage contains information that helps answer the question';
const MISSING_LOGPROB = -30;
const MAX_RESPONSE_CHARS = 256 * 1024;
export const RERANK_PASSAGE_CHARS = 1_600;
const KIND_LABEL: Record<QaSource['kind'], string> = { chunk: 'Đoạn văn', summary: 'Tóm tắt', fields: 'Thông tin đã xác nhận' };

export interface TokenLogprob { token: string; logprob: number }

const plain = (text: string) => text.replace(/<\|/g, '<').replace(/\|>/g, '>');

export function rerankPrompt(query: string, passage: string): string {
  return `${PREFIX}<Instruct>: ${INSTRUCT}\n<Query>: ${plain(query)}\n<Document>: ${plain(passage)}${SUFFIX}`;
}

export function rerankPassage(source: Pick<QaSource, 'kind' | 'documentTitle' | 'text'>): string {
  const text = source.text.length > RERANK_PASSAGE_CHARS ? `${source.text.slice(0, RERANK_PASSAGE_CHARS)}…` : source.text;
  return `Tài liệu: ${source.documentTitle}\n${KIND_LABEL[source.kind]}:\n${text}`;
}

export function yesProbability(top: readonly TokenLogprob[]): number | null {
  const best = (word: string) => {
    let value = -Infinity;
    for (const item of top) {
      if (item.token.trim().toLowerCase() === word && Number.isFinite(item.logprob)) value = Math.max(value, item.logprob);
    }
    return value;
  };
  const yes = best('yes');
  const no = best('no');
  if (yes === -Infinity && no === -Infinity) return null;
  const a = Math.exp(Math.max(yes, MISSING_LOGPROB));
  const b = Math.exp(Math.max(no, MISSING_LOGPROB));
  return a / (a + b);
}

export interface RerankPlan { maxChunks: number; maxChars: number; minScore: number; keepDocuments: readonly string[] }

export function applyRerank(sources: readonly QaSource[], scores: readonly number[], plan: RerankPlan): QaSource[] {
  const scored = sources.map((source, index) => ({ source, score: scores[index] ?? 0, index }));
  const order = [...scored].sort((a, b) => b.score - a.score || a.index - b.index);
  const passing = order.filter((item) => item.score >= plan.minScore);
  const kept = new Set((passing.length ? passing : order.slice(0, 1)).map((item) => item.index));
  for (const documentId of plan.keepDocuments) {
    const best = order.find((item) => item.source.documentId === documentId);
    if (best) kept.add(best.index);
  }
  const result: QaSource[] = [];
  let chunks = 0;
  let total = 0;
  for (const item of order) {
    if (!kept.has(item.index)) continue;
    if (item.source.kind === 'chunk' && chunks >= plan.maxChunks) continue;
    if (total + item.source.text.length > plan.maxChars) continue;
    if (item.source.kind === 'chunk') chunks++;
    total += item.source.text.length;
    result.push(item.source);
  }
  return result.map((source, index) => ({ ...source, id: `S${index + 1}` }));
}

async function pool<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

@Injectable()
export class QaRerankService {
  private readonly logger = new Logger(QaRerankService.name);
  private readonly config: RerankConfig;

  constructor(@Inject(API_CONFIG) settings: ApiConfig) {
    this.config = settings.qa.rerank;
  }

  get enabled(): boolean {
    return this.config.mode !== 'off';
  }

  get settings(): RerankConfig {
    return this.config;
  }

  async score(query: string, passages: readonly string[]): Promise<number[] | null> {
    if (!this.enabled || !passages.length) return null;
    const signal = AbortSignal.timeout(this.config.timeoutMs);
    const started = Date.now();
    try {
      const scores = this.config.mode === 'api'
        ? await this.viaApi(query, passages, signal)
        : await pool(passages, this.config.concurrency, (passage) => this.viaLogprobs(query, passage, signal));
      if (scores.some((value) => value === null || !Number.isFinite(value))) throw new Error('BAD_SCORE');
      this.logger.log(`Xếp hạng lại ${passages.length} nguồn: ${Date.now() - started} ms.`);
      return scores as number[];
    } catch {
      this.logger.warn(signal.aborted ? `Xếp hạng lại quá ${this.config.timeoutMs} ms; giữ thứ tự cũ.` : 'Xếp hạng lại thất bại; giữ thứ tự cũ.');
      return null;
    }
  }

  private async post(path: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(`${this.config.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}) },
      body: JSON.stringify(payload),
      signal,
    });
    const text = await response.text();
    if (!response.ok || text.length > MAX_RESPONSE_CHARS) throw new Error(`HTTP ${response.status}`);
    return JSON.parse(text);
  }

  private async viaLogprobs(query: string, passage: string, signal: AbortSignal): Promise<number | null> {
    const body = await this.post('/api/generate', {
      model: this.config.model, prompt: rerankPrompt(query, passage), raw: true, stream: false, logprobs: true, top_logprobs: 10,
      options: { num_predict: 1, temperature: 0 },
    }, signal) as { logprobs?: { top_logprobs?: TokenLogprob[] }[] };
    const top = body.logprobs?.[0]?.top_logprobs;
    return Array.isArray(top) ? yesProbability(top) : null;
  }

  private async viaApi(query: string, passages: readonly string[], signal: AbortSignal): Promise<(number | null)[]> {
    const body = await this.post('/rerank', { model: this.config.model, query, documents: passages, top_n: passages.length }, signal);
    const rows = Array.isArray(body) ? body : (body as { results?: unknown }).results;
    if (!Array.isArray(rows)) throw new Error('BAD_RESPONSE');
    const scores: (number | null)[] = passages.map(() => null);
    for (const row of rows as { index?: unknown; relevance_score?: unknown; score?: unknown }[]) {
      const value = typeof row.relevance_score === 'number' ? row.relevance_score : typeof row.score === 'number' ? row.score : null;
      if (typeof row.index === 'number' && row.index >= 0 && row.index < passages.length && value !== null) scores[row.index] = value;
    }
    const numbers = scores.filter((value): value is number => value !== null);
    return numbers.some((value) => value < 0 || value > 1) ? scores.map((value) => (value === null ? null : 1 / (1 + Math.exp(-value)))) : scores;
  }
}
