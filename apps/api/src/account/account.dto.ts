import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MaxLength, ValidateBy, ValidateIf, ValidationOptions } from 'class-validator';
import { isTimeZone } from './timezone';

function IsTimeZone(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy({ name: 'isTimeZone', validator: { validate: isTimeZone } }, options);
}

export class UpdateAccountDto {
  @ApiPropertyOptional({ maxLength: 100, nullable: true, example: 'Nguyễn An', description: 'Chuỗi rỗng sẽ xóa tên hiển thị.' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  @IsString({ message: 'Tên hiển thị phải là chuỗi ký tự.' })
  @MaxLength(100, { message: 'Tên hiển thị không được vượt quá 100 ký tự.' })
  displayName?: string;

  @ApiPropertyOptional({ maxLength: 64, example: 'Asia/Ho_Chi_Minh', description: 'Tên múi giờ IANA.' })
  // Not @IsOptional(): it also skips null, which would reach the NOT NULL column as a 500.
  // Omitting the field keeps the current zone; null is rejected like any invalid zone.
  @ValidateIf((_object: object, value: unknown) => value !== undefined)
  @IsTimeZone({ message: 'Múi giờ không hợp lệ. Chọn một múi giờ trong danh sách.' })
  timezone?: string;

  @ApiPropertyOptional({ enum: ['MINIMAL', 'DETAILED'], description: 'Mức chi tiết của tin nhắc: MINIMAL chỉ gửi loại việc, tiêu đề và hạn; DETAILED thêm số tiền và bên liên quan.' })
  @ValidateIf((_object: object, value: unknown) => value !== undefined)
  @IsIn(['MINIMAL', 'DETAILED'], { message: 'Mức chi tiết tin nhắc không hợp lệ.' })
  notificationDetail?: 'MINIMAL' | 'DETAILED';
}
