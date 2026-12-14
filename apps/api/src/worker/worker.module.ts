import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { SettingsModule } from '../config';
import { CryptoModule } from '../crypto/crypto.module';
import { DatabaseModule } from '../database/database.module';
import { ExtractionModule } from '../extraction/extraction.module';
import { JobsModule } from '../jobs/jobs.module';
import { OrganizeModule } from '../organize/organize.module';
import { ParsingModule } from '../parsing/parsing.module';
import { QaModule } from '../qa/qa.module';
import { RetentionModule } from '../retention/retention.module';
import { SummaryModule } from '../summary/summary.module';
import { TelegramWorkerModule } from '../integrations/telegram-worker.module';
import { WorkerRunner } from './worker.runner';

@Module({
  imports: [SettingsModule, DatabaseModule, JobsModule, CryptoModule, RetentionModule, ParsingModule, AiModule, SummaryModule, OrganizeModule, ExtractionModule, QaModule, TelegramWorkerModule],
  providers: [WorkerRunner],
})
export class WorkerModule {}
