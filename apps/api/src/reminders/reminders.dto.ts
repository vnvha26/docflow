import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min,
  ValidateIf,
} from 'class-validator';

export const ACTION_KINDS = ['PAYMENT', 'RENEWAL', 'CANCELLATION', 'EXPIRY', 'WARRANTY', 'CUSTOM'] as const;
export type ActionKindValue = typeof ACTION_KINDS[number];
export const EVENT_LIST_STATUSES = ['UPCOMING', 'DONE', 'SKIPPED'] as const;
export type EventListStatus = typeof EVENT_LIST_STATUSES[number];
export const SNOOZE_PRESETS = ['1h', 'tomorrow', '3d'] as const;
export type SnoozePreset = typeof SNOOZE_PRESETS[number];
export const MAX_LEAD_MINUTES = 129_600;
export const MAX_LEADS = 5;

const REVISION = /^[1-9]\d{0,18}$/;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const present = (_object: object, value: unknown) => value !== undefined && value !== null;
const defined = (_object: object, value: unknown) => value !== undefined;

const list = ({ value }: { value: unknown }): unknown => {
  if (value === undefined) return undefined;
  const items = Array.isArray(value) ? value : [value];
  return items.flatMap((item) => (typeof item === 'string' ? item.split(',') : [item])).map((item) => (typeof item === 'string' ? item.trim() : item)).filter((item) => item !== '');
};

const bool = ({ value }: { value: unknown }): unknown => (value === 'true' ? true : value === 'false' ? false : value);

export class EventsQuery {
  @ApiPropertyOptional({ example: '2026-12-14', description: 'Ngày hạn từ (YYYY-MM-DD, theo múi giờ của bạn).' })
  @IsOptional()
  @Matches(DATE, { message: 'Ngày bắt đầu không hợp lệ.' })
  from?: string;

  @ApiPropertyOptional({ example: '2027-03-14', description: 'Ngày hạn đến (YYYY-MM-DD).' })
  @IsOptional()
  @Matches(DATE, { message: 'Ngày kết thúc không hợp lệ.' })
  to?: string;

  @ApiPropertyOptional({ isArray: true, enum: EVENT_LIST_STATUSES, description: 'Có thể truyền nhiều lần hoặc phân tách bằng dấu phẩy. Mặc định UPCOMING.' })
  @IsOptional()
  @Transform(list)
  @IsArray({ message: 'Trạng thái không hợp lệ.' })
  @ArrayMaxSize(3, { message: 'Trạng thái không hợp lệ.' })
  @IsIn(EVENT_LIST_STATUSES, { each: true, message: 'Trạng thái không hợp lệ.' })
  status?: EventListStatus[];

  @ApiPropertyOptional({ isArray: true, enum: ACTION_KINDS, description: 'Lọc theo loại việc.' })
  @IsOptional()
  @Transform(list)
  @IsArray({ message: 'Loại việc không hợp lệ.' })
  @ArrayMaxSize(6, { message: 'Loại việc không hợp lệ.' })
  @IsIn(ACTION_KINDS, { each: true, message: 'Loại việc không hợp lệ.' })
  kind?: ActionKindValue[];

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'Tài liệu không hợp lệ.' })
  documentId?: string;

  @ApiPropertyOptional({ description: 'Kèm việc quá hạn (trước from). Mặc định true khi lọc UPCOMING có from.' })
  @IsOptional()
  @Transform(bool)
  @IsBoolean({ message: 'includeOverdue phải là true hoặc false.' })
  includeOverdue?: boolean;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit phải là số nguyên.' })
  @Min(1, { message: 'limit tối thiểu là 1.' })
  @Max(100, { message: 'limit tối đa là 100.' })
  limit?: number;

  @ApiPropertyOptional({ description: 'Giá trị nextCursor của trang trước.' })
  @IsOptional()
  @Matches(/^[A-Za-z0-9_-]{1,200}$/, { message: 'Con trỏ phân trang không hợp lệ.' })
  cursor?: string;
}

export class ObligationsQuery {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'Tài liệu không hợp lệ.' })
  documentId?: string;

  @ApiPropertyOptional({ enum: ['ACTIVE', 'COMPLETED', 'CANCELLED'], description: 'Mặc định ACTIVE.' })
  @IsOptional()
  @IsIn(['ACTIVE', 'COMPLETED', 'CANCELLED'], { message: 'Trạng thái không hợp lệ.' })
  status?: 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
}

export class RevisionDto {
  @ApiProperty({ example: '3', description: 'revision của mục lúc bạn mở màn hình.' })
  @Matches(REVISION, { message: 'Phiên bản không hợp lệ.' })
  expectedRevision!: string;
}

export class SnoozeDto extends RevisionDto {
  @ApiPropertyOptional({ enum: SNOOZE_PRESETS, description: '1h = sau 1 giờ; tomorrow = 9:00 ngày mai; 3d = 9:00 sau 3 ngày (theo múi giờ của bạn).' })
  @ValidateIf(present)
  @IsIn(SNOOZE_PRESETS, { message: 'Mốc hoãn không hợp lệ.' })
  preset?: SnoozePreset | null;

  @ApiPropertyOptional({ format: 'date-time', description: 'Thời điểm nhắc lại cụ thể (khi không dùng preset).' })
  @ValidateIf(present)
  @IsISO8601({ strict: true }, { message: 'Thời điểm hoãn không hợp lệ.' })
  until?: string | null;
}

export class UpdateActionDto extends RevisionDto {
  @ApiPropertyOptional({ maxLength: 200 })
  @ValidateIf(defined)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Tiêu đề phải là chuỗi ký tự.' })
  @Matches(/\S/, { message: 'Tiêu đề không được để trống.' })
  @MaxLength(200, { message: 'Tiêu đề không được vượt quá 200 ký tự.' })
  title?: string;

  @ApiPropertyOptional({ enum: ACTION_KINDS })
  @ValidateIf(defined)
  @IsIn(ACTION_KINDS, { message: 'Loại việc không hợp lệ.' })
  kind?: ActionKindValue;

  @ApiPropertyOptional({ type: Number, nullable: true, minimum: 0, description: 'null để bỏ số tiền (khi đó currency cũng phải null).' })
  @ValidateIf(present)
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false }, { message: 'Số tiền không hợp lệ.' })
  @Min(0, { message: 'Số tiền không được âm.' })
  @Max(999_999_999_999_999, { message: 'Số tiền quá lớn.' })
  amount?: number | null;

  @ApiPropertyOptional({ nullable: true, example: 'VND' })
  @ValidateIf(present)
  @Matches(/^[A-Z]{3}$/, { message: 'Mã tiền tệ gồm 3 chữ in hoa, ví dụ VND.' })
  currency?: string | null;

  @ApiPropertyOptional({ nullable: true, example: '09:00', description: 'Giờ nhắc HH:MM theo múi giờ của bạn; null = mặc định 09:00.' })
  @ValidateIf(present)
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'Giờ nhắc phải có dạng HH:MM.' })
  anchorTime?: string | null;

  @ApiPropertyOptional({ type: [Number], example: [10080, 4320, 0], description: 'Nhắc trước hạn bao nhiêu phút; tối đa 5 mốc, mỗi mốc 0..129600 (90 ngày).' })
  @ValidateIf(defined)
  @IsArray({ message: 'Danh sách mốc nhắc không hợp lệ.' })
  @ArrayMaxSize(MAX_LEADS, { message: `Tối đa ${MAX_LEADS} mốc nhắc.` })
  @ArrayUnique({ message: 'Các mốc nhắc không được trùng nhau.' })
  @IsInt({ each: true, message: 'Mốc nhắc phải là số phút nguyên.' })
  @Min(0, { each: true, message: 'Mốc nhắc không được âm.' })
  @Max(MAX_LEAD_MINUTES, { each: true, message: 'Mốc nhắc tối đa là 90 ngày trước hạn.' })
  leadMinutes?: number[];

  @ApiPropertyOptional({ enum: ['ACTIVE', 'PAUSED', 'CANCELLED'], description: 'PAUSED tạm dừng nhắc; CANCELLED hủy các kỳ chưa tới.' })
  @ValidateIf(defined)
  @IsIn(['ACTIVE', 'PAUSED', 'CANCELLED'], { message: 'Trạng thái không hợp lệ.' })
  status?: 'ACTIVE' | 'PAUSED' | 'CANCELLED';
}
