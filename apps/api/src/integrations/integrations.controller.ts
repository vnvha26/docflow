import { Body, Controller, Delete, ForbiddenException, Get, Headers, HttpCode, Inject, NotFoundException, Patch, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadGatewayResponse, ApiBearerAuth, ApiConflictResponse, ApiExcludeEndpoint, ApiOkResponse, ApiOperation, ApiTags, ApiTooManyRequestsResponse, ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { timingSafeEqual } from 'node:crypto';
import { API_CONFIG, ApiConfig } from '../config';
import { AccessTokenGuard, AuthOriginGuard } from '../auth/auth.guards';
import { AuthRequest } from '../auth/auth.types';
import { NotificationDetailDto, TelegramToggleDto } from './integrations.dto';
import { IntegrationsService, IntegrationsStatus, TelegramLink } from './integrations.service';
import { TelegramUpdate } from './telegram.client';

const statusSchema = {
  type: 'object',
  properties: {
    notificationDetail: { type: 'string', enum: ['MINIMAL', 'DETAILED'] },
    telegram: {
      type: 'object',
      properties: {
        configured: { type: 'boolean', description: 'Máy chủ đã cấu hình bot Telegram.' },
        botUsername: { type: 'string', nullable: true },
        linked: { type: 'boolean' }, enabled: { type: 'boolean' },
        verifiedAt: { type: 'string', format: 'date-time', nullable: true },
        targetMasked: { type: 'string', nullable: true, example: '••••••789' },
        pendingExpiresAt: { type: 'string', format: 'date-time', nullable: true, description: 'Liên kết đang chờ xác nhận hết hạn lúc này.' },
      },
    },
  },
};

export function sameSecret(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

@ApiTags('Integrations')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller('integrations')
export class IntegrationsController {
  constructor(
    @Inject(IntegrationsService) private readonly integrations: IntegrationsService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  @Get()
  @UseGuards(AuthOriginGuard, AccessTokenGuard)
  @ApiOperation({ summary: 'Trạng thái kênh nhắc (Telegram) và mức chi tiết tin nhắn.' })
  @ApiOkResponse({ schema: statusSchema })
  status(@Req() request: AuthRequest): Promise<IntegrationsStatus> {
    return this.integrations.status(request.auth!.user.id);
  }

  @Post('telegram/link')
  @HttpCode(200)
  @UseGuards(AuthOriginGuard, AccessTokenGuard)
  @ApiOperation({ summary: 'Tạo deep link một lần (15 phút) để liên kết Telegram; máy chủ chỉ lưu SHA-256 của mã.' })
  @ApiOkResponse({ schema: { type: 'object', properties: { deepLink: { type: 'string' }, expiresAt: { type: 'string', format: 'date-time' } } } })
  @ApiConflictResponse({ description: 'Máy chủ chưa bật Telegram.' })
  link(@Req() request: AuthRequest): Promise<TelegramLink> {
    return this.integrations.createLink(request.auth!.user.id);
  }

  @Patch('telegram')
  @UseGuards(AuthOriginGuard, AccessTokenGuard)
  @ApiOperation({ summary: 'Bật/tắt nhận nhắc qua Telegram. Bật lại sẽ tạo lại các lời nhắc còn hạn.' })
  @ApiOkResponse({ schema: statusSchema })
  @ApiConflictResponse({ description: 'Chưa liên kết Telegram.' })
  toggle(@Req() request: AuthRequest, @Body() body: TelegramToggleDto): Promise<IntegrationsStatus> {
    return this.integrations.setEnabled(request.auth!.user.id, body.enabled);
  }

  @Delete('telegram')
  @UseGuards(AuthOriginGuard, AccessTokenGuard)
  @ApiOperation({ summary: 'Ngắt liên kết Telegram: hủy lời nhắc chưa gửi, giữ lịch sử đã gửi.' })
  @ApiOkResponse({ schema: statusSchema })
  unlink(@Req() request: AuthRequest): Promise<IntegrationsStatus> {
    return this.integrations.unlink(request.auth!.user.id);
  }

  @Post('telegram/test')
  @HttpCode(200)
  @UseGuards(AuthOriginGuard, AccessTokenGuard)
  @ApiOperation({ summary: 'Gửi một tin thử tới Telegram đã liên kết (tối đa 3 lần / 10 phút).' })
  @ApiOkResponse({ schema: { type: 'object', properties: { sent: { type: 'boolean' } } } })
  @ApiConflictResponse({ description: 'Chưa liên kết hoặc kênh đang tắt.' })
  @ApiTooManyRequestsResponse()
  @ApiBadGatewayResponse({ description: 'Telegram không nhận tin.' })
  test(@Req() request: AuthRequest): Promise<{ sent: true }> {
    return this.integrations.sendTest(request.auth!.user.id);
  }

  @Patch('notification-detail')
  @UseGuards(AuthOriginGuard, AccessTokenGuard)
  @ApiOperation({ summary: 'Chọn mức chi tiết tin nhắc (MINIMAL mặc định / DETAILED).' })
  @ApiOkResponse({ schema: statusSchema })
  detail(@Req() request: AuthRequest, @Body() body: NotificationDetailDto): Promise<IntegrationsStatus> {
    return this.integrations.setDetail(request.auth!.user.id, body.notificationDetail);
  }

  @Post('telegram/webhook')
  @HttpCode(200)
  @ApiExcludeEndpoint()
  async webhook(@Headers('x-telegram-bot-api-secret-token') secret: string | undefined, @Body() body: unknown): Promise<{ ok: true }> {
    if (this.config.telegram.mode !== 'webhook') throw new NotFoundException();
    if (!sameSecret(secret, this.config.telegram.webhookSecret)) throw new ForbiddenException();
    if (body && typeof body === 'object' && typeof (body as TelegramUpdate).update_id === 'number') {
      await this.integrations.receive(body as TelegramUpdate);
    }
    return { ok: true };
  }
}
