import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsISO8601, IsObject, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { EDIT_MAX_CHARS, EDIT_MAX_POINTS, SUMMARY_POINT_CHARS } from './summary-text';

export class EditSummaryDto {
  @ApiProperty({ maxLength: EDIT_MAX_CHARS, description: 'Nội dung tóm tắt (hoặc mô tả ảnh) do người dùng sửa.' })
  @IsString({ message: 'Tóm tắt phải là chuỗi ký tự.' })
  @MaxLength(EDIT_MAX_CHARS, { message: `Tóm tắt không được vượt quá ${EDIT_MAX_CHARS} ký tự.` })
  text!: string;

  @ApiPropertyOptional({ type: [String], maxItems: EDIT_MAX_POINTS, description: 'Các điểm đáng chú ý; bỏ trống = không có.' })
  @IsOptional()
  @IsArray({ message: 'Điểm đáng chú ý phải là danh sách.' })
  @ArrayMaxSize(EDIT_MAX_POINTS, { message: `Tối đa ${EDIT_MAX_POINTS} điểm đáng chú ý.` })
  @IsString({ each: true, message: 'Mỗi điểm đáng chú ý phải là chuỗi ký tự.' })
  @MaxLength(SUMMARY_POINT_CHARS, { each: true, message: `Mỗi điểm đáng chú ý tối đa ${SUMMARY_POINT_CHARS} ký tự.` })
  keyPoints?: string[];

  @ApiPropertyOptional({ type: 'object', nullable: true, additionalProperties: true, description: 'Chỉ với ảnh thường: mẫu mô tả ảnh đã sửa.' })
  @ValidateIf((_object: object, value: unknown) => value !== undefined && value !== null)
  @IsObject({ message: 'Thông tin ảnh không hợp lệ.' })
  details?: Record<string, unknown> | null;

  @ApiProperty({ nullable: true, description: 'updatedAt của bản tóm tắt lúc mở để sửa (null nếu chưa có); khác bản hiện tại → 409.' })
  @ValidateIf((_object: object, value: unknown) => value !== null)
  @IsISO8601({ strict: true }, { message: 'Mốc cập nhật không hợp lệ.' })
  expectedUpdatedAt!: string | null;
}
