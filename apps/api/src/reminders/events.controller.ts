import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AccessTokenGuard, AuthOriginGuard } from '../auth/auth.guards';
import { AuthRequest } from '../auth/auth.types';
import { ActionsService, ObligationItem } from './actions.service';
import { EventCount, EventsPage, EventsService } from './events.service';
import { EventsQuery, ObligationsQuery, RevisionDto, SnoozeDto, UpdateActionDto } from './reminders.dto';
import { ActionItem, EventItem } from './reminders-view';

const actionSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' }, kind: { type: 'string', enum: ['PAYMENT', 'RENEWAL', 'CANCELLATION', 'EXPIRY', 'WARRANTY', 'CUSTOM'] },
    title: { type: 'string' }, amount: { type: 'number', nullable: true }, currency: { type: 'string', nullable: true },
    recurrence: { type: 'string', nullable: true, example: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=5' },
    anchorDate: { type: 'string', format: 'date', nullable: true }, untilDate: { type: 'string', format: 'date', nullable: true },
    anchorTime: { type: 'string', nullable: true, example: '09:00' }, leadMinutes: { type: 'array', items: { type: 'integer' } },
    status: { type: 'string', enum: ['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELLED'] }, revision: { type: 'string' },
  },
};

const eventSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' }, occurrenceKey: { type: 'string' }, dueDate: { type: 'string', format: 'date' },
    status: { type: 'string', enum: ['UPCOMING', 'DONE', 'SKIPPED', 'CANCELLED'] }, completedAt: { type: 'string', format: 'date-time', nullable: true },
    revision: { type: 'string' }, nextReminderAt: { type: 'string', format: 'date-time', nullable: true },
    snoozedUntil: { type: 'string', format: 'date-time', nullable: true }, hasSentReminder: { type: 'boolean' },
    action: actionSchema,
    obligation: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' }, title: { type: 'string' }, counterparty: { type: 'string', nullable: true },
        documentId: { type: 'string', format: 'uuid' }, documentTitle: { type: 'string' }, docType: { type: 'string', nullable: true },
      },
    },
  },
};

const summarySchema = {
  type: 'object',
  properties: {
    overdue: { type: 'integer' }, dueToday: { type: 'integer' }, dueThisWeek: { type: 'integer', description: 'Từ hôm nay tới 7 ngày tới.' },
    totalsByCurrency: { type: 'array', items: { type: 'object', properties: { currency: { type: 'string' }, amount: { type: 'number' } } } },
    hasChannel: { type: 'boolean', description: 'Đã có kênh nhắc (Telegram) được bật.' },
  },
};

@ApiTags('Tasks')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller('events')
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class EventsController {
  constructor(@Inject(EventsService) private readonly events: EventsService) {}

  @Get()
  @ApiOperation({ summary: 'Việc cần làm và timeline theo kỳ hạn (E5).' })
  @ApiOkResponse({ schema: { type: 'object', properties: { items: { type: 'array', items: eventSchema }, nextCursor: { type: 'string', nullable: true }, summary: summarySchema } } })
  @ApiBadRequestResponse({ description: 'Bộ lọc không hợp lệ.' })
  list(@Req() request: AuthRequest, @Query() query: EventsQuery): Promise<EventsPage> {
    return this.events.list(request.auth!.user.id, query);
  }

  @Get('count')
  @ApiOperation({ summary: 'Số việc quá hạn và trong 7 ngày tới, cho huy hiệu điều hướng.' })
  @ApiOkResponse({ schema: { type: 'object', properties: { overdue: { type: 'integer' }, dueThisWeek: { type: 'integer' } } } })
  count(@Req() request: AuthRequest): Promise<EventCount> {
    return this.events.count(request.auth!.user.id);
  }

  @Post(':id/complete')
  @HttpCode(200)
  @ApiOperation({ summary: 'Đánh dấu hoàn thành kỳ này và hủy các lời nhắc chưa gửi (E4).' })
  @ApiOkResponse({ schema: eventSchema })
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'revision đã cũ hoặc việc không còn ở trạng thái sắp tới.' })
  complete(@Req() request: AuthRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: RevisionDto): Promise<EventItem> {
    return this.events.complete(request.auth!.user.id, id, body);
  }

  @Post(':id/reopen')
  @HttpCode(200)
  @ApiOperation({ summary: 'Hoàn tác: mở lại kỳ đã xong hoặc đã bỏ qua (E4).' })
  @ApiOkResponse({ schema: eventSchema })
  @ApiNotFoundResponse()
  @ApiConflictResponse()
  reopen(@Req() request: AuthRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: RevisionDto): Promise<EventItem> {
    return this.events.reopen(request.auth!.user.id, id, body);
  }

  @Post(':id/skip')
  @HttpCode(200)
  @ApiOperation({ summary: 'Bỏ qua riêng kỳ này (E4).' })
  @ApiOkResponse({ schema: eventSchema })
  @ApiNotFoundResponse()
  @ApiConflictResponse()
  skip(@Req() request: AuthRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: RevisionDto): Promise<EventItem> {
    return this.events.skip(request.auth!.user.id, id, body);
  }

  @Post(':id/snooze')
  @HttpCode(200)
  @ApiOperation({ summary: 'Hoãn lời nhắc của kỳ này tới một thời điểm (E4). Cần có kênh nhắc đang bật.' })
  @ApiOkResponse({ schema: eventSchema })
  @ApiBadRequestResponse({ description: 'Thời điểm hoãn không hợp lệ (phải sau ít nhất 1 phút và trong 90 ngày).' })
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'revision đã cũ, việc đã xong, hoặc chưa có kênh nhắc nào được bật.' })
  snooze(@Req() request: AuthRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: SnoozeDto): Promise<EventItem> {
    return this.events.snooze(request.auth!.user.id, id, body);
  }
}

@ApiTags('Tasks')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller()
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class ActionsController {
  constructor(@Inject(ActionsService) private readonly actions: ActionsService) {}

  @Get('obligations')
  @ApiOperation({ summary: 'Danh sách nghĩa vụ và các lịch nhắc của chúng (E1).' })
  @ApiOkResponse({ schema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', additionalProperties: true } } } } })
  obligations(@Req() request: AuthRequest, @Query() query: ObligationsQuery): Promise<{ items: ObligationItem[] }> {
    return this.actions.obligations(request.auth!.user.id, query);
  }

  @Patch('actions/:id')
  @ApiOperation({ summary: 'Sửa lịch nhắc: tiêu đề, loại, số tiền, giờ nhắc, các mốc nhắc, tạm dừng/hủy (E1).' })
  @ApiOkResponse({ schema: actionSchema })
  @ApiBadRequestResponse({ description: 'Dữ liệu không hợp lệ (kèm fieldErrors).' })
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'revision đã cũ hoặc lịch nhắc đã kết thúc.' })
  update(@Req() request: AuthRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateActionDto): Promise<ActionItem> {
    return this.actions.update(request.auth!.user.id, id, body);
  }
}
