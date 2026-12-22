import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

export const QA_SCOPES = ['ALL', 'DOCUMENT', 'DOC_TYPE', 'FOLDER'] as const;
export type QaScopeName = (typeof QA_SCOPES)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value);
const keepLines = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() : value);
const optionalNumber = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : Number(trimmed);
  }
  return value;
};

export class MessageDto {
  @ApiProperty({ minLength: 2, maxLength: 1000, description: 'Câu hỏi về tài liệu của bạn.' })
  @Transform(keepLines)
  @IsString({ message: 'Nhập câu hỏi.' })
  @MinLength(2, { message: 'Câu hỏi quá ngắn.' })
  @MaxLength(1000, { message: 'Câu hỏi tối đa 1.000 ký tự.' })
  question!: string;

  @ApiPropertyOptional({ type: [String], format: 'uuid', maxItems: 3, description: 'Tài liệu ghim thêm cho riêng lượt hỏi này (gõ @ trên web).' })
  @IsOptional()
  @IsArray({ message: 'Danh sách tài liệu ghim không hợp lệ.' })
  @ArrayMaxSize(3, { message: 'Chỉ ghim tối đa 3 tài liệu.' })
  @ArrayUnique({ message: 'Tài liệu ghim bị trùng.' })
  @IsUUID('all', { each: true, message: 'Tài liệu ghim không hợp lệ.' })
  documentIds?: string[];
}

export class CreateConversationDto extends MessageDto {
  @ApiPropertyOptional({ enum: QA_SCOPES, default: 'ALL', description: 'Phạm vi tìm câu trả lời.' })
  @IsOptional()
  @IsIn(QA_SCOPES, { message: 'Phạm vi không hợp lệ.' })
  scope?: QaScopeName;

  @ApiPropertyOptional({ format: 'uuid', description: 'Bắt buộc khi scope = DOCUMENT.' })
  @IsOptional()
  @IsUUID('all', { message: 'Tài liệu không hợp lệ.' })
  documentId?: string;

  @ApiPropertyOptional({ description: 'Mã loại tài liệu; bắt buộc khi scope = DOC_TYPE.' })
  @IsOptional()
  @Matches(/^[A-Z][A-Z0-9_]{1,63}$/, { message: 'Loại tài liệu không hợp lệ.' })
  docType?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Bắt buộc khi scope = FOLDER (gồm cả thư mục con).' })
  @IsOptional()
  @IsUUID('all', { message: 'Thư mục không hợp lệ.' })
  folderId?: string;
}

export class RenameConversationDto {
  @ApiProperty({ minLength: 1, maxLength: 120 })
  @Transform(trim)
  @IsString({ message: 'Nhập tên cuộc trò chuyện.' })
  @MinLength(1, { message: 'Nhập tên cuộc trò chuyện.' })
  @MaxLength(120, { message: 'Tên tối đa 120 ký tự.' })
  title!: string;
}

export class ConversationsQuery {
  @ApiPropertyOptional({ format: 'uuid', description: 'Chỉ các cuộc trò chuyện về một tài liệu.' })
  @IsOptional()
  @IsUUID('all', { message: 'Tài liệu không hợp lệ.' })
  documentId?: string;

  @ApiPropertyOptional({ description: 'Giá trị nextCursor của trang trước.' })
  @IsOptional()
  @Matches(/^[A-Za-z0-9_-]{1,400}$/, { message: 'Con trỏ phân trang không hợp lệ.' })
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 30 })
  @IsOptional()
  @Transform(optionalNumber)
  @IsInt({ message: 'limit phải là số nguyên.' })
  @Min(1, { message: 'limit tối thiểu là 1.' })
  @Max(50, { message: 'limit tối đa là 50.' })
  limit?: number;
}
