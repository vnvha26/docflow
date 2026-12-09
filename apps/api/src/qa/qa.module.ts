import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { QaRetrievalService } from './qa-retrieval.service';
import { QaWorkerService } from './qa-worker.service';

@Module({
  imports: [AiModule],
  providers: [QaRetrievalService, QaWorkerService],
  exports: [QaWorkerService],
})
export class QaModule {}
