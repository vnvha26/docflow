import { QaRerankService } from './qa-rerank';
import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { QaRetrievalService } from './qa-retrieval.service';
import { QaWorkerService } from './qa-worker.service';

@Module({
  imports: [AiModule],
  providers: [QaRerankService, QaRetrievalService, QaWorkerService],
  exports: [QaWorkerService],
})
export class QaModule {}
