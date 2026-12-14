import { Module } from '@nestjs/common';
import { ReminderDispatcherService } from '../reminders/reminder-dispatcher.service';
import { IntegrationsService } from './integrations.service';
import { TelegramClient } from './telegram.client';
import { TelegramPollerService } from './telegram-poller.service';

@Module({
  providers: [TelegramClient, IntegrationsService, TelegramPollerService, ReminderDispatcherService],
  exports: [TelegramPollerService, ReminderDispatcherService],
})
export class TelegramWorkerModule {}
