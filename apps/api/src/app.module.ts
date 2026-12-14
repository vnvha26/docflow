import { Module } from '@nestjs/common';
import { AccountModule } from './account/account.module';
import { AuthModule } from './auth/auth.module';
import { SettingsModule } from './config';
import { DatabaseModule } from './database/database.module';
import { DocumentTypesApiModule } from './document-types/document-types-api.module';
import { DocumentsModule } from './documents/documents.module';
import { FoldersModule } from './folders/folders.module';
import { HealthController } from './health/health.controller';
import { JobsModule } from './jobs/jobs.module';
import { ReviewApiModule } from './extraction/review-api.module';
import { SearchApiModule } from './search/search-api.module';
import { QaApiModule } from './qa/qa-api.module';
import { OrganizeApiModule } from './organize/organize-api.module';
import { TrashModule } from './trash/trash.module';
import { RemindersModule } from './reminders/reminders.module';
import { IntegrationsModule } from './integrations/integrations.module';

@Module({
  imports: [SettingsModule, DatabaseModule, JobsModule, AuthModule, AccountModule, DocumentsModule, FoldersModule, TrashModule, OrganizeApiModule, DocumentTypesApiModule, ReviewApiModule, SearchApiModule, QaApiModule, RemindersModule, IntegrationsModule],
  controllers: [HealthController],
})
export class AppModule {}
