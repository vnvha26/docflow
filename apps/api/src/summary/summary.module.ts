import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { CryptoModule } from '../crypto/crypto.module';
import { RetentionModule } from '../retention/retention.module';
import { StorageModule } from '../storage/storage.module';
import { SummaryService } from './summary.service';

@Module({
  imports: [AiModule, RetentionModule, StorageModule, CryptoModule],
  providers: [SummaryService],
  exports: [SummaryService],
})
export class SummaryModule {}
