import { Logger } from '@nestjs/common';
import { partialJsonString } from '../ai/partial-json';
import { PrismaService } from '../database/prisma.service';

export const DRAFT_INTERVAL_MS = 350;
export const DRAFT_MAX_CHARS = 8_000;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function draftOf(content: string): string | null {
  const value = partialJsonString(content, 'answer');
  if (value === null) return null;
  const clean = value.replace(LONE_SURROGATE, '').replace(/\u0000/g, '').trimStart();
  return clean ? clean.slice(0, DRAFT_MAX_CHARS) : null;
}

export class DraftWriter {
  private readonly logger = new Logger(DraftWriter.name);
  private latest: string | null = null;
  private written: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private failed = false;

  constructor(
    private readonly prisma: Pick<PrismaService, 'question'>,
    private readonly userId: string,
    private readonly questionId: string,
    private readonly intervalMs = DRAFT_INTERVAL_MS,
  ) {}

  push(content: string): void {
    if (this.closed || this.failed) return;
    const draft = draftOf(content);
    if (!draft || draft === this.latest) return;
    this.latest = draft;
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.written === null ? 0 : this.intervalMs);
  }

  private flush(): void {
    this.timer = null;
    const text = this.latest;
    if (this.closed || this.failed || !text || text === this.written) return;
    this.written = text;
    this.chain = this.chain.then(async () => {
      if (this.closed) return;
      try {
        await this.prisma.question.updateMany({ where: { id: this.questionId, userId: this.userId, status: 'PENDING' }, data: { draftAnswer: text } });
      } catch {
        this.failed = true;
        this.logger.warn('Không ghi được bản nháp câu trả lời; chờ câu trả lời cuối.');
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.chain;
  }
}
