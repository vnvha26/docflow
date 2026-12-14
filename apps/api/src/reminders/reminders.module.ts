import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ActionsService } from './actions.service';
import { ActionsController, EventsController } from './events.controller';
import { EventsService } from './events.service';

@Module({
  imports: [AuthModule],
  controllers: [EventsController, ActionsController],
  providers: [EventsService, ActionsService],
})
export class RemindersModule {}
