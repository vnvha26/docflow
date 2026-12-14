import { Inject, Injectable, Logger } from '@nestjs/common';
import { JobKind } from '@prisma/client';
import { setTimeout as sleep } from 'node:timers/promises';
import { API_CONFIG, ApiConfig } from '../config';
import { ClaimedJob, JobQueue } from '../jobs/job-queue.service';
import { DocumentUnavailableError, RetentionService } from '../retention/retention.service';
import { MaintenanceService } from '../retention/maintenance.service';
import { ClassifyService } from '../extraction/classify.service';
import { ExtractService } from '../extraction/extract.service';
import { EmbedService } from '../organize/embed.service';
import { OrganizeService } from '../organize/organize.service';
import { ParseService } from '../parsing/parse.service';
import { QaWorkerService } from '../qa/qa-worker.service';
import { SummaryService } from '../summary/summary.service';
import { TelegramPollerService } from '../integrations/telegram-poller.service';
import { ReminderDispatcherService } from '../reminders/reminder-dispatcher.service';

type Handler = (job: ClaimedJob) => Promise<void>;
type DeadHandler = (job: ClaimedJob, code: string) => Promise<void>;

@Injectable()
export class WorkerRunner {
  private readonly logger = new Logger(WorkerRunner.name);
  private readonly handlers: Partial<Record<JobKind, Handler>>;
  private readonly onDead: Partial<Record<JobKind, DeadHandler>>;
  private stopping = false;
  private wake: AbortController | null = null;

  constructor(
    @Inject(JobQueue) private readonly jobs: JobQueue,
    @Inject(RetentionService) private readonly retention: RetentionService,
    @Inject(MaintenanceService) private readonly maintenance: MaintenanceService,
    @Inject(ParseService) private readonly parser: ParseService,
    @Inject(SummaryService) private readonly summaries: SummaryService,
    @Inject(EmbedService) private readonly embeddings: EmbedService,
    @Inject(OrganizeService) private readonly organizer: OrganizeService,
    @Inject(ClassifyService) private readonly classifier: ClassifyService,
    @Inject(ExtractService) private readonly extractor: ExtractService,
    @Inject(QaWorkerService) private readonly answers: QaWorkerService,
    @Inject(ReminderDispatcherService) private readonly dispatcher: ReminderDispatcherService,
    @Inject(TelegramPollerService) private readonly poller: TelegramPollerService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {
    this.handlers = {
      PURGE: (job) => this.retention.purgeUser(job.userId),
      PARSE: (job) => this.parser.handle(job),
      SUMMARIZE: (job) => this.summaries.handle(job),
      EMBED: (job) => this.embeddings.handle(job),
      ORGANIZE: (job) => this.organizer.handle(job),
      CLASSIFY: (job) => this.classifier.handle(job),
      EXTRACT: (job) => this.extractor.handle(job),
      ANSWER: (job) => this.answers.handle(job),
    };
    this.onDead = {
      PARSE: (job, code) => this.parser.markFailed(job, code),
      SUMMARIZE: (job, code) => this.summaries.markFailed(job, code),
      EMBED: (job) => this.embeddings.markFailed(job),
      ORGANIZE: (job) => this.organizer.markFailed(job),
      ANSWER: (job, code) => this.answers.markFailed(job, code),
    };
  }

  stop(): void {
    this.stopping = true;
    this.wake?.abort();
  }

  async runJob(job: ClaimedJob): Promise<void> {
    const handler = this.handlers[job.kind];
    try {
      if (!handler) throw new Error('NO_HANDLER');
      await handler(job);
      await this.jobs.complete(job);
    } catch (error) {
      const code = error instanceof DocumentUnavailableError ? 'DOCUMENT_UNAVAILABLE'
        : error instanceof Error && /^[A-Z_]{3,64}$/.test(error.message) ? error.message : 'HANDLER_FAILED';
      const outcome = await this.jobs.fail(job, code).catch(() => 'lost' as const);
      if (outcome !== 'retry') this.logger.warn(`Job ${job.kind} ${job.id}: ${code} (${outcome}).`);
      if (outcome === 'dead') await this.onDead[job.kind]?.(job, code).catch(() => undefined);
    }
  }

  async remind(): Promise<number> {
    await this.poller.pollOnce().catch(() => this.logger.warn('Vòng đọc tin Telegram thất bại.'));
    const reminders = await this.dispatcher.tick(this.jobs.workerId).catch(() => {
      this.logger.error('Vòng gửi nhắc thất bại; sẽ thử lại.');
      return null;
    });
    return reminders?.claimed ?? 0;
  }

  async tick(): Promise<number> {
    await this.jobs.reapExpired();
    const claimed = await this.jobs.claim(Object.keys(this.handlers) as JobKind[], 1);
    for (const job of claimed) await this.runJob(job);
    return claimed.length;
  }

  async run(): Promise<void> {
    let nextMaintenance = 0;
    this.logger.log(`Worker ${this.jobs.workerId} đã chạy.`);
    while (!this.stopping) {
      try {
        if (Date.now() >= nextMaintenance) {
          nextMaintenance = Date.now() + this.config.worker.maintenanceMs;
          const summary = await this.maintenance.runOnce();
          if (Object.values(summary).some(Boolean)) this.logger.log(`Dọn dẹp: ${JSON.stringify(summary)}`);
        }
        const reminded = await this.remind();
        if (await this.tick() > 0 || reminded > 0) continue;
      } catch {
        this.logger.error('Vòng xử lý job thất bại; sẽ thử lại.');
      }
      this.wake = new AbortController();
      await sleep(this.config.worker.pollMs, undefined, { signal: this.wake.signal }).catch(() => undefined);
    }
  }
}
