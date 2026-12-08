import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsInt, IsObject, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf,
} from 'class-validator';

const TYPE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const REVISION = /^[1-9]\d{0,18}$/;
const present = (_object: object, value: unknown) => value !== undefined && value !== null;

export class ReviewQuery {
  @ApiPropertyOptional({ description: 'Lọc theo loại tài liệu (mã trong /api/document-types).' })
  @IsOptional()
  @Matches(TYPE_CODE, { message: 'Loại tài liệu không hợp lệ.' })
  typeCode?: string;

  @ApiPropertyOptional({ description: 'Giá trị nextCursor của trang trước.' })
  @IsOptional()
  @Matches(/^[A-Za-z0-9_-]{1,400}$/, { message: 'Con trỏ phân trang không hợp lệ.' })
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit phải là số nguyên.' })
  @Min(1, { message: 'limit tối thiểu là 1.' })
  @Max(50, { message: 'limit tối đa là 50.' })
  limit?: number;
}

export class FieldsDto {
  @ApiProperty({ description: 'Mã loại tài liệu.' })
  @Matches(TYPE_CODE, { message: 'Chọn loại tài liệu.' })
  typeCode!: string;

  @ApiProperty({ type: 'object', additionalProperties: true, description: 'Giá trị từng trường theo fieldSchema: ngày YYYY-MM-DD, tiền là số.' })
  @IsObject({ message: 'Thông tin không hợp lệ.' })
  fields!: Record<string, unknown>;
}

export class ConfirmDto extends FieldsDto {
  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'Bản đang chờ duyệt hoặc đã xác nhận cần lưu; bỏ trống khi nhập thủ công lần đầu.' })
  @ValidateIf(present)
  @IsUUID(undefined, { message: 'Thông tin trích xuất không hợp lệ.' })
  metadataId?: string | null;

  @ApiProperty({ description: 'revision của bản trích xuất (hoặc của tài liệu khi nhập thủ công) lúc mở form.' })
  @Matches(REVISION, { message: 'Phiên bản không hợp lệ.' })
  expectedRevision!: string;

  @ApiPropertyOptional({ type: [String], description: 'sourceKey của các nhắc việc bạn bỏ chọn.' })
  @IsOptional()
  @IsArray({ message: 'Danh sách nhắc việc không hợp lệ.' })
  @ArrayMaxSize(20, { message: 'Danh sách nhắc việc không hợp lệ.' })
  @IsString({ each: true, message: 'Danh sách nhắc việc không hợp lệ.' })
  @MaxLength(128, { each: true, message: 'Danh sách nhắc việc không hợp lệ.' })
  disabledSources?: string[];
}

export class RejectDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'Thông tin trích xuất không hợp lệ.' })
  metadataId!: string;

  @ApiProperty()
  @Matches(REVISION, { message: 'Phiên bản không hợp lệ.' })
  expectedRevision!: string;
}

export class RunDto {
  @ApiPropertyOptional({ description: 'Trích xuất theo loại này; bỏ trống để AI nhận loại lại từ đầu.' })
  @IsOptional()
  @Matches(TYPE_CODE, { message: 'Loại tài liệu không hợp lệ.' })
  typeCode?: string;
}
