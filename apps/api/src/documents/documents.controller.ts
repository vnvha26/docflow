import {
  Body, Controller, Delete, Get, HttpCode, Inject, Logger, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, Res, UploadedFile,
  UseFilters, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiAcceptedResponse, ApiBearerAuth, ApiConflictResponse, ApiBody, ApiConsumes, ApiCreatedResponse, ApiNoContentResponse, ApiNotFoundResponse,
  ApiOkResponse, ApiOperation, ApiPayloadTooLargeResponse, ApiProduces, ApiTags, ApiTooManyRequestsResponse, ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse, ApiUnsupportedMediaTypeResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { memoryStorage } from 'multer';
import { pipeline } from 'node:stream/promises';
import { AccessTokenGuard, AuthOriginGuard } from '../auth/auth.guards';
import { AuthRequest } from '../auth/auth.types';
import { TrashService } from '../retention/trash.service';
import { EditSummaryDto } from '../summary/summary.dto';
import { SummaryService, SummaryView } from '../summary/summary.service';
import { CheckDuplicateDto, ListDocumentsQuery, UpdateDocumentDto, UploadDocumentDto } from './documents.dto';
import { DuplicateCheck } from './duplicates';
import { DocumentsService, UploadedFile as StoredUpload } from './documents.service';
import { DocumentSummary, MAX_UPLOAD_BYTES, MAX_UPLOAD_MB, RenameResult, StorageUsage, UploadResult } from './documents.types';
import { contentDisposition } from './file-name';
import { TEXT_MIME_TYPES } from './file-type';
import { UploadErrorsFilter } from './upload-errors.filter';
import { UploadGuard } from './upload.guard';

const summarySchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' }, title: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' },
    typeCode: { type: 'string', nullable: true }, folderId: { type: 'string', format: 'uuid', nullable: true },
    organizing: { type: 'boolean', description: 'Đang chờ DocFlow tự xếp vào thư mục.' },
    status: { type: 'string', enum: ['PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'UNSUPPORTED'] },
    file: { type: 'object', properties: { name: { type: 'string' }, mimeType: { type: 'string' }, byteSize: { type: 'integer' } } },
    originalAvailable: { type: 'boolean' }, originalDeleting: { type: 'boolean' },
    updatedAt: { type: 'string', format: 'date-time' }, pageCount: { type: 'integer', nullable: true },
    summaryStatus: { type: 'string', enum: ['PENDING', 'READY', 'FAILED'], nullable: true }, originalInTrash: { type: 'boolean' },
    extractionStatus: { type: 'string', enum: ['PENDING', 'CONFIRMED'], nullable: true, description: 'Thông tin trích xuất đang chờ duyệt hay đã xác nhận.' },
    extractedHeadline: { type: 'string', nullable: true, description: 'Tóm lược ngắn, ví dụ "523.000 ₫ · Hạn 15/11/2026".' },
  },
};

const summaryViewSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['NONE', 'PENDING', 'READY', 'FAILED'] },
    text: { type: 'string', nullable: true }, keyPoints: { type: 'array', items: { type: 'string' } },
    details: {
      type: 'object', nullable: true, description: 'Chỉ có với ảnh thường: mẫu mô tả ảnh.',
      properties: {
        setting: { type: 'string', enum: ['indoor', 'outdoor', 'unknown'] }, place: { type: 'string', nullable: true },
        peopleCount: { type: 'integer', nullable: true }, people: { type: 'string', nullable: true },
        weather: { type: 'string', nullable: true, enum: ['sunny', 'partly_cloudy', 'overcast', 'rainy', 'foggy', 'snowy', 'stormy'] },
        timeOfDay: { type: 'string', enum: ['day', 'night', 'dawn_dusk', 'unknown'] },
        mainObjects: { type: 'array', items: { type: 'string' } }, tags: { type: 'array', items: { type: 'string' } },
      },
    },
    partial: { type: 'boolean', description: 'Tài liệu quá dài, tóm tắt chỉ dựa trên phần đầu.' },
    problem: { type: 'string', nullable: true, description: 'Mã lỗi khi FAILED.' },
    canRequest: { type: 'boolean', description: 'Có thể gọi POST để tóm tắt (lại).' },
    editedAt: { type: 'string', format: 'date-time', nullable: true, description: 'Người dùng đã sửa; AI không ghi đè.' },
    updatedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

const matchSchema = {
  type: 'object',
  properties: {
    documentId: { type: 'string', format: 'uuid' }, title: { type: 'string' }, folderId: { type: 'string', format: 'uuid', nullable: true },
    location: { type: 'string', nullable: true }, state: { type: 'string', enum: ['full', 'no-original', 'original-trashed', 'trashed'] },
    sameFolder: { type: 'boolean' }, trashId: { type: 'string', format: 'uuid', nullable: true },
  },
};
const duplicateSchema = {
  type: 'object',
  properties: {
    situation: { type: 'string', enum: ['new', 'auto-supplement', 'ask'], description: 'new: chưa có; auto-supplement: sẽ tự bổ sung bản gốc; ask: cần người dùng chọn.' },
    primary: { ...matchSchema, nullable: true }, matches: { type: 'array', items: matchSchema },
    options: { type: 'array', items: { type: 'string', enum: ['new', 'skip', 'supplement', 'restore'] } },
  },
};

@ApiTags('Documents')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller('documents')
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class DocumentsController {
  private readonly logger = new Logger(DocumentsController.name);

  constructor(
    @Inject(DocumentsService) private readonly documents: DocumentsService,
    @Inject(TrashService) private readonly trash: TrashService,
    @Inject(SummaryService) private readonly summaries: SummaryService,
  ) {}

  @Post()
  @UseGuards(UploadGuard)
  @UseFilters(UploadErrorsFilter)
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5, fieldSize: 2048, parts: 7 },
    defParamCharset: 'utf8',
  } as Parameters<typeof FileInterceptor>[1]))
  @ApiOperation({ summary: `Tải lên PDF/DOCX/TXT ≤ ${MAX_UPLOAD_MB} MB. Trùng nội dung với tài liệu đã có → 200 và trả tài liệu cũ.` })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' }, title: { type: 'string', maxLength: 255 }, folderId: { type: 'string', format: 'uuid' } } } })
  @ApiCreatedResponse({ schema: { type: 'object', properties: { document: summarySchema, duplicate: { type: 'boolean' }, renamed: { type: 'boolean' }, supplemented: { type: 'boolean' }, conflict: duplicateSchema } } })
  @ApiPayloadTooLargeResponse({ description: `Tệp quá ${MAX_UPLOAD_MB} MB hoặc vượt hạn mức bản gốc mức 3.` })
  @ApiUnsupportedMediaTypeResponse({ description: 'Không phải PDF, DOCX hoặc TXT UTF-8 (kiểm bằng nội dung tệp).' })
  @ApiTooManyRequestsResponse()
  async upload(
    @UploadedFile() file: StoredUpload | undefined,
    @Body() body: UploadDocumentDto,
    @Req() request: AuthRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<UploadResult> {
    const result = await this.documents.upload(request.auth!.user.id, file, body.title, body.folderId ?? null,
      body.onDuplicate ? { mode: body.onDuplicate, targetId: body.targetId } : undefined, body.autoOrganize === 'true');
    response.status(result.duplicate ? 200 : 201);
    return result;
  }

  @Post('check')
  @HttpCode(200)
  @ApiOperation({ summary: 'Hỏi trước khi tải lên: tệp có mã SHA-256 này đã có trong thư viện hay thùng rác chưa, và có những lựa chọn nào.' })
  @ApiOkResponse({ schema: duplicateSchema })
  check(@Req() request: AuthRequest, @Body() body: CheckDuplicateDto): Promise<DuplicateCheck> {
    return this.documents.check(request.auth!.user.id, body.sha256, body.size, body.folderId ?? null);
  }

  @Get()
  @ApiOperation({ summary: 'Danh sách tài liệu của người dùng hiện tại, mới nhất trước (phân trang bằng cursor).' })
  @ApiOkResponse({ schema: { type: 'object', properties: { items: { type: 'array', items: summarySchema }, nextCursor: { type: 'string', nullable: true } } } })
  list(@Req() request: AuthRequest, @Query() query: ListDocumentsQuery): Promise<{ items: DocumentSummary[]; nextCursor: string | null }> {
    return this.documents.list(request.auth!.user.id, query.cursor, query.limit, { type: query.type, docType: query.docType, review: query.review, folder: query.folder?.toLowerCase(), sort: query.sort });
  }

  @Get('usage')
  @ApiOperation({ summary: 'Dung lượng bản gốc mã hóa (mức 3) đã dùng và hạn mức.' })
  @ApiOkResponse({ schema: { type: 'object', properties: { encryptedBytes: { type: 'integer' }, quotaBytes: { type: 'integer' } } } })
  usage(@Req() request: AuthRequest): Promise<StorageUsage> {
    return this.documents.usage(request.auth!.user.id);
  }

  @Get(':id')
  @ApiOkResponse({ schema: summarySchema })
  @ApiNotFoundResponse()
  get(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest): Promise<DocumentSummary> {
    return this.documents.get(request.auth!.user.id, id);
  }

  @Get(':id/summary')
  @ApiOperation({ summary: 'Tóm tắt (tài liệu có chữ) hoặc mô tả ảnh (ảnh thường) của phiên bản mới nhất: NONE, PENDING, READY hoặc FAILED.' })
  @ApiOkResponse({ schema: summaryViewSchema })
  @ApiNotFoundResponse()
  summary(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest): Promise<SummaryView> {
    return this.summaries.get(request.auth!.user.id, id);
  }

  @Post(':id/summary')
  @HttpCode(202)
  @ApiOperation({ summary: 'Yêu cầu tóm tắt (lại) khi chưa có hoặc lần trước lỗi. Đang làm hoặc đã có thì trả trạng thái hiện tại.' })
  @ApiAcceptedResponse({ schema: summaryViewSchema })
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'Tài liệu chưa đọc được nội dung hoặc không còn nội dung chữ.' })
  requestSummary(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest): Promise<SummaryView> {
    return this.summaries.request(request.auth!.user.id, id);
  }

  @Put(':id/summary')
  @ApiOperation({ summary: 'Người dùng sửa tóm tắt (và mẫu mô tả với ảnh). Bản đã sửa không bị AI ghi đè; job tóm tắt đang chờ bị hủy.' })
  @ApiOkResponse({ schema: summaryViewSchema })
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'Tóm tắt đã đổi kể từ lúc mở để sửa (expectedUpdatedAt không khớp).' })
  editSummary(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest, @Body() body: EditSummaryDto): Promise<SummaryView> {
    return this.summaries.edit(request.auth!.user.id, id, body);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Đổi tên hiển thị và/hoặc chuyển tài liệu sang thư mục khác. Trùng tên trong thư mục → tự thêm hậu tố.' })
  @ApiOkResponse({ schema: { type: 'object', properties: { document: summarySchema, renamed: { type: 'boolean' } } } })
  @ApiNotFoundResponse({ description: 'Tài liệu hoặc thư mục không phải của bạn.' })
  update(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest, @Body() body: UpdateDocumentDto): Promise<RenameResult> {
    return this.documents.update(request.auth!.user.id, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Đưa tài liệu vào thùng rác: ẩn khỏi danh sách và khóa mọi đường dẫn; khôi phục được tới khi hết hạn hoặc bị xóa vĩnh viễn.' })
  @ApiNoContentResponse()
  @ApiNotFoundResponse({ description: 'Không phải tài liệu của bạn hoặc đã bị xóa.' })
  async remove(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest): Promise<void> {
    await this.trash.trashDocument(request.auth!.user.id, id);
  }

  @Get(':id/preview')
  @ApiOperation({ summary: 'Bản xem HTML của tệp DOCX (chỉ mức 3 còn bản gốc). Không giữ bố cục trang như Word.' })
  @ApiProduces('text/html')
  @ApiOkResponse({ schema: { type: 'string' } })
  @ApiNotFoundResponse({ description: 'Không phải DOCX của bạn, không ở mức 3 hoặc không còn bản gốc.' })
  @ApiUnprocessableEntityResponse({ description: 'Không tạo được bản xem cho tệp này.' })
  async preview(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest, @Res() response: Response): Promise<void> {
    const html = await this.documents.preview(request.auth!.user.id, id);
    response.status(200).set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    }).send(html);
  }

  @Delete(':id/original')
  @HttpCode(202)
  @ApiOperation({ summary: 'Đưa bản gốc vào thùng rác: không xem/tải được nữa, giữ tên, thông tin trích xuất và tóm tắt. Chỉ khi tài liệu đã đọc xong.' })
  @ApiAcceptedResponse({ schema: summarySchema })
  @ApiNotFoundResponse({ description: 'Không phải tài liệu của bạn hoặc không có bản gốc.' })
  @ApiConflictResponse({ description: 'Tài liệu đang được đọc nội dung.' })
  async deleteOriginal(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest): Promise<DocumentSummary> {
    const userId = request.auth!.user.id;
    await this.trash.trashOriginal(userId, id);
    return this.documents.get(userId, id);
  }

  @Get(':id/original')
  @HttpCode(200)
  @ApiOperation({ summary: 'Tải bản gốc mã hóa còn giữ. Giải mã và gửi dạng luồng.' })
  @ApiProduces('application/octet-stream')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  @ApiNotFoundResponse({ description: 'Không phải tài liệu của bạn hoặc không còn bản gốc.' })
  async original(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthRequest, @Res() response: Response): Promise<void> {
    const file = await this.documents.openOriginal(request.auth!.user.id, id);
    response.status(200).set({
      'Content-Type': TEXT_MIME_TYPES.includes(file.mimeType) ? `${file.mimeType}; charset=utf-8` : file.mimeType,
      'Content-Length': String(file.byteSize),
      'Content-Disposition': contentDisposition(file.fileName),
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    try {
      await pipeline(file.body, file.decrypt, response);
    } catch {
      this.logger.error(`Gửi bản gốc thất bại hoặc dữ liệu không toàn vẹn (document ${id}).`);
      response.destroy();
    }
  }
}
