import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateIf, ValidateNested,
} from 'class-validator';
import { MAX_FOLDER_NAME } from '../folders/names';

const present = (_object: object, value: unknown) => value !== undefined && value !== null;
export const MAX_SUGGESTIONS = 100;
export const CONFIRM_ACTIONS = ['suggested', 'folder', 'skip'] as const;
export type ConfirmAction = (typeof CONFIRM_ACTIONS)[number];

export class SuggestionIdsDto {
  @ApiProperty({ type: [String], format: 'uuid', minItems: 1, maxItems: MAX_SUGGESTIONS })
  @IsArray({ message: 'Danh sách gợi ý không hợp lệ.' })
  @ArrayMinSize(1, { message: 'Chọn ít nhất một tệp.' })
  @ArrayMaxSize(MAX_SUGGESTIONS, { message: `Mỗi lần xử lý tối đa ${MAX_SUGGESTIONS} tệp.` })
  @IsUUID(undefined, { each: true, message: 'Gợi ý không hợp lệ.' })
  suggestionIds!: string[];
}

export class ConfirmItemDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'Gợi ý không hợp lệ.' })
  suggestionId!: string;

  @ApiProperty({ enum: CONFIRM_ACTIONS, description: 'suggested = theo gợi ý; folder = chuyển vào folderId bạn chọn; skip = để nguyên ở "Chưa phân loại".' })
  @IsIn(CONFIRM_ACTIONS, { message: 'Lựa chọn không hợp lệ.' })
  action!: ConfirmAction;

  @ApiPropertyOptional({ format: 'uuid', description: 'Bắt buộc khi action = folder.' })
  @ValidateIf((item: ConfirmItemDto) => item.action === 'folder' || item.folderId !== undefined)
  @IsUUID(undefined, { message: 'Chọn thư mục cho tệp này.' })
  folderId?: string;
}

export class NewFolderDto {
  @ApiProperty({ maxLength: 64 })
  @IsString({ message: 'Nhóm gợi ý không hợp lệ.' })
  @MaxLength(64, { message: 'Nhóm gợi ý không hợp lệ.' })
  groupKey!: string;

  @ApiProperty({ maxLength: MAX_FOLDER_NAME })
  @IsString({ message: 'Tên thư mục phải là chuỗi ký tự.' })
  @MaxLength(MAX_FOLDER_NAME * 2, { message: `Tên thư mục không được vượt quá ${MAX_FOLDER_NAME} ký tự.` })
  name!: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'Thư mục cha; null = ngoài cùng; bỏ trống = theo gợi ý.' })
  @ValidateIf(present)
  @IsUUID(undefined, { message: 'Thư mục cha không hợp lệ.' })
  parentId?: string | null;
}

export class ConfirmSuggestionsDto {
  @ApiProperty({ type: [ConfirmItemDto], minItems: 1, maxItems: MAX_SUGGESTIONS })
  @IsArray({ message: 'Danh sách tệp không hợp lệ.' })
  @ArrayMinSize(1, { message: 'Chọn ít nhất một tệp.' })
  @ArrayMaxSize(MAX_SUGGESTIONS, { message: `Mỗi lần xử lý tối đa ${MAX_SUGGESTIONS} tệp.` })
  @ValidateNested({ each: true })
  @Type(() => ConfirmItemDto)
  items!: ConfirmItemDto[];

  @ApiPropertyOptional({ type: [NewFolderDto], description: 'Đổi tên/chỗ đặt của thư mục mới được gợi ý, theo groupKey.' })
  @IsOptional()
  @IsArray({ message: 'Danh sách thư mục mới không hợp lệ.' })
  @ArrayMaxSize(MAX_SUGGESTIONS, { message: 'Quá nhiều thư mục mới.' })
  @ValidateNested({ each: true })
  @Type(() => NewFolderDto)
  newFolders?: NewFolderDto[];
}

export class RunOrganizeDto {
  @ApiPropertyOptional({
    type: [String], format: 'uuid', maxItems: MAX_SUGGESTIONS,
    description: 'Danh sách tài liệu cần phân loại; bỏ trống = phân loại các tài liệu đang ở Chưa phân loại.',
  })
  @IsOptional()
  @IsArray({ message: 'Danh sách tài liệu không hợp lệ.' })
  @ArrayMinSize(1, { message: 'Chọn ít nhất một tài liệu.' })
  @ArrayMaxSize(MAX_SUGGESTIONS, { message: `Mỗi lần phân loại tối đa ${MAX_SUGGESTIONS} tài liệu.` })
  @IsUUID(undefined, { each: true, message: 'Tài liệu không hợp lệ.' })
  documentIds?: string[];
}
