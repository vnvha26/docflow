import { authClient } from './api.ts';

export interface ReviewItem { suggestionId: string; documentId: string; title: string; reason: string | null; score: number }
export interface ReviewGroup {
  key: string;
  kind: 'EXISTING' | 'NEW';
  groupKey: string | null;
  folderId: string | null;
  folderPath: string | null;
  name: string | null;
  parentId: string | null;
  parentPath: string | null;
  items: ReviewItem[];
}
export interface RecentMove {
  suggestionId: string; documentId: string; title: string; folderId: string; folderPath: string; reason: string | null; appliedAt: string;
}
export interface OrganizeView { waiting: number; review: ReviewGroup[]; recent: RecentMove[] }
export interface UndoResult { undone: number; skipped: number }
export interface RunOrganizeResult { queued: number; skipped: number }

export interface ReviewRow extends ReviewItem { group: ReviewGroup }
export type RowChoice = 'suggested' | 'skip' | `folder:${string}`;
export interface ConfirmItem { suggestionId: string; action: 'suggested' | 'folder' | 'skip'; folderId?: string }
export interface ConfirmPayload { items: ConfirmItem[]; newFolders: { groupKey: string; name: string; parentId: string | null }[] }

const UNFILED = '“Chưa phân loại”';
const quoted = (name: string) => `“${name}”`;
const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export function newMoves(previous: RecentMove[] | null, next: RecentMove[]): RecentMove[] {
  if (!previous) return [];
  const known = new Set(previous.map((item) => item.suggestionId));
  return next.filter((item) => !known.has(item.suggestionId));
}

export function movesNotice(moves: RecentMove[]): string {
  if (moves.length === 1) return `Đã tự chuyển ${quoted(moves[0].title)} vào ${quoted(moves[0].folderPath)}.`;
  const counts = new Map<string, number>();
  for (const item of moves) counts.set(item.folderPath, (counts.get(item.folderPath) ?? 0) + 1);
  return `Đã tự chuyển ${[...counts].map(([path, count]) => `${count} tệp vào ${quoted(path)}`).join(', ')}.`;
}

export const reviewRows = (view: OrganizeView | null): ReviewRow[] =>
  view?.review.flatMap((group) => group.items.map((item) => ({ ...item, group }))) ?? [];

export function newFolderName(group: ReviewGroup, names: Record<string, string>): string {
  return (group.groupKey !== null ? names[group.groupKey] : undefined) ?? group.name ?? '';
}

export function newFolderParent(group: ReviewGroup, parents: Record<string, string | null>): string | null {
  return group.groupKey !== null && group.groupKey in parents ? parents[group.groupKey] : group.parentId;
}

export function suggestionLabel(
  row: ReviewRow, names: Record<string, string>, parents: Record<string, string | null> = {}, folderPaths?: ReadonlyMap<string, string>,
): string {
  if (row.group.kind === 'EXISTING') return row.group.folderPath ?? '';
  const name = newFolderName(row.group, names).trim();
  const parentId = newFolderParent(row.group, parents);
  const parentPath = parentId === row.group.parentId ? row.group.parentPath : (parentId ? folderPaths?.get(parentId) ?? null : null);
  return `${parentPath ? `${parentPath} / ` : ''}${name} (thư mục mới)`;
}

export function confirmPayload(
  rows: ReviewRow[], choices: Record<string, RowChoice>, names: Record<string, string>, parents: Record<string, string | null> = {},
): ConfirmPayload {
  const items = rows.map((row): ConfirmItem => {
    const choice = choices[row.suggestionId] ?? 'suggested';
    if (choice === 'skip') return { suggestionId: row.suggestionId, action: 'skip' };
    if (choice.startsWith('folder:')) return { suggestionId: row.suggestionId, action: 'folder', folderId: choice.slice('folder:'.length) };
    return { suggestionId: row.suggestionId, action: 'suggested' };
  });
  const used = new Map<string, ReviewGroup>();
  rows.forEach((row, index) => {
    if (row.group.kind === 'NEW' && row.group.groupKey && items[index].action === 'suggested') used.set(row.group.groupKey, row.group);
  });
  const newFolders = [...used].flatMap(([groupKey, group]) => {
    const typedName = names[groupKey]?.trim();
    const name = typedName || group.name?.trim() || '';
    const parentId = newFolderParent(group, parents);
    const nameChanged = Boolean(typedName && typedName !== group.name);
    const parentChanged = groupKey in parents && parentId !== group.parentId;
    return name && (nameChanged || parentChanged) ? [{ groupKey, name, parentId }] : [];
  });
  return { items, newFolders };
}

export function confirmLabel(rows: readonly ReviewRow[], choices: Record<string, RowChoice>): string {
  if (!rows.length) return 'Xác nhận';
  const moving = rows.filter((row) => (choices[row.suggestionId] ?? 'suggested') !== 'skip').length;
  const skipped = rows.length - moving;
  if (moving === 0) return rows.length === 1 ? 'Giữ ở “Chưa phân loại”' : `Giữ nguyên ${rows.length} tệp`;
  if (skipped === 0) return rows.length === 1 ? 'Xếp tệp này' : `Xếp ${moving} tệp`;
  return `Xếp ${moving} tệp · giữ lại ${skipped}`;
}

export function runNotice(result: RunOrganizeResult): string {
  if (!result.queued) {
    return result.skipped ? 'Các tài liệu đã chọn đều đã nằm trong thư mục.' : 'Không có tài liệu nào chưa phân loại cần xếp.';
  }
  return `Đang đọc và phân loại ${result.queued} tài liệu…`;
}

export function undoNotice(result: UndoResult): string {
  if (!result.undone) return 'Tệp đã được bạn chuyển chỗ khác nên giữ nguyên.';
  const done = `Đã đưa ${result.undone} tệp về ${UNFILED}.`;
  return result.skipped ? `${done} ${result.skipped} tệp đã được bạn chuyển chỗ khác nên giữ nguyên.` : done;
}

export const organizeApi = {
  view(userId: string) {
    return authClient.request<OrganizeView>('/organize', {}, { asUser: userId });
  },
  run(userId: string, documentIds?: string[]) {
    return authClient.request<RunOrganizeResult>('/organize/run', json(documentIds ? { documentIds } : {}), { asUser: userId });
  },
  confirm(userId: string, payload: ConfirmPayload) {
    return authClient.request<{ moved: number; skipped: number }>('/organize/confirm', json(payload), { asUser: userId });
  },
  undo(userId: string, suggestionIds: string[]) {
    return authClient.request<UndoResult>('/organize/undo', json({ suggestionIds }), { asUser: userId });
  },
};
