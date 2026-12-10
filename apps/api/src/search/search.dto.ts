import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { DOCUMENT_TYPE_FILTERS, DocumentTypeFilter } from '../documents/documents.types';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() || undefined : value);
const optionalNumber = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : Number(trimmed);
  }
  return value;
};
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const SEARCH_MODES = ['hybrid', 'keyword'] as const;
export const DATE_SCOPES = ['business', 'uploaded'] as const;
export const CURRENCIES = ['VND', 'USD'] as const;
export const MAX_AMOUNT = 1e15;
export const SEARCH_SORTS = ['relevance', 'newest', 'oldest', 'amountDesc', 'amountAsc'] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

export class SearchQuery {
  @ApiPropertyOptional({ maxLength: 300, description: 'Từ khóa, có dấu hoặc không dấu. Bỏ trống = chỉ lọc.' })
  @IsOptional()
  @Transform(trim)
  @IsString({ message: 'Từ khóa không hợp lệ.' })
  @MaxLength(300, { message: 'Từ khóa tối đa 300 ký tự.' })
  q?: string;

  @ApiPropertyOptional({ enum: SEARCH_MODES, default: 'hybrid', description: 'Hiện chỉ có tìm theo từ khóa; hybrid sẽ thêm tìm theo ý nghĩa.' })
  @IsOptional()
  @IsIn(SEARCH_MODES, { message: 'Chế độ tìm không hợp lệ.' })
  mode?: (typeof SEARCH_MODES)[number];

  @ApiPropertyOptional({ enum: SEARCH_SORTS, description: 'Mặc định: relevance khi có từ khóa, newest khi không có.' })
  @IsOptional()
  @IsIn(SEARCH_SORTS, { message: 'Cách sắp xếp không hợp lệ.' })
  sort?: SearchSort;

  @ApiPropertyOptional({ description: 'Mã loại tài liệu, hoặc UNCLASSIFIED.' })
  @IsOptional()
  @Matches(/^[A-Z][A-Z0-9_]{1,63}$/, { message: 'Loại tài liệu không hợp lệ.' })
  docType?: string;

  @ApiPropertyOptional({ enum: DOCUMENT_TYPE_FILTERS })
  @IsOptional()
  @IsIn(DOCUMENT_TYPE_FILTERS, { message: 'Định dạng tệp không hợp lệ.' })
  fileType?: DocumentTypeFilter;

  @ApiPropertyOptional({ description: 'UUID thư mục (tìm cả thư mục con) hoặc none = "Chưa phân loại".' })
  @IsOptional()
  @Matches(/^(none|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, { message: 'Thư mục không hợp lệ.' })
  folderId?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @Matches(DAY, { message: 'Ngày bắt đầu không hợp lệ.' })
  dateFrom?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @Matches(DAY, { message: 'Ngày kết thúc không hợp lệ.' })
  dateTo?: string;

  @ApiPropertyOptional({ enum: DATE_SCOPES, default: 'business', description: 'business = các mốc ngày đã xác nhận (hạn, bắt đầu, hết hạn…); uploaded = ngày tải lên.' })
  @IsOptional()
  @IsIn(DATE_SCOPES, { message: 'Loại ngày không hợp lệ.' })
  dateScope?: (typeof DATE_SCOPES)[number];

  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @Transform(optionalNumber)
  @IsNumber({ allowNaN: false, allowInfinity: false }, { message: 'Số tiền không hợp lệ.' })
  @Min(0, { message: 'Số tiền không được âm.' })
  @Max(MAX_AMOUNT, { message: 'Số tiền quá lớn.' })
  amountMin?: number;

  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @Transform(optionalNumber)
  @IsNumber({ allowNaN: false, allowInfinity: false }, { message: 'Số tiền không hợp lệ.' })
  @Min(0, { message: 'Số tiền không được âm.' })
  @Max(MAX_AMOUNT, { message: 'Số tiền quá lớn.' })
  amountMax?: number;

  @ApiPropertyOptional({ enum: CURRENCIES })
  @IsOptional()
  @IsIn(CURRENCIES, { message: 'Tiền tệ không hợp lệ.' })
  currency?: (typeof CURRENCIES)[number];

  @ApiPropertyOptional({ maxLength: 120, description: 'Bên liên quan (nhà cung cấp, bên cho thuê, nơi bán), không phân biệt dấu.' })
  @IsOptional()
  @Transform(trim)
  @IsString({ message: 'Bên liên quan không hợp lệ.' })
  @MaxLength(120, { message: 'Bên liên quan tối đa 120 ký tự.' })
  counterparty?: string;

  @ApiPropertyOptional({ description: 'Giá trị nextCursor của trang trước.' })
  @IsOptional()
  @Matches(/^[A-Za-z0-9_-]{1,400}$/, { message: 'Con trỏ phân trang không hợp lệ.' })
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 20 })
  @IsOptional()
  @Transform(optionalNumber)
  @IsInt({ message: 'limit phải là số nguyên.' })
  @Min(1, { message: 'limit tối thiểu là 1.' })
  @Max(50, { message: 'limit tối đa là 50.' })
  limit?: number;
}
