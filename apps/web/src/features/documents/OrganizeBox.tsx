import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../components/Brand';
import { ApiError, StaleSessionError } from '../../lib/api';
import { canCreateIn, folderNameProblem, pathLabel } from '../../lib/folders';
import type { Folder } from '../../lib/folders';
import {
  confirmLabel, confirmPayload, newFolderName, newFolderParent, organizeApi, reviewRows, suggestionLabel, undoNotice,
} from '../../lib/organize';
import type { OrganizeView, RowChoice } from '../../lib/organize';

interface Props {
  userId: string;
  view: OrganizeView;
  folders: Folder[];
  onInspect: (item: { id: string; title: string }) => void;
  onChanged: (message: string) => void;
  onClose?: () => void;
}

const VISIBLE_ROWS = 5;
const when = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
const failure = (caught: unknown, fallback: string) =>
  caught instanceof StaleSessionError ? 'Phiên đã thay đổi; hãy tải lại trang.' : caught instanceof ApiError ? caught.message : fallback;

function useFiveRows(deps: unknown[]) {
  const list = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const rows = element.children;
    element.style.maxHeight = rows.length > VISIBLE_ROWS
      ? `${(rows[VISIBLE_ROWS] as HTMLElement).offsetTop - (rows[0] as HTMLElement).offsetTop}px` : '';
  }, deps);
  return list;
}

export function OrganizeBox({ userId, view, folders, onInspect, onChanged, onClose }: Props) {
  const rows = reviewRows(view);
  const [choices, setChoices] = useState<Record<string, RowChoice>>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const [parents, setParents] = useState<Record<string, string | null>>({});
  const [busy, setBusy] = useState(false);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(true);
  const folderPaths = useMemo(() => new Map(folders.map((folder) => [folder.id, pathLabel(folders, folder.id)])), [folders]);
  const nestable = useMemo(() => folders.filter((folder) => canCreateIn(folders, folder.id)), [folders]);
  const pendingList = useFiveRows([rows.length, choices, names, parents, expanded]);
  const recentList = useFiveRows([view.recent.length, expanded]);
  const choiceOf = (id: string): RowChoice => choices[id] ?? 'suggested';
  const payload = confirmPayload(rows, choices, names, parents);
  const allSkipped = rows.length > 0 && rows.every((row) => choiceOf(row.suggestionId) === 'skip');
  const nameProblem = rows
    .filter((row) => row.group.kind === 'NEW' && choiceOf(row.suggestionId) === 'suggested')
    .map((row) => folderNameProblem(newFolderName(row.group, names)))
    .find(Boolean) ?? null;

  function toggleAll() {
    if (allSkipped) {
      setChoices({});
      return;
    }
    const next: Record<string, RowChoice> = {};
    for (const row of rows) next[row.suggestionId] = 'skip';
    setChoices(next);
  }

  async function confirm() {
    if (!rows.length || nameProblem) return;
    setBusy(true); setError('');
    try {
      const result = await organizeApi.confirm(userId, payload);
      setChoices({}); setNames({}); setParents({});
      onChanged(result.skipped
        ? `Đã xếp ${result.moved} tệp; ${result.skipped} tệp để ở “Chưa phân loại”.`
        : `Đã xếp ${result.moved} tệp vào thư mục.`);
    } catch (caught) {
      setError(failure(caught, 'Chưa lưu được lựa chọn. Vui lòng thử lại.'));
      if (caught instanceof ApiError && caught.status === 409) onChanged('');
    } finally {
      setBusy(false);
    }
  }

  async function undo(suggestionId: string) {
    setUndoing(suggestionId); setError('');
    try {
      onChanged(undoNotice(await organizeApi.undo(userId, [suggestionId])));
    } catch (caught) {
      setError(failure(caught, 'Chưa hoàn tác được. Vui lòng thử lại.'));
    } finally {
      setUndoing(null);
    }
  }

  return <aside className={`organize-box${expanded ? ' is-open' : ' is-collapsed'}`} aria-labelledby="organize-box-title">
    <header className="organize-head">
      <div>
        <span className="auth-kicker">TỰ PHÂN LOẠI</span>
        <h3 id="organize-box-title">Chờ phân loại{rows.length ? ` (${rows.length})` : ''}</h3>
      </div>
      <div className="organize-head-actions">
        {expanded && rows.length > 1 && <button type="button" className="text-button organize-batch" disabled={busy} onClick={toggleAll}>
          {allSkipped ? 'Theo gợi ý' : 'Bỏ qua hết'}
        </button>}
        {onClose
          ? <button type="button" className="organize-collapse" aria-label="Đóng bảng phân loại" title="Đóng (Esc)" onClick={onClose}><Icon name="close" size={16} /></button>
          : <button type="button" className={`organize-collapse${expanded ? ' open' : ''}`} aria-expanded={expanded}
            aria-label={expanded ? 'Thu gọn bảng phân loại' : 'Mở rộng bảng phân loại'} onClick={() => setExpanded((value) => !value)}>
            <Icon name="chevron" size={16} />
          </button>}
      </div>
    </header>
    {view.waiting > 0 && <p className="organize-waiting"><span className="spinner spinner-tiny" /> Đang đọc và phân loại {view.waiting} tệp…</p>}
    {expanded && <>
      {rows.length > 0 ? <>
        <ul className="organize-list" ref={pendingList}>
          {rows.map((row, index) => {
            const choice = choiceOf(row.suggestionId);
            const fresh = row.group.kind === 'NEW' && choice === 'suggested'
              && rows.findIndex((other) => other.group.key === row.group.key && choiceOf(other.suggestionId) === 'suggested') === index;
            return <li key={row.suggestionId} className={choice === 'suggested' ? undefined : 'changed'}>
              <button type="button" className="organize-file" title={`Bấm để xem tóm tắt · ${row.title}`}
                onClick={() => onInspect({ id: row.documentId, title: row.title })}>
                <Icon name="file" size={14} /><span>{row.title}</span>
              </button>
              <label className="organize-target">
                <span className="sr-only">Chuyển {row.title} tới</span>
                <span aria-hidden="true">→</span>
                <select value={choice} disabled={busy} onChange={(event) => setChoices((previous) => ({ ...previous, [row.suggestionId]: event.target.value as RowChoice }))}>
                  <option value="suggested">{suggestionLabel(row, names, parents, folderPaths)}</option>
                  <optgroup label="Chọn thư mục khác">
                    {folders.filter((folder) => folder.id !== row.group.folderId)
                      .map((folder) => <option key={folder.id} value={`folder:${folder.id}`}>{folderPaths.get(folder.id)}</option>)}
                  </optgroup>
                  <option value="skip">Để ở “Chưa phân loại”</option>
                </select>
              </label>
              {fresh && row.group.groupKey && <div className="organize-new-fields">
                <label className="organize-name">
                  <span>Tên thư mục mới</span>
                  <input value={newFolderName(row.group, names)} maxLength={100} disabled={busy}
                    onChange={(event) => setNames((previous) => ({ ...previous, [row.group.groupKey!]: event.target.value }))} />
                </label>
                {nestable.length > 0 && <label className="organize-name">
                  <span>Đặt trong</span>
                  <select value={newFolderParent(row.group, parents) ?? ''} disabled={busy}
                    onChange={(event) => setParents((previous) => ({ ...previous, [row.group.groupKey!]: event.target.value || null }))}>
                    <option value="">Cấp ngoài cùng</option>
                    {nestable.map((folder) => <option key={folder.id} value={folder.id}>{folderPaths.get(folder.id)}</option>)}
                  </select>
                </label>}
              </div>}
              {choice === 'suggested' && row.reason && <small>{row.reason}</small>}
            </li>;
          })}
        </ul>
        {nameProblem && <p className="field-error">{nameProblem}</p>}
        <button type="button" className="button-primary organize-ok" disabled={busy || Boolean(nameProblem)} onClick={() => void confirm()}>
          {busy ? 'Đang xếp…' : confirmLabel(rows, choices)}
        </button>
      </> : view.waiting === 0 && <p className="organize-empty">Không có tệp nào chờ bạn duyệt.</p>}
      {view.recent.length > 0 && <section className="organize-recent">
        <h4>Vừa tự chuyển</h4>
        <ul className="organize-list" ref={recentList}>
          {view.recent.map((item) => <li key={item.suggestionId}>
            <button type="button" className="organize-file" title={`Bấm để xem tóm tắt · ${item.title}`}
              onClick={() => onInspect({ id: item.documentId, title: item.title })}>
              <Icon name="file" size={14} /><span>{item.title}</span>
            </button>
            <small>→ {item.folderPath} · {when.format(new Date(item.appliedAt))}</small>
            <button type="button" className="text-button" disabled={undoing !== null} onClick={() => void undo(item.suggestionId)}>
              {undoing === item.suggestionId ? 'Đang hoàn tác…' : 'Hoàn tác'}
            </button>
          </li>)}
        </ul>
      </section>}
      {error && <p className="summary-error" role="alert">{error}</p>}
    </>}
  </aside>;
}
