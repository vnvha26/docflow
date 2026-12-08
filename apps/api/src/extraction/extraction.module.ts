import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { DocumentTypesModule } from '../document-types/document-types.module';
import { RetentionModule } from '../retention/retention.module';
import { ClassifyService } from './classify.service';

@Module({
  imports: [AiModule, RetentionModule, DocumentTypesModule],
  providers: [ClassifyService],
  exports: [ClassifyService],
})
export class ExtractionModule {}
