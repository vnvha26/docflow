import { Inject, Injectable, Logger } from '@nestjs/common';
import { API_CONFIG, ApiConfig } from '../config';
import { IntegrationsService } from './integrations.service';
import { TelegramClient } from './telegram.client';

const POLL_EVERY_MS = 2_000;
const MAX_UPDATES = 100;

@Injectable()
export class TelegramPollerService {
  private readonly logger = new Logger(TelegramPollerService.name);
  private offset = 0;
  private nextPoll = 0;
  private started = false;
  private failures = 0;

  constructor(
    @Inject(TelegramClient) private readonly telegram: TelegramClient,
    @Inject(IntegrationsService) private readonly integrations: IntegrationsService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  get active(): boolean {
    return this.telegram.enabled && this.config.telegram.mode === 'polling';
  }

  async pollOnce(now = Date.now()): Promise<number> {
    if (!this.active || now < this.nextPoll) return 0;
    this.nextPoll = now + POLL_EVERY_MS;
    if (!this.started) {
      if (!(await this.telegram.deleteWebhook())) {
        this.failures++;
        this.nextPoll = now + Math.min(POLL_EVERY_MS * 2 ** this.failures, 60_000);
        if (this.failures === 1 || this.failures % 10 === 0) this.logger.warn('Chưa tắt được webhook Telegram; sẽ thử lại.');
        return 0;
      }
      this.started = true;
    }
    let updates;
    try {
      updates = await this.telegram.getUpdates(this.offset);
      this.failures = 0;
    } catch {
      this.failures++;
      this.nextPoll = now + Math.min(POLL_EVERY_MS * 2 ** this.failures, 60_000);
      if (this.failures === 1 || this.failures % 10 === 0) this.logger.warn('Chưa đọc được tin Telegram; sẽ thử lại.');
      return 0;
    }
    for (const update of updates.slice(0, MAX_UPDATES)) {
      this.offset = Math.max(this.offset, update.update_id + 1);
      try { await this.integrations.receive(update); } catch { this.logger.error('Không xử lý được một tin Telegram.'); }
    }
    return updates.length;
  }
}
