import { ConflictException, HttpException, HttpStatus, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { API_CONFIG, ApiConfig } from '../config';
import { lockUserFiles } from '../database/locks';
import { PrismaService } from '../database/prisma.service';
import { backfillRemindersForIntegration } from '../obligations/obligation-sync';
import { TelegramClient, TelegramUpdate } from './telegram.client';
import { EXPIRED_LINK_MESSAGE, GROUP_CHAT_MESSAGE, HELP_MESSAGE, LINKED_MESSAGE, TAKEN_CHAT_MESSAGE, TEST_MESSAGE } from './telegram-message';

export const LINK_TTL_MS = 15 * 60_000;
export const TEST_LIMIT = 3;
export const TEST_WINDOW_MS = 10 * 60_000;
const START_CMD = /^\/start(?:@([A-Za-z0-9_]{5,32}))?(?:\s+(.*))?$/;
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
const NOT_CONFIGURED = 'Kênh Telegram chưa được bật trên máy chủ này.';
const NOT_LINKED = 'Bạn chưa liên kết Telegram.';

export interface TelegramStatus {
  configured: boolean;
  botUsername: string | null;
  linked: boolean;
  enabled: boolean;
  verifiedAt: string | null;
  targetMasked: string | null;
  pendingExpiresAt: string | null;
}

export interface IntegrationsStatus { telegram: TelegramStatus; notificationDetail: 'MINIMAL' | 'DETAILED' }
export interface TelegramLink { deepLink: string; expiresAt: string }
export type UpdateResult = { outcome: 'linked' | 'expired' | 'group' | 'taken' | 'help' | 'ignored'; chatId: string | null; reply: string | null };

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function maskTarget(target: string | null): string | null {
  if (!target) return null;
  return target.length <= 4 ? '•'.repeat(target.length) : `${'•'.repeat(Math.min(target.length - 3, 6))}${target.slice(-3)}`;
}

class TestLimitError extends HttpException {
  constructor(retryAfter: number) {
    super({ statusCode: HttpStatus.TOO_MANY_REQUESTS, message: 'Bạn đã gửi tin thử quá nhiều. Vui lòng thử lại sau ít phút.', retryAfter }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

@Injectable()
export class IntegrationsService {
  private readonly logger = new Logger(IntegrationsService.name);
  private readonly tests = new Map<string, number[]>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TelegramClient) private readonly telegram: TelegramClient,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  private requireConfigured(): void {
    if (!this.telegram.enabled) throw new ConflictException(NOT_CONFIGURED);
  }

  async status(userId: string, now = new Date()): Promise<IntegrationsStatus> {
    const [user, row] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { notificationDetail: true } }),
      this.prisma.integration.findUnique({ where: { userId_kind: { userId, kind: 'TELEGRAM' } } }),
    ]);
    if (!user) throw new NotFoundException('Không tìm thấy tài khoản.');
    const linked = Boolean(row?.verifiedAt && row.target);
    const pending = row?.verificationExpiresAt && row.verificationExpiresAt > now ? row.verificationExpiresAt.toISOString() : null;
    return {
      notificationDetail: user.notificationDetail,
      telegram: {
        configured: this.telegram.enabled,
        botUsername: this.telegram.enabled ? this.config.telegram.botUsername ?? null : null,
        linked,
        enabled: linked && Boolean(row?.enabled),
        verifiedAt: linked ? row!.verifiedAt!.toISOString() : null,
        targetMasked: linked ? maskTarget(row!.target) : null,
        pendingExpiresAt: pending,
      },
    };
  }

  async createLink(userId: string, now = new Date()): Promise<TelegramLink> {
    this.requireConfigured();
    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(now.getTime() + LINK_TTL_MS);
    await this.prisma.$transaction(async (tx) => {
      await lockUserFiles(tx, userId);
      await tx.integration.upsert({
        where: { userId_kind: { userId, kind: 'TELEGRAM' } },
        create: { userId, kind: 'TELEGRAM', enabled: false, verificationCodeHash: sha256Hex(token), verificationExpiresAt: expiresAt },
        update: { verificationCodeHash: sha256Hex(token), verificationExpiresAt: expiresAt, revision: { increment: 1 } },
      });
    });
    return { deepLink: `https://t.me/${this.config.telegram.botUsername}?start=${token}`, expiresAt: expiresAt.toISOString() };
  }

  async handleUpdate(update: TelegramUpdate, now = new Date()): Promise<UpdateResult> {
    const message = update.message;
    const rawChat = message?.chat?.id;
    const chatId = typeof rawChat === 'number' && Number.isSafeInteger(rawChat) ? String(rawChat)
      : typeof rawChat === 'string' && /^-?[0-9]{1,32}$/.test(rawChat) ? rawChat : null;
    const text = typeof message?.text === 'string' ? message.text.trim() : '';
    const command = START_CMD.exec(text);
    const bot = this.config.telegram.botUsername?.toLowerCase();
    if (!chatId || !command || (command[1] && bot && command[1].toLowerCase() !== bot)) return { outcome: 'ignored', chatId, reply: null };
    if (message?.chat?.type !== 'private') return { outcome: 'group', chatId, reply: GROUP_CHAT_MESSAGE };
    if (!/^[0-9]{1,32}$/.test(chatId)) return { outcome: 'ignored', chatId, reply: null };
    const token = command[2]?.trim() ?? '';
    if (!TOKEN.test(token)) return { outcome: 'help', chatId, reply: HELP_MESSAGE };
    const hash = sha256Hex(token);
    const candidate = await this.prisma.integration.findFirst({
      where: { kind: 'TELEGRAM', verificationCodeHash: hash, verificationExpiresAt: { gt: now } }, select: { id: true, userId: true },
    });
    if (!candidate) return { outcome: 'expired', chatId, reply: EXPIRED_LINK_MESSAGE };
    try {
      const outcome = await this.prisma.$transaction(async (tx) => {
        await lockUserFiles(tx, candidate.userId);
        const current = await tx.integration.findFirst({
          where: { id: candidate.id, userId: candidate.userId, verificationCodeHash: hash, verificationExpiresAt: { gt: now } }, select: { id: true },
        });
        if (!current) return 'expired' as const;
        const taken = await tx.integration.findFirst({
          where: { kind: 'TELEGRAM', target: chatId, verifiedAt: { not: null }, userId: { not: candidate.userId } }, select: { id: true },
        });
        if (taken) return 'taken' as const;
        await tx.integration.update({
          where: { id: candidate.id },
          data: { target: chatId, verifiedAt: now, enabled: true, verificationCodeHash: null, verificationExpiresAt: null, revision: { increment: 1 } },
        });
        await backfillRemindersForIntegration(tx, candidate.userId, candidate.id, now);
        return 'linked' as const;
      });
      const reply = outcome === 'linked' ? LINKED_MESSAGE : outcome === 'taken' ? TAKEN_CHAT_MESSAGE : EXPIRED_LINK_MESSAGE;
      if (outcome === 'linked') this.logger.log(`Telegram đã liên kết cho user ${candidate.userId.slice(0, 8)}.`);
      return { outcome, chatId, reply };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return { outcome: 'taken', chatId, reply: TAKEN_CHAT_MESSAGE };
      throw error;
    }
  }

  async receive(update: TelegramUpdate, now = new Date()): Promise<UpdateResult> {
    const result = await this.handleUpdate(update, now);
    if (result.reply && result.chatId) {
      const sent = await this.telegram.sendMessage(result.chatId, result.reply);
      if (sent.status !== 'SENT') this.logger.warn(`Không gửi được trả lời Telegram (${sent.code}).`);
    }
    return result;
  }

  async setEnabled(userId: string, enabled: boolean, now = new Date()): Promise<IntegrationsStatus> {
    await this.prisma.$transaction(async (tx) => {
      await lockUserFiles(tx, userId);
      const row = await tx.integration.findUnique({ where: { userId_kind: { userId, kind: 'TELEGRAM' } } });
      if (!row?.verifiedAt || !row.target) throw new ConflictException(NOT_LINKED);
      if (row.enabled === enabled) return;
      await tx.integration.update({ where: { id: row.id }, data: { enabled, revision: { increment: 1 } } });
      if (enabled) await backfillRemindersForIntegration(tx, userId, row.id, now);
      else await tx.reminder.updateMany({ where: { userId, integrationId: row.id, status: 'PENDING' }, data: { status: 'CANCELLED', leaseOwner: null, leaseUntil: null, revision: { increment: 1 } } });
    });
    return this.status(userId, now);
  }

  async setDetail(userId: string, detail: 'MINIMAL' | 'DETAILED', now = new Date()): Promise<IntegrationsStatus> {
    await this.prisma.user.update({ where: { id: userId }, data: { notificationDetail: detail, revision: { increment: 1 } } });
    return this.status(userId, now);
  }

  async unlink(userId: string, now = new Date()): Promise<IntegrationsStatus> {
    await this.prisma.$transaction(async (tx) => {
      await lockUserFiles(tx, userId);
      const row = await tx.integration.findUnique({ where: { userId_kind: { userId, kind: 'TELEGRAM' } } });
      if (!row) return;
      await tx.reminder.updateMany({ where: { userId, integrationId: row.id, status: 'PENDING' }, data: { status: 'CANCELLED', leaseOwner: null, leaseUntil: null, revision: { increment: 1 } } });
      await tx.integration.update({
        where: { id: row.id },
        data: { enabled: false, verifiedAt: null, target: null, verificationCodeHash: null, verificationExpiresAt: null, revision: { increment: 1 } },
      });
    });
    return this.status(userId, now);
  }

  async sendTest(userId: string, now = new Date()): Promise<{ sent: true }> {
    this.requireConfigured();
    const row = await this.prisma.integration.findUnique({ where: { userId_kind: { userId, kind: 'TELEGRAM' } }, select: { enabled: true, verifiedAt: true, target: true } });
    if (!row?.verifiedAt || !row.target) throw new ConflictException(NOT_LINKED);
    if (!row.enabled) throw new ConflictException('Kênh Telegram đang tắt. Bật lại trước khi gửi tin thử.');
    const recent = (this.tests.get(userId) ?? []).filter((at) => at > now.getTime() - TEST_WINDOW_MS);
    if (recent.length >= TEST_LIMIT) throw new TestLimitError(Math.ceil((recent[0] + TEST_WINDOW_MS - now.getTime()) / 1000));
    recent.push(now.getTime());
    this.tests.set(userId, recent);
    const outcome = await this.telegram.sendMessage(row.target, TEST_MESSAGE);
    if (outcome.status === 'SENT') return { sent: true };
    this.logger.warn(`Tin thử Telegram thất bại (${outcome.code}).`);
    const message = outcome.status === 'PERMANENT' && outcome.code === 'TELEGRAM_BLOCKED'
      ? 'Telegram từ chối gửi: có thể bạn đã chặn bot. Hãy mở bot và bấm Start rồi thử lại.'
      : 'Chưa gửi được tin thử qua Telegram. Vui lòng thử lại sau.';
    throw new HttpException(message, HttpStatus.BAD_GATEWAY);
  }
}
