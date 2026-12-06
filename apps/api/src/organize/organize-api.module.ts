import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FoldersModule } from '../folders/folders.module';
import { OrganizeController } from './organize.controller';
import { OrganizeReviewService } from './organize-review.service';

@Module({
  imports: [AuthModule, FoldersModule],
  controllers: [OrganizeController],
  providers: [OrganizeReviewService],
})
export class OrganizeApiModule {}
