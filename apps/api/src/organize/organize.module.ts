import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { RetentionModule } from '../retention/retention.module';
import { EmbedService } from './embed.service';
import { OrganizeService } from './organize.service';

@Module({
  imports: [AiModule, RetentionModule],
  providers: [EmbedService, OrganizeService],
  exports: [EmbedService, OrganizeService],
})
export class OrganizeModule {}
