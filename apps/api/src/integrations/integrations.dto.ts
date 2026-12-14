import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsIn } from 'class-validator';

export class TelegramToggleDto {
  @ApiProperty({ description: 'Bật hoặc tắt nhận nhắc qua Telegram.' })
  @IsBoolean({ message: 'enabled phải là true hoặc false.' })
  enabled!: boolean;
}

export class NotificationDetailDto {
  @ApiProperty({ enum: ['MINIMAL', 'DETAILED'], description: 'MINIMAL: chỉ loại việc, tiêu đề, ngày hạn; DETAILED: thêm số tiền và bên liên quan.' })
  @IsIn(['MINIMAL', 'DETAILED'], { message: 'Mức chi tiết phải là MINIMAL hoặc DETAILED.' })
  notificationDetail!: 'MINIMAL' | 'DETAILED';
}
