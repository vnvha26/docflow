import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { lockUserFiles } from '../database/locks';
import { PrismaService } from '../database/prisma.service';
import { PUBLIC_USER_SELECT, PublicUser } from '../auth/auth.types';
import { rescheduleUserReminders } from '../obligations/obligation-sync';
import { UpdateAccountDto } from './account.dto';

@Injectable()
export class AccountService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async get(userId: string): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: PUBLIC_USER_SELECT });
    if (!user) throw new NotFoundException('Không tìm thấy tài khoản.');
    return user;
  }

  async update(userId: string, input: UpdateAccountDto, now = new Date()): Promise<PublicUser> {
    const data: { displayName?: string | null; timezone?: string; notificationDetail?: 'MINIMAL' | 'DETAILED' } = {};
    if (input.displayName !== undefined) data.displayName = input.displayName || null;
    if (input.timezone !== undefined) data.timezone = input.timezone;
    if (input.notificationDetail !== undefined) data.notificationDetail = input.notificationDetail;
    if (!Object.keys(data).length) throw new BadRequestException('Không có thông tin nào để cập nhật.');
    if (data.timezone === undefined) {
      return this.prisma.user.update({ where: { id: userId }, data: { ...data, revision: { increment: 1 } }, select: PUBLIC_USER_SELECT });
    }
    return this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      const current = await transaction.user.findUnique({ where: { id: userId }, select: { timezone: true } });
      if (!current) throw new NotFoundException('Không tìm thấy tài khoản.');
      const user = await transaction.user.update({ where: { id: userId }, data: { ...data, revision: { increment: 1 } }, select: PUBLIC_USER_SELECT });
      if (data.timezone !== undefined && data.timezone !== current.timezone) {
        await transaction.action.updateMany({
          where: { userId, status: { in: ['ACTIVE', 'PAUSED'] } }, data: { timezone: data.timezone, revision: { increment: 1 } },
        });
        await rescheduleUserReminders(transaction, userId, data.timezone, now);
      }
      return user;
    });
  }
}
