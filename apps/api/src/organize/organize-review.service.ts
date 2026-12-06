import { ConflictException, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { fieldError } from '../common/field-error';
import { lockUserFiles } from '../database/locks';
import { PrismaService } from '../database/prisma.service';
import { FoldersService } from '../folders/folders.service';
import { cleanFolderName, freeDocumentTitle } from '../folders/names';
import { ConfirmAction } from './organize.dto';

const RECENT_DAYS = 7;
const NOT_FOUND = 'Không tìm thấy gợi ý sắp xếp.';
const CHANGED = 'Gợi ý này vừa được xử lý hoặc tệp đã được chuyển ở nơi khác. Hãy tải lại danh sách gợi ý.';

export interface ReviewItem { suggestionId: string; documentId: string; title: string; reason: string | null; score: number }
export interface ReviewGroup {
  key: string; kind: 'EXISTING' | 'NEW'; groupKey: string | null; folderId: string | null; folderPath: string | null;
  name: string | null; parentId: string | null; parentPath: string | null; items: ReviewItem[];
}
export interface RecentMove {
  suggestionId: string; documentId: string; title: string; folderId: string; folderPath: string; reason: string | null; appliedAt: Date;
}
export interface OrganizeView { waiting: number; review: ReviewGroup[]; recent: RecentMove[] }
export interface ConfirmInput {
  items: { suggestionId: string; action: ConfirmAction; folderId?: string }[];
  newFolders?: { groupKey: string; name: string; parentId?: string | null }[];
}

type Tx = Prisma.TransactionClient;

@Injectable()
export class OrganizeReviewService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FoldersService) private readonly folders: FoldersService,
  ) {}

  async view(userId: string): Promise<OrganizeView> {
    const waiting = await this.prisma.document.count({ where: { userId, deletedAt: null, organizeRequestedAt: { not: null } } });
    const paths = await this.paths(this.prisma, userId);
    const open = await this.prisma.folderSuggestion.findMany({
      where: { userId, status: 'PENDING', document: { deletedAt: null, folderId: null } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: {
        id: true, groupKey: true, folderId: true, newFolderName: true, newParentId: true, reason: true, score: true,
        document: { select: { id: true, title: true } },
      },
    });
    const groups = new Map<string, ReviewGroup>();
    for (const row of open) {
      if (row.folderId && !paths.has(row.folderId)) continue;
      const key = row.folderId ? `folder:${row.folderId}` : `new:${row.groupKey}`;
      const parentId = row.newParentId && paths.has(row.newParentId) ? row.newParentId : null;
      const group = groups.get(key) ?? {
        key, kind: row.folderId ? 'EXISTING' : 'NEW', groupKey: row.folderId ? null : row.groupKey, folderId: row.folderId, folderPath: row.folderId ? paths.get(row.folderId)! : null,
        name: row.newFolderName, parentId, parentPath: parentId ? paths.get(parentId)! : null, items: [],
      };
      group.items.push({ suggestionId: row.id, documentId: row.document.id, title: row.document.title, reason: row.reason, score: Number(row.score) });
      groups.set(key, group);
    }
    const moved = await this.prisma.folderSuggestion.findMany({
      where: { userId, status: 'AUTO_APPLIED', appliedAt: { gte: new Date(Date.now() - RECENT_DAYS * 86_400_000) }, document: { deletedAt: null } },
      orderBy: { appliedAt: 'desc' },
      select: { id: true, folderId: true, reason: true, appliedAt: true, document: { select: { id: true, title: true, folderId: true } } },
    });
    const recent = moved
      .filter((row) => row.folderId && row.document.folderId === row.folderId && paths.has(row.folderId))
      .map((row) => ({
        suggestionId: row.id, documentId: row.document.id, title: row.document.title, folderId: row.folderId!, folderPath: paths.get(row.folderId!)!,
        reason: row.reason, appliedAt: row.appliedAt!,
      }));
    return { waiting, review: [...groups.values()], recent };
  }

  async confirm(userId: string, input: ConfirmInput): Promise<{ moved: number; skipped: number }> {
    return this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      const rows = await this.load(transaction, userId, input.items.map((item) => item.suggestionId));
      if (rows.length !== input.items.length || rows.some((row) => row.status !== 'PENDING')) throw new ConflictException(CHANGED);
      const documents = new Map((await transaction.document.findMany({
        where: { id: { in: rows.map((row) => row.documentId) }, userId, deletedAt: null, folderId: null }, select: { id: true, title: true },
      })).map((document) => [document.id, document]));
      if (documents.size !== rows.length) throw new ConflictException(CHANGED);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const chosen = [...new Set(input.items.flatMap((item) => (item.action === 'folder' && item.folderId ? [item.folderId] : [])))];
      const suggested = [...new Set(input.items.flatMap((item) => {
        const row = byId.get(item.suggestionId)!;
        return item.action === 'suggested' && row.folderId ? [row.folderId] : [];
      }))];
      const live = new Set((await transaction.folder.findMany({
        where: { id: { in: [...chosen, ...suggested] }, userId, deletedAt: null }, select: { id: true },
      })).map((folder) => folder.id));
      if (chosen.some((id) => !live.has(id))) throw fieldError('folderId', 'Không tìm thấy thư mục bạn chọn.', HttpStatus.NOT_FOUND);
      if (suggested.some((id) => !live.has(id))) throw new ConflictException('Thư mục được gợi ý không còn nữa. Hãy chọn thư mục khác.');
      const created = new Map<string, string>();
      const now = new Date();
      let moved = 0;
      for (const item of input.items) {
        const row = byId.get(item.suggestionId)!;
        const document = documents.get(row.documentId)!;
        let target: string | null = null;
        if (item.action === 'folder') target = item.folderId!;
        else if (item.action === 'suggested') target = row.folderId ?? await this.newFolder(transaction, userId, row, input, created);
        if (target) {
          await this.move(transaction, userId, document, target);
          moved++;
        }
        const followed = item.action === 'suggested' || (item.action === 'folder' && item.folderId === row.folderId);
        await transaction.folderSuggestion.update({ where: { id: row.id }, data: { status: followed ? 'ACCEPTED' : 'REJECTED', decidedAt: now } });
      }
      for (const [groupKey, folderId] of created) {
        await transaction.folderSuggestion.updateMany({
          where: { userId, groupKey, status: 'PENDING', newFolderName: { not: null } }, data: { newFolderName: null, newParentId: null, folderId },
        });
      }
      return { moved, skipped: input.items.length - moved };
    });
  }

  private async newFolder(
    transaction: Tx, userId: string, row: { groupKey: string; newFolderName: string | null; newParentId: string | null },
    input: ConfirmInput, created: Map<string, string>,
  ): Promise<string> {
    const known = created.get(row.groupKey);
    if (known) return known;
    const override = input.newFolders?.find((folder) => folder.groupKey === row.groupKey);
    const wanted = cleanFolderName(override?.name ?? row.newFolderName ?? '');
    if (!wanted) throw fieldError('name', 'Tên thư mục mới không hợp lệ: không được để trống, quá 100 ký tự hoặc chứa / \\.');
    const parentId = override && override.parentId !== undefined ? override.parentId : row.newParentId;
    const folderId = (await this.folders.createIn(transaction, userId, wanted, null, parentId ?? null)).folder.id;
    created.set(row.groupKey, folderId);
    return folderId;
  }

  async undo(userId: string, ids: string[]): Promise<{ undone: number; skipped: number }> {
    return this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, userId);
      const rows = await this.load(transaction, userId, ids);
      let undone = 0;
      for (const row of rows) {
        if (row.status !== 'AUTO_APPLIED' || !row.folderId) continue;
        const document = await transaction.document.findFirst({
          where: { id: row.documentId, userId, deletedAt: null, folderId: row.folderId }, select: { id: true, title: true },
        });
        if (!document) continue;
        await this.move(transaction, userId, document, null);
        await transaction.folderSuggestion.update({ where: { id: row.id }, data: { status: 'UNDONE', decidedAt: new Date() } });
        undone++;
      }
      return { undone, skipped: rows.length - undone };
    });
  }

  private async load(transaction: Tx, userId: string, ids: string[]) {
    const unique = [...new Set(ids)];
    const rows = await transaction.folderSuggestion.findMany({
      where: { id: { in: unique }, userId },
      select: { id: true, documentId: true, folderId: true, newFolderName: true, newParentId: true, groupKey: true, status: true },
    });
    if (rows.length !== unique.length) throw new NotFoundException(NOT_FOUND);
    return rows;
  }

  private async move(transaction: Tx, userId: string, document: { id: string; title: string }, folderId: string | null): Promise<void> {
    const free = await freeDocumentTitle(transaction, userId, folderId, document.title, document.id);
    await transaction.document.update({
      where: { id: document.id }, data: { folderId, title: free.name, organizeRequestedAt: null, revision: { increment: 1 } },
    });
  }

  private async paths(db: Tx, userId: string): Promise<Map<string, string>> {
    const rows = await db.folder.findMany({ where: { userId, deletedAt: null }, select: { id: true, name: true, parentId: true } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const paths = new Map<string, string>();
    for (const row of rows) {
      const names: string[] = [];
      for (let current: typeof row | undefined = row; current && names.length < 10; current = current.parentId ? byId.get(current.parentId) : undefined) names.unshift(current.name);
      paths.set(row.id, names.join(' / '));
    }
    return paths;
  }
}
