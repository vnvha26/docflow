import { Body, Controller, Get, HttpCode, Inject, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation,
  ApiServiceUnavailableResponse, ApiTags, ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AccessTokenGuard, AuthOriginGuard } from '../auth/auth.guards';
import { AuthRequest } from '../auth/auth.types';
import { ConfirmSuggestionsDto, RunOrganizeDto, SuggestionIdsDto } from './organize.dto';
import { OrganizeReviewService, OrganizeView } from './organize-review.service';

const itemSchema = {
  type: 'object',
  properties: {
    suggestionId: { type: 'string', format: 'uuid' }, documentId: { type: 'string', format: 'uuid' }, title: { type: 'string' },
    reason: { type: 'string', nullable: true }, score: { type: 'number' },
  },
};
const viewSchema = {
  type: 'object',
  properties: {
    waiting: { type: 'integer', description: 'Số tệp đang chờ DocFlow phân loại.' },
    review: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' }, kind: { type: 'string', enum: ['EXISTING', 'NEW'] }, groupKey: { type: 'string', nullable: true },
          folderId: { type: 'string', format: 'uuid', nullable: true }, folderPath: { type: 'string', nullable: true },
          name: { type: 'string', nullable: true }, parentId: { type: 'string', format: 'uuid', nullable: true }, parentPath: { type: 'string', nullable: true },
          items: { type: 'array', items: itemSchema },
        },
      },
    },
    recent: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          suggestionId: { type: 'string', format: 'uuid' }, documentId: { type: 'string', format: 'uuid' }, title: { type: 'string' },
          folderId: { type: 'string', format: 'uuid' }, folderPath: { type: 'string' }, reason: { type: 'string', nullable: true },
          appliedAt: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
};

@ApiTags('Organize')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller('organize')
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class OrganizeController {
  constructor(@Inject(OrganizeReviewService) private readonly review: OrganizeReviewService) {}

  @Get()
  @ApiOperation({ summary: 'Gợi ý sắp xếp: số tệp đang chờ, các nhóm chờ duyệt và các tệp DocFlow vừa tự chuyển (7 ngày).' })
  @ApiOkResponse({ schema: viewSchema })
  view(@Req() request: AuthRequest): Promise<OrganizeView> {
    return this.review.view(request.auth!.user.id);
  }

  @Post('run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Yêu cầu DocFlow phân loại các tài liệu được chọn hoặc mọi tài liệu đang ở Chưa phân loại.' })
  @ApiOkResponse({ schema: { type: 'object', properties: { queued: { type: 'integer' }, skipped: { type: 'integer' } } } })
  @ApiBadRequestResponse({ description: 'Danh sách tài liệu không hợp lệ.' })
  @ApiNotFoundResponse({ description: 'Tài liệu không phải của bạn.' })
  @ApiServiceUnavailableResponse({ description: 'Chưa cấu hình model embedding.' })
  run(@Req() request: AuthRequest, @Body() body: RunOrganizeDto): Promise<{ queued: number; skipped: number }> {
    return this.review.run(request.auth!.user.id, body.documentIds);
  }

  @Post('confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Nút OK: xử lý một loạt tệp đang chờ duyệt. Mỗi tệp theo gợi ý, chuyển vào thư mục bạn chọn, hoặc để nguyên; thư mục mới được tạo (đổi được tên/chỗ đặt).' })
  @ApiOkResponse({ schema: { type: 'object', properties: { moved: { type: 'integer' }, skipped: { type: 'integer' } } } })
  @ApiBadRequestResponse({ description: 'Thiếu thư mục cho lựa chọn folder hoặc tên thư mục mới không hợp lệ (fieldErrors).' })
  @ApiNotFoundResponse({ description: 'Gợi ý hoặc thư mục không phải của bạn.' })
  @ApiConflictResponse({ description: 'Gợi ý đã được xử lý, tệp đã bị chuyển/xóa hoặc thư mục gợi ý không còn.' })
  confirm(@Req() request: AuthRequest, @Body() body: ConfirmSuggestionsDto): Promise<{ moved: number; skipped: number }> {
    return this.review.confirm(request.auth!.user.id, body);
  }

  @Post('undo')
  @HttpCode(200)
  @ApiOperation({ summary: 'Hoàn tác lần tự chuyển: đưa tệp về ngoài cùng nếu nó vẫn nằm ở thư mục DocFlow đã chuyển tới.' })
  @ApiOkResponse({ schema: { type: 'object', properties: { undone: { type: 'integer' }, skipped: { type: 'integer' } } } })
  @ApiNotFoundResponse()
  undo(@Req() request: AuthRequest, @Body() body: SuggestionIdsDto): Promise<{ undone: number; skipped: number }> {
    return this.review.undo(request.auth!.user.id, body.suggestionIds);
  }
}
