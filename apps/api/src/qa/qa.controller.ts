import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse, ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse,
  ApiOperation, ApiTags, ApiTooManyRequestsResponse, ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AccessTokenGuard, AuthOriginGuard } from '../auth/auth.guards';
import { AuthRequest } from '../auth/auth.types';
import { ConversationsQuery, CreateConversationDto, MessageDto, RenameConversationDto } from './qa.dto';
import { ConversationView, QaRateLimitError, QaService, Quota, TurnView } from './qa.service';

const citationSchema = {
  type: 'object',
  properties: {
    index: { type: 'integer', description: 'Khớp với [n] trong câu trả lời.' },
    source: { type: 'string', enum: ['chunk', 'summary', 'fields'] },
    documentId: { type: 'string', format: 'uuid' }, documentTitle: { type: 'string' },
    chunkId: { type: 'string', format: 'uuid', nullable: true },
    pageFrom: { type: 'integer', nullable: true }, pageTo: { type: 'integer', nullable: true },
    quote: { type: 'string', description: 'Đoạn trích nguyên văn đã đối chiếu với nguồn (văn bản thuần).' },
  },
};

const turnSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' }, conversationId: { type: 'string', format: 'uuid' }, turnNumber: { type: 'integer' },
    question: { type: 'string' }, status: { type: 'string', enum: ['PENDING', 'ANSWERED', 'NOT_FOUND', 'FAILED'] },
    answer: { type: 'string', nullable: true, description: 'Văn bản thuần có tham chiếu [1], [2].' },
    citations: { type: 'array', items: citationSchema },
    retrievalMode: { type: 'string', enum: ['hybrid', 'keyword'], nullable: true },
    errorCode: { type: 'string', nullable: true }, createdAt: { type: 'string', format: 'date-time' },
    answeredAt: { type: 'string', format: 'date-time', nullable: true },
    draft: { type: 'string', nullable: true, description: 'Bản nháp đang soạn khi PENDING; chưa kiểm trích dẫn, không phải câu trả lời cuối.' },
    pinnedDocuments: {
      type: 'array', items: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, title: { type: 'string' } } },
      description: 'Tài liệu được ghim cho lượt hỏi (bỏ qua tài liệu đã xóa).',
    },
  },
};

const conversationSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' }, title: { type: 'string' }, pending: { type: 'boolean' },
    createdAt: { type: 'string', format: 'date-time' }, updatedAt: { type: 'string', format: 'date-time' },
    scope: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['ALL', 'DOCUMENT', 'DOC_TYPE', 'FOLDER'] },
        documentId: { type: 'string', format: 'uuid', nullable: true }, docType: { type: 'string', nullable: true },
        folderId: { type: 'string', format: 'uuid', nullable: true }, label: { type: 'string', nullable: true },
        unavailable: { type: 'boolean', description: 'Tài liệu/thư mục của phạm vi đang ở Thùng rác hoặc đã xóa.' },
      },
    },
  },
};

const quotaSchema = { type: 'object', properties: { used: { type: 'integer' }, limit: { type: 'integer' }, windowMinutes: { type: 'integer' } } };

async function withRetryAfter<T>(response: Response, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof QaRateLimitError) response.setHeader('Retry-After', String(error.retryAfter));
    throw error;
  }
}

@ApiTags('Hỏi đáp')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller()
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class QaController {
  constructor(@Inject(QaService) private readonly qa: QaService) {}

  @Post('conversations')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Tạo cuộc trò chuyện theo phạm vi và gửi câu hỏi đầu tiên; câu trả lời được tạo trong worker.' })
  @ApiAcceptedResponse({ schema: { type: 'object', properties: { conversation: conversationSchema, turn: turnSchema } } })
  @ApiBadRequestResponse({ description: 'Dữ liệu không hợp lệ (fieldErrors).' })
  @ApiNotFoundResponse({ description: 'Tài liệu hoặc thư mục không thuộc tài khoản.' })
  @ApiConflictResponse({ description: 'Tài liệu hoặc thư mục đang ở Thùng rác.' })
  @ApiTooManyRequestsResponse({ description: 'Vượt giới hạn câu hỏi mỗi giờ; có header Retry-After.' })
  create(@Req() request: AuthRequest, @Res({ passthrough: true }) response: Response, @Body() body: CreateConversationDto): Promise<{ conversation: ConversationView; turn: TurnView }> {
    return withRetryAfter(response, this.qa.create(request.auth!.user.id, body));
  }

  @Get('conversations')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Danh sách cuộc trò chuyện, mới cập nhật trước; kèm hạn mức câu hỏi trong giờ.' })
  @ApiOkResponse({ schema: { type: 'object', properties: { items: { type: 'array', items: conversationSchema }, nextCursor: { type: 'string', nullable: true }, quota: quotaSchema } } })
  list(@Req() request: AuthRequest, @Query() query: ConversationsQuery): Promise<{ items: ConversationView[]; nextCursor: string | null; quota: Quota }> {
    return this.qa.list(request.auth!.user.id, query);
  }

  @Get('conversations/:id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Chi tiết cuộc trò chuyện và các lượt hỏi–đáp (tối đa 100 lượt gần nhất).' })
  @ApiOkResponse({ schema: { type: 'object', properties: { conversation: conversationSchema, turns: { type: 'array', items: turnSchema }, truncated: { type: 'boolean' } } } })
  @ApiNotFoundResponse()
  detail(@Req() request: AuthRequest, @Param('id', new ParseUUIDPipe()) id: string): Promise<{ conversation: ConversationView; turns: TurnView[]; truncated: boolean }> {
    return this.qa.detail(request.auth!.user.id, id);
  }

  @Patch('conversations/:id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Đổi tên cuộc trò chuyện.' })
  @ApiOkResponse({ schema: conversationSchema })
  @ApiBadRequestResponse()
  @ApiNotFoundResponse()
  rename(@Req() request: AuthRequest, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: RenameConversationDto): Promise<ConversationView> {
    return this.qa.rename(request.auth!.user.id, id, body.title);
  }

  @Delete('conversations/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Xóa cuộc trò chuyện cùng mọi lượt hỏi–đáp; hủy câu đang chờ trả lời.' })
  @ApiNoContentResponse()
  @ApiNotFoundResponse()
  async remove(@Req() request: AuthRequest, @Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.qa.remove(request.auth!.user.id, id);
  }

  @Post('conversations/:id/messages')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Gửi câu hỏi nối tiếp trong cuộc trò chuyện.' })
  @ApiAcceptedResponse({ schema: { type: 'object', properties: { turn: turnSchema } } })
  @ApiBadRequestResponse()
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'Câu trước còn đang trả lời, hoặc tài liệu/thư mục của phạm vi đang ở Thùng rác.' })
  @ApiTooManyRequestsResponse({ description: 'Vượt giới hạn câu hỏi mỗi giờ; có header Retry-After.' })
  send(
    @Req() request: AuthRequest, @Res({ passthrough: true }) response: Response, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: MessageDto,
  ): Promise<{ turn: TurnView }> {
    return withRetryAfter(response, this.qa.send(request.auth!.user.id, id, body));
  }

  @Get('questions/:id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Trạng thái một lượt hỏi; khi PENDING có thể kèm bản nháp đang soạn (web hỏi lại mỗi ~0,45 giây).' })
  @ApiOkResponse({ schema: { type: 'object', properties: { turn: turnSchema } } })
  @ApiNotFoundResponse()
  turn(@Req() request: AuthRequest, @Param('id', new ParseUUIDPipe()) id: string): Promise<{ turn: TurnView }> {
    return this.qa.turn(request.auth!.user.id, id);
  }

  @Post('questions/:id/retry')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Thử lại lượt hỏi bị lỗi.' })
  @ApiAcceptedResponse({ schema: { type: 'object', properties: { turn: turnSchema } } })
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'Lượt hỏi không ở trạng thái lỗi, hoặc phạm vi không còn dùng được.' })
  @ApiTooManyRequestsResponse({ description: 'Vượt giới hạn câu hỏi mỗi giờ; có header Retry-After.' })
  retry(@Req() request: AuthRequest, @Res({ passthrough: true }) response: Response, @Param('id', new ParseUUIDPipe()) id: string): Promise<{ turn: TurnView }> {
    return withRetryAfter(response, this.qa.retry(request.auth!.user.id, id));
  }
}
