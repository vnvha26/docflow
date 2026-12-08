import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse, ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation,
  ApiTags, ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AccessTokenGuard, AuthOriginGuard } from '../auth/auth.guards';
import { AuthRequest } from '../auth/auth.types';
import { ConfirmDto, FieldsDto, RejectDto, ReviewQuery, RunDto } from './review.dto';
import { ExtractionDetail, ObligationPreview, ReviewPage, ReviewService } from './review.service';

const metadataSchema = {
  type: 'object', nullable: true,
  properties: {
    id: { type: 'string', format: 'uuid' }, status: { type: 'string', enum: ['PENDING', 'CONFIRMED', 'REJECTED', 'SUPERSEDED'] },
    typeCode: { type: 'string', nullable: true }, confidence: { type: 'number', nullable: true },
    fields: { type: 'object', additionalProperties: true }, confirmedFields: { type: 'object', nullable: true, additionalProperties: true },
    evidence: {
      type: 'object', description: 'Theo từng trường: grounded, quote, chunkId, pageFrom, pageTo, charStart, charEnd, derived, validationWarning.',
      additionalProperties: true,
    },
    revision: { type: 'string' }, modelId: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' },
    confirmedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

const actionPreviewSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['PAYMENT', 'RENEWAL', 'CANCELLATION', 'EXPIRY', 'WARRANTY', 'CUSTOM'] }, title: { type: 'string' },
    amount: { type: 'number', nullable: true }, currency: { type: 'string', nullable: true }, recurrence: { type: 'string', nullable: true },
    anchorDate: { type: 'string', format: 'date' }, untilDate: { type: 'string', format: 'date', nullable: true },
    leadMinutes: { type: 'array', items: { type: 'integer' } }, nextDates: { type: 'array', items: { type: 'string', format: 'date' } },
  },
};

const previewSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      sourceKey: { type: 'string' }, title: { type: 'string' }, counterparty: { type: 'string', nullable: true },
      startDate: { type: 'string', format: 'date', nullable: true }, endDate: { type: 'string', format: 'date', nullable: true },
      actions: { type: 'array', items: actionPreviewSchema },
    },
  },
};

const detailSchema = {
  type: 'object',
  properties: {
    document: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' }, title: { type: 'string' }, typeCode: { type: 'string', nullable: true }, revision: { type: 'string' },
        mimeType: { type: 'string' }, status: { type: 'string' }, pageCount: { type: 'integer', nullable: true }, originalAvailable: { type: 'boolean' },
      },
    },
    extracting: { type: 'boolean', description: 'AI đang nhận loại hoặc trích xuất tài liệu này.' },
    pending: metadataSchema, confirmed: metadataSchema,
    chunks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' }, ordinal: { type: 'integer' }, content: { type: 'string' }, pageFrom: { type: 'integer', nullable: true },
          pageTo: { type: 'integer', nullable: true }, charStart: { type: 'integer' }, charEnd: { type: 'integer' },
        },
      },
    },
    chunksTruncated: { type: 'boolean' },
    obligations: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
};

const pageSchema = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          metadataId: { type: 'string', format: 'uuid' }, documentId: { type: 'string', format: 'uuid' }, title: { type: 'string' },
          typeCode: { type: 'string', nullable: true }, confidence: { type: 'number', nullable: true }, createdAt: { type: 'string', format: 'date-time' },
          mimeType: { type: 'string' }, headline: { type: 'string', nullable: true }, filled: { type: 'integer' }, total: { type: 'integer' },
          ungrounded: { type: 'integer', description: 'Số trường có giá trị nhưng không tìm thấy trích dẫn.' },
        },
      },
    },
    nextCursor: { type: 'string', nullable: true }, pendingCount: { type: 'integer' },
  },
};

@ApiTags('Review')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller()
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class ReviewController {
  constructor(@Inject(ReviewService) private readonly review: ReviewService) {}

  @Get('review')
  @ApiOperation({ summary: 'Hàng chờ duyệt: thông tin AI trích xuất đang chờ bạn xác nhận, mới nhất trước.' })
  @ApiOkResponse({ schema: pageSchema })
  queue(@Req() request: AuthRequest, @Query() query: ReviewQuery): Promise<ReviewPage> {
    return this.review.queue(request.auth!.user.id, query);
  }

  @Get('review/count')
  @ApiOperation({ summary: 'Số tài liệu đang chờ duyệt (cho huy hiệu trên thanh điều hướng).' })
  @ApiOkResponse({ schema: { type: 'object', properties: { pendingCount: { type: 'integer' } } } })
  async count(@Req() request: AuthRequest): Promise<{ pendingCount: number }> {
    return { pendingCount: await this.review.pendingCount(request.auth!.user.id) };
  }

  @Get('documents/:id/extraction')
  @ApiOperation({ summary: 'Thông tin trích xuất của tài liệu: bản chờ duyệt, bản đã xác nhận, trích dẫn, nội dung chữ và nhắc việc đang có.' })
  @ApiOkResponse({ schema: detailSchema })
  @ApiNotFoundResponse({ description: 'Tài liệu không tồn tại, đã ở thùng rác hoặc không phải của bạn.' })
  detail(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest): Promise<ExtractionDetail> {
    return this.review.detail(request.auth!.user.id, id);
  }

  @Post('documents/:id/extraction/preview-obligations')
  @HttpCode(200)
  @ApiOperation({ summary: 'Xem trước nghĩa vụ và lịch nhắc sẽ tạo từ thông tin đang nhập (không lưu gì).' })
  @ApiOkResponse({ schema: previewSchema })
  @ApiBadRequestResponse({ description: 'Loại tài liệu không hợp lệ.' })
  @ApiNotFoundResponse()
  preview(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest, @Body() body: FieldsDto): Promise<ObligationPreview[]> {
    return this.review.preview(request.auth!.user.id, id, body.typeCode, body.fields);
  }

  @Post('documents/:id/extraction/run')
  @HttpCode(202)
  @ApiOperation({ summary: 'Cho AI đọc lại tài liệu: trích xuất theo loại bạn chọn, hoặc nhận loại lại từ đầu.' })
  @ApiAcceptedResponse({ schema: { type: 'object', properties: { queued: { type: 'string', enum: ['CLASSIFY', 'EXTRACT'] } } } })
  @ApiBadRequestResponse({ description: 'Loại tài liệu không hợp lệ.' })
  @ApiConflictResponse({ description: 'Tài liệu không có nội dung chữ, hoặc đã được xác nhận.' })
  @ApiNotFoundResponse()
  run(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest, @Body() body: RunDto): Promise<{ queued: 'CLASSIFY' | 'EXTRACT' }> {
    return this.review.run(request.auth!.user.id, id, body.typeCode);
  }

  @Post('documents/:id/extraction/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Xác nhận (hoặc sửa, hoặc nhập thủ công) thông tin tài liệu; tạo nghĩa vụ, kỳ hạn và nhắc việc trong cùng một transaction.' })
  @ApiOkResponse({ schema: detailSchema })
  @ApiBadRequestResponse({ description: 'Giá trị sai kiểu, sai ngày hoặc ngoài khoảng (fieldErrors theo từng trường).' })
  @ApiConflictResponse({ description: 'revision đã đổi (đã lưu ở tab khác) — tải lại rồi lưu.' })
  @ApiNotFoundResponse()
  confirm(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest, @Body() body: ConfirmDto): Promise<ExtractionDetail> {
    return this.review.confirm(request.auth!.user.id, id, body);
  }

  @Post('documents/:id/extraction/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Từ chối gợi ý đang chờ duyệt; nếu tài liệu chưa từng được xác nhận thì chuyển về "Tài liệu khác".' })
  @ApiOkResponse({ schema: detailSchema })
  @ApiConflictResponse({ description: 'Gợi ý đã được xử lý hoặc revision đã đổi.' })
  @ApiNotFoundResponse()
  reject(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest, @Body() body: RejectDto): Promise<ExtractionDetail> {
    return this.review.reject(request.auth!.user.id, id, body);
  }
}
