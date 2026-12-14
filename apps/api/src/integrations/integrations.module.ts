import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { IntegrationsController } from './integrations.controller';
import { IntegrationsService } from './integrations.service';
import { TelegramClient } from './telegram.client';

@Module({
  imports: [AuthModule],
  controllers: [IntegrationsController],
  providers: [TelegramClient, IntegrationsService],
  exports: [TelegramClient, IntegrationsService],
})
export class IntegrationsModule {}
