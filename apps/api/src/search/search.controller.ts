import { Controller, Get, Inject, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AccessTokenGuard, AuthOriginGuard } from '../auth/auth.guards';
import { AuthRequest } from '../auth/auth.types';
import { SearchQuery } from './search.dto';
import { SearchResult, SearchService } from './search.service';

const range = { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 };

const resultSchema = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['keyword', 'hybrid'] },
    sort: { type: 'string', enum: ['relevance', 'newest', 'oldest', 'amountDesc', 'amountAsc'], description: 'Cách sắp xếp đã áp dụng.' },
    corrections: {
      type: 'array', description: 'Các từ gõ sai đã được tìm thêm theo từ gần nhất trong tài liệu của chính người dùng.',
      items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } },
    },
    semanticDegraded: { type: 'boolean', description: 'true khi tìm theo ý nghĩa tạm không dùng được và chỉ có kết quả theo từ khóa.' },
    totalHint: { type: 'integer', nullable: true, description: 'Tổng số kết quả khớp (khi có từ khóa).' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          document: { type: 'object', additionalProperties: true, description: 'Giống một phần tử của GET /api/documents.' },
          score: { type: 'number', nullable: true },
          matchedBy: { type: 'array', items: { type: 'string', enum: ['keyword', 'semantic'] } },
          titleHighlights: { type: 'array', items: range, description: 'Vị trí [bắt đầu, kết thúc) cần tô sáng trong tiêu đề.' },
          match: {
            type: 'object', nullable: true,
            properties: {
              source: { type: 'string', enum: ['chunk', 'summary', 'fields'] }, chunkId: { type: 'string', format: 'uuid', nullable: true },
              pageFrom: { type: 'integer', nullable: true }, pageTo: { type: 'integer', nullable: true },
              snippet: { type: 'string', description: 'Văn bản thuần (không phải HTML).' }, highlights: { type: 'array', items: range },
            },
          },
        },
      },
    },
    nextCursor: { type: 'string', nullable: true },
  },
};

@ApiTags('Search')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller('search')
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class SearchController {
  constructor(@Inject(SearchService) private readonly searchService: SearchService) {}

  @Get()
  @ApiOperation({ summary: 'Tìm tài liệu theo từ khóa (có dấu hoặc không dấu) trên tên, thông tin đã xác nhận, tóm tắt và nội dung; kèm bộ lọc.' })
  @ApiOkResponse({ schema: resultSchema })
  @ApiBadRequestResponse({ description: 'Tham số không hợp lệ (fieldErrors theo từng trường).' })
  search(@Req() request: AuthRequest, @Query() query: SearchQuery): Promise<SearchResult> {
    return this.searchService.search(request.auth!.user.id, query);
  }
}
