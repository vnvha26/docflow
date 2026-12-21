import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, DragEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import { ApiError, StaleSessionError } from '../../lib/api';
import type { User } from '../../lib/api';
import {
  ACCEPT_ATTRIBUTE, canViewOriginal, documentsApi, fileBadgeKind, fileBadgeText, formatBytes, infoLine, isChanging, isProcessing, matchesFilters,
  MAX_UPLOAD_MB, precheck, problemMessage, sortLabels, summaryButtonMeta,
} from '../../lib/documents';
import type { DocumentFilters, DocumentSort, DocumentStateFilter, DocumentSummary, DocumentTypeFilter, StorageUsage, UploadDecision, UploadResult } from '../../lib/documents';
import { docTypeLabel, docTypeOptions, documentTypesApi, typeName } from '../../lib/document-types';
import type { DocumentTypeInfo } from '../../lib/document-types';
import { sha256Hex } from '../../lib/duplicates';
import type { DuplicateCheck, DuplicateChoice } from '../../lib/duplicates';
import { canCreateIn, childrenOf, clampPaneWidth, foldersApi, MAX_FOLDER_DEPTH, moveProblem, pathLabel, pathOf, UNFILED } from '../../lib/folders';
import type { Folder, FolderTree } from '../../lib/folders';
import { movesNotice, newMoves, organizeApi, reviewRows, runNotice, undoNotice } from '../../lib/organize';
import type { OrganizeView, RecentMove } from '../../lib/organize';
import { announceReviewChange } from '../../lib/review';
import { announceTasksChange } from '../../lib/tasks';
import { folderContents, trashApi, undoTargets } from '../../lib/trash';
import type { Undo } from '../../lib/trash';
import { isRunning, summarizeUploads } from '../../lib/upload-summary';
import type { UploadItem } from '../../lib/upload-summary';
import { ActionMenu } from './ActionMenu';
import { DocumentOptions } from './DocumentOptions';
import { DuplicateDialog } from './DuplicateDialog';
import type { DuplicateQuestion } from './DuplicateDialog';
import { FolderFormDialog, MoveDialog, RenameDialog } from './FolderDialogs';
import { ALL, DOCUMENT_DRAG, FolderPane, hasFiles } from './FolderPane';
import type { FolderAction } from './FolderPane';
import { OrganizeBox } from './OrganizeBox';
import { OriginalPreviewModal } from './OriginalPreviewModal';
import { SummaryDialog } from './SummaryDialog';
import { FilterMenu, StateFilterMenu, TypeFilterMenu } from './TypeFilterMenu';
import { useMarquee } from './useMarquee';
import './documents.css';

const PANE_WIDTH_KEY = 'docflow-folder-pane-width';

const dateFormat = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'full', timeStyle: 'short' });
const timeOnly = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit' });
const pad = (value: number) => String(value).padStart(2, '0');
const FOLDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNFILED_LABEL = 'Chưa phân loại';
const SKELETON_ROWS = [62, 48, 74, 54];

function shortDate(value: string): string {
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return `Hôm nay ${timeOnly.format(date)}`;
  const day = `${pad(date.getDate())}/${pad(date.getMonth() + 1)}`;
  if (date.getFullYear() === now.getFullYear()) return `${day} ${timeOnly.format(date)}`;
  return `${day}/${date.getFullYear()}`;
}

function statusTone(item: DocumentSummary): 'done' | 'waiting' | 'problem' | 'muted' {
  if (isProcessing(item)) return 'waiting';
  if (item.problem === 'IMAGE_NO_TEXT') return 'muted';
  return item.status === 'SUCCEEDED' ? 'done' : 'problem';
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (Boolean(target.closest('input, textarea, select, [contenteditable="true"]')));
}

type Dialog =
  | { kind: 'create'; parentId: string | null }
  | { kind: 'edit'; folder: Folder }
  | { kind: 'move-folder'; folder: Folder }
  | { kind: 'rename'; document: DocumentSummary }
  | { kind: 'move-document'; document: DocumentSummary }
  | { kind: 'move-many'; ids: string[] };

interface Pending { key: string; fileName: string; file: File; folderId: string | null; autoOrganize: boolean }
type Question = Pending & DuplicateQuestion;

const NOTICE_MS = 7_000;
const NOTICE_UNDO_MS = 12_000;
const POLL_FIRST_MS = 2_000;
const POLL_MAX_MS = 10_000;
const POLL_BATCH = 20;
const POLL_PARALLEL = 4;
const POLL_STOP_MS = 15 * 60_000;
const ORGANIZE_POLL_MS = 4_000;
const failureMessage = (failure: unknown, fallback: string) => failure instanceof Error ? failure.message : fallback;
const quoted = (name: string) => `“${name}”`;

async function inGroups<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size) results.push(...await Promise.all(items.slice(start, start + size).map(run)));
  return results;
}

export function DocumentsPage({ user }: { user: User }) {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [undo, setUndo] = useState<Undo | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [reload, setReload] = useState(0);
  const [over, setOver] = useState<string | null>(null);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [dragging, setDragging] = useState(false);
  const [summaryOf, setSummaryOf] = useState<DocumentSummary | null>(null);
  const [previewOf, setPreviewOf] = useState<DocumentSummary | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [drag, setDrag] = useState<{ kind: 'document' | 'folder'; ids: string[] } | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [sort, setSort] = useState<DocumentSort>('created');
  const [tree, setTree] = useState<FolderTree | null>(null);
  const [fileType, setFileType] = useState<DocumentTypeFilter | undefined>(undefined);
  const [docType, setDocType] = useState<string | undefined>(undefined);
  const [docState, setDocState] = useState<DocumentStateFilter | undefined>(undefined);
  const [types, setTypes] = useState<DocumentTypeInfo[]>([]);
  const [organize, setOrganize] = useState<OrganizeView | null>(null);
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const organizeWrap = useRef<HTMLDivElement>(null);
  const [paneWidth, setPaneWidth] = useState(() => {
    try { return clampPaneWidth(localStorage.getItem(PANE_WIDTH_KEY)); } catch { return clampPaneWidth(null); }
  });
  const [zoneOver, setZoneOver] = useState(false);
  const [autoNotice, setAutoNotice] = useState('');
  const [autoMoved, setAutoMoved] = useState<string[] | null>(null);
  const [undoingAuto, setUndoingAuto] = useState(false);
  const [runningOrganize, setRunningOrganize] = useState(false);
  const seenMoves = useRef<RecentMove[] | null>(null);
  const seenWaiting = useRef<number | null>(null);
  const seenReview = useRef<number>(0);
  const [params, setParams] = useSearchParams();
  const requested = params.get('folder');
  const view = requested === UNFILED || (requested && FOLDER_ID.test(requested)) ? requested.toLowerCase() : ALL;
  const folders = tree?.folders ?? [];
  const openFolder = view === ALL || view === UNFILED ? null : folders.find((folder) => folder.id === view) ?? null;
  const uploadFolderId = openFolder?.id ?? null;
  const filters: DocumentFilters = { type: fileType, docType, state: docState, folder: view === ALL ? undefined : view, sort };
  const currentFilters = useRef(filters);
  currentFilters.current = filters;
  const listRun = useRef(0);
  const filtered = Boolean(fileType || docType || docState);
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const autoInput = useRef<HTMLInputElement>(null);
  const queue = useRef(Promise.resolve());
  const currentUser = useRef(user.id);

  const select = useCallback((next: string) => {
    setParams(next === ALL ? {} : { folder: next });
  }, [setParams]);

  const refreshUsage = useCallback(() => {
    documentsApi.usage().then(setUsage).catch(() => undefined);
  }, []);

  const refreshTree = useCallback(() => {
    const owner = user.id;
    foldersApi.tree().then((next) => { if (currentUser.current === owner) setTree(next); }).catch(() => undefined);
  }, [user.id]);

  const refreshOrganize = useCallback(() => {
    const owner = user.id;
    organizeApi.view(owner).then((next) => {
      if (currentUser.current !== owner) return;
      const moves = newMoves(seenMoves.current, next.recent);
      const prevWaiting = seenWaiting.current;
      const prevReview = seenReview.current;
      const nextReview = reviewRows(next).length;
      seenMoves.current = next.recent;
      seenWaiting.current = next.waiting;
      seenReview.current = nextReview;
      setOrganize(next);
      if (moves.length) {
        setAutoNotice(movesNotice(moves));
        setAutoMoved(moves.map((item) => item.suggestionId));
        setReload((value) => value + 1);
        refreshTree();
        return;
      }
      if (prevWaiting !== null && prevWaiting > 0 && next.waiting === 0) {
        if (nextReview <= prevReview) {
          setAutoNotice('Không tìm thấy thư mục phù hợp; tài liệu được giữ ở “Chưa phân loại”.');
          setAutoMoved(null);
        }
        setReload((value) => value + 1);
      }
    }).catch(() => undefined);
  }, [user.id, refreshTree]);

  useEffect(() => {
    document.title = 'Tài liệu | DocFlow';
    if (currentUser.current !== user.id) {
      currentUser.current = user.id;
      setUploads([]);
      setQuestions([]);
      setDocuments([]);
      setCursor(null);
      setUsage(null);
      setTree(null);
      setFileType(undefined);
      setDocType(undefined);
      setDocState(undefined);
      setSort('created');
      setDialog(null);
      setSummaryOf(null);
      setPreviewOf(null);
      setNotice('');
      setOrganize(null);
      setAutoNotice('');
      setAutoMoved(null);
      seenMoves.current = null;
      seenWaiting.current = null;
      seenReview.current = 0;
    }
    refreshUsage();
    refreshTree();
    refreshOrganize();
  }, [user.id, refreshUsage, refreshTree, refreshOrganize]);

  const organizing = (organize?.waiting ?? 0) > 0 || documents.some((item) => item.organizing);
  const showBox = Boolean(organize && (organize.waiting > 0 || organize.review.length > 0 || organize.recent.length > 0));
  const organizeCount = reviewRows(organize).length;

  useEffect(() => {
    if (!organizeOpen) return;
    function close(event: Event) {
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !organizeWrap.current?.contains(event.target as Node)) setOrganizeOpen(false);
    }
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', close); };
  }, [organizeOpen]);

  const resizePane = useCallback((width: number, commit: boolean) => {
    setPaneWidth(width);
    if (commit) { try { localStorage.setItem(PANE_WIDTH_KEY, String(width)); } catch { return; } }
  }, []);
  useEffect(() => {
    if (!organizing) return;
    const tick = () => { if (!window.document.hidden) refreshOrganize(); };
    const timer = setInterval(tick, ORGANIZE_POLL_MS);
    window.document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      window.document.removeEventListener('visibilitychange', tick);
    };
  }, [organizing, refreshOrganize]);

  useEffect(() => {
    if (tree && view !== ALL && view !== UNFILED && !tree.folders.some((folder) => folder.id === view)) setParams({}, { replace: true });
  }, [tree, view, setParams]);

  useEffect(() => {
    let active = true;
    listRun.current++;
    setLoading(true);
    setError('');
    setSelected([]);
    documentsApi.list(undefined, { type: fileType, docType, state: docState, folder: view === ALL ? undefined : view, sort }).then((page) => {
      if (!active) return;
      setDocuments(page.items);
      setCursor(page.nextCursor);
    }).catch((failure: unknown) => {
      if (!active) return;
      setDocuments([]);
      setCursor(null);
      if (!(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa thể tải danh sách tài liệu.'));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [user.id, fileType, docType, docState, view, sort, reload]);

  useEffect(() => {
    let active = true;
    documentTypesApi.list(user.id).then((list) => { if (active) setTypes(list); }).catch(() => { if (active) setTypes([]); });
    return () => { active = false; };
  }, [user.id]);

  const changingIds = documents.filter(isChanging).slice(0, POLL_BATCH).map((item) => item.id).join(',');

  useEffect(() => {
    if (!changingIds) return;
    const ids = changingIds.split(',');
    let active = true;
    let wait = POLL_FIRST_MS;
    const stopAt = Date.now() + POLL_STOP_MS;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (window.document.hidden) {
        if (Date.now() < stopAt) timer = setTimeout(poll, POLL_MAX_MS);
        return;
      }
      const fresh = await inGroups(ids, POLL_PARALLEL, (id) => documentsApi.get(id).catch((failure: unknown) =>
        failure instanceof ApiError && failure.status === 404 ? 'gone' as const : null));
      if (!active) return;
      setDocuments((previous) => {
        let reviewChanged = false;
        const nextList = previous.flatMap((known) => {
          const next = fresh[ids.indexOf(known.id)];
          if (next === 'gone') {
            reviewChanged = true;
            return [];
          }
          if (next && next.extractionStatus !== known.extractionStatus) reviewChanged = true;
          return [next ?? known];
        });
        if (reviewChanged) announceReviewChange();
        return nextList;
      });
      wait = Math.min(Math.round(wait * 1.5), POLL_MAX_MS);
      if (Date.now() < stopAt) timer = setTimeout(poll, wait);
    };
    const onVisible = () => {
      if (!window.document.hidden && active) {
        clearTimeout(timer);
        wait = POLL_FIRST_MS;
        void poll();
      }
    };
    timer = setTimeout(poll, wait);
    window.document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      clearTimeout(timer);
      window.document.removeEventListener('visibilitychange', onVisible);
    };
  }, [changingIds]);

  async function loadMore() {
    if (!cursor) return;
    const run = listRun.current;
    setLoading(true);
    try {
      const page = await documentsApi.list(cursor, currentFilters.current);
      if (run !== listRun.current) return;
      setDocuments((previous) => [...previous, ...page.items.filter((item) => !previous.some((known) => known.id === item.id))]);
      setCursor(page.nextCursor);
    } catch (failure) {
      if (run === listRun.current && !(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa thể tải thêm tài liệu.'));
    } finally { if (run === listRun.current) setLoading(false); }
  }

  function update(key: string, patch: Partial<UploadItem>) {
    setUploads((previous) => previous.map((item) => item.key === key ? { ...item, ...patch } : item));
  }

  function settle(key: string, result: UploadResult) {
    if (matchesFilters(result.document, currentFilters.current)) {
      setDocuments((previous) => [result.document, ...previous.filter((known) => known.id !== result.document.id)]);
    }
    update(key, { state: 'done', savedAs: result.renamed ? result.document.title : undefined, progress: undefined });
    refreshTree();
    if (result.document.originalAvailable) refreshUsage();
  }

  function fail(key: string, failure: unknown) {
    if (failure instanceof StaleSessionError) return update(key, { state: 'error', progress: undefined, message: 'Phiên đã thay đổi; tệp này không được tải lên.' });
    const fields = failure instanceof ApiError ? failure.fieldErrors : {};
    update(key, { state: 'error', progress: undefined, message: failure instanceof ApiError ? (fields.file || fields.folderId || fields.autoOrganize || failure.message) : 'Chưa thể tải lên. Vui lòng thử lại.' });
    if (fields.folderId) refreshTree();
  }

  function ask(pending: Pending, check: DuplicateCheck) {
    update(pending.key, { state: 'asking', progress: undefined });
    setQuestions((previous) => [...previous.filter((known) => known.key !== pending.key), { ...pending, check }]);
  }

  function send(pending: Pending, decision?: UploadDecision) {
    const owner = user.id;
    queue.current = queue.current.then(async () => {
      if (currentUser.current !== owner) return update(pending.key, { state: 'error', message: 'Đã đổi tài khoản; tệp này không được tải lên.' });
      const problem = precheck(pending.file);
      if (problem) return update(pending.key, { state: 'error', message: problem });
      update(pending.key, { state: 'uploading', progress: 0 });
      try {
        if (!decision) {
          const check = await sha256Hex(pending.file)
            .then((hash) => documentsApi.check(hash, pending.file.size, pending.folderId, owner))
            .catch((failure: unknown) => { if (failure instanceof StaleSessionError) throw failure; return null; });
          if (currentUser.current !== owner) return;
          if (check?.situation === 'ask') return ask(pending, check);
        }
        const result = await documentsApi.upload(
          pending.file, owner, pending.folderId, decision, pending.autoOrganize,
          (percent) => update(pending.key, { progress: percent }),
        );
        if (currentUser.current !== owner) return;
        if (result.duplicate && result.conflict?.situation === 'ask') return ask(pending, result.conflict);
        if (result.duplicate) return update(pending.key, { state: 'duplicate', progress: undefined });
        settle(pending.key, result);
        if (pending.autoOrganize) refreshOrganize();
      } catch (failure) {
        fail(pending.key, failure);
      }
    });
  }

  function enqueue(files: File[], folderId: string | null = uploadFolderId, autoOrganize = false) {
    if (!files.length) return;
    const items = files.map((file) => ({ key: crypto.randomUUID(), fileName: file.name, file, folderId: autoOrganize ? null : folderId, autoOrganize }));
    setUploads((previous) => [...(previous.some((known) => isRunning(known) || known.state === 'asking') ? previous : []),
      ...items.map((item) => ({ key: item.key, name: item.fileName, state: 'waiting' as const }))]);
    for (const item of items) send(item);
  }

  function answer(choices: Record<string, DuplicateChoice>) {
    const owner = user.id;
    const answered = questions;
    setQuestions([]);
    for (const question of answered) {
      const choice = choices[question.key] ?? 'skip';
      const primary = question.check.primary;
      if (choice === 'new') { update(question.key, { state: 'waiting' }); send(question, { mode: 'new' }); continue; }
      if (choice === 'restore' && primary?.trashId) {
        const trashId = primary.trashId;
        update(question.key, { state: 'uploading' });
        queue.current = queue.current.then(async () => {
          try {
            const restored = await trashApi.restore(trashId, owner);
            if (currentUser.current !== owner) return;
            update(question.key, { state: 'restored', target: primary.trashFolder ? `thư mục ${restored.name}` : restored.name });
            setReload((value) => value + 1);
            refreshTree();
            refreshUsage();
            announceReviewChange();
            announceTasksChange();
          } catch (failure) {
            if (failure instanceof ApiError && failure.status === 404) return send(question);
            fail(question.key, failure);
          }
        });
        continue;
      }
      update(question.key, { state: 'duplicate' });
    }
  }

  function choose(event: ChangeEvent<HTMLInputElement>) {
    enqueue(Array.from(event.target.files ?? []));
    event.target.value = '';
  }

  function dropAuto(event: DragEvent<HTMLElement>) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setZoneOver(false);
    setDragging(false);
    enqueue(Array.from(event.dataTransfer.files), null, true);
  }

  function chooseAuto(event: ChangeEvent<HTMLInputElement>) {
    enqueue(Array.from(event.target.files ?? []), null, true);
    event.target.value = '';
  }

  function organizeChanged(message: string) {
    if (message) {
      setAutoNotice(message);
      setAutoMoved(null);
    }
    setReload((value) => value + 1);
    refreshTree();
    refreshOrganize();
  }

  function inspectOrganizeItem(target: { id: string; title: string }) {
    const existing = documents.find((known) => known.id === target.id);
    if (existing) {
      setSummaryOf(existing);
      return;
    }
    const owner = user.id;
    const placeholder: DocumentSummary = {
      id: target.id, title: target.title, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      typeCode: null, folderId: null, status: 'SUCCEEDED', problem: null,
      file: { name: target.title, mimeType: 'application/pdf', byteSize: 0 },
      originalAvailable: false, originalDeleting: false, pageCount: null, summaryStatus: null, organizing: false,
    };
    setSummaryOf(placeholder);
    documentsApi.get(target.id).then((fresh) => {
      if (currentUser.current === owner) setSummaryOf((current) => current?.id === target.id ? fresh : current);
    }).catch(() => undefined);
  }

  async function runOrganizeNow(documentIds?: string[]) {
    setRunningOrganize(true);
    setError('');
    try {
      const result = await organizeApi.run(user.id, documentIds);
      setAutoNotice(runNotice(result));
      setAutoMoved(null);
      if (documentIds?.length) setSelected([]);
      if (result.queued > 0) {
        setReload((value) => value + 1);
        refreshOrganize();
      }
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa thể chạy phân loại lúc này. Vui lòng thử lại.'));
    } finally {
      setRunningOrganize(false);
    }
  }

  async function undoAutoMoves() {
    if (!autoMoved) return;
    setUndoingAuto(true);
    try {
      setAutoNotice(undoNotice(await organizeApi.undo(user.id, autoMoved)));
      setAutoMoved(null);
      organizeChanged('');
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa hoàn tác được. Vui lòng thử lại.'));
    } finally {
      setUndoingAuto(false);
    }
  }

  function drop(event: DragEvent<HTMLDivElement>) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setZoneOver(false);
    setDragging(false);
    enqueue(Array.from(event.dataTransfer.files));
  }

  function accepts(target: string, files: boolean): boolean {
    if (files) return true;
    if (!drag) return false;
    if (drag.kind === 'document') {
      const folderId = target === UNFILED ? null : target;
      return target !== ALL && documents.some((known) => drag.ids.includes(known.id) && known.folderId !== folderId);
    }
    const folder = folders.find((known) => known.id === drag.ids[0]);
    const parentId = target === ALL ? null : target;
    return Boolean(folder) && target !== UNFILED && folder!.parentId !== parentId && !moveProblem(folders, folder!.id, parentId);
  }

  function dropOn(target: string, files: File[]) {
    const folderId = target === ALL || target === UNFILED ? null : target;
    if (files.length) { enqueue(files, folderId); return; }
    const dragged = drag;
    setDrag(null);
    if (!dragged) return;
    setError('');
    const folder = folders.find((known) => known.id === dragged.ids[0]);
    const move = dragged.kind === 'document' ? moveDocuments(dragged.ids, folderId) : folder && moveFolder(folder, folderId);
    move?.catch((failure: unknown) => {
      if (failure instanceof StaleSessionError) return;
      const fields = failure instanceof ApiError ? failure.fieldErrors : {};
      setError(fields.folderId || fields.parentId || failureMessage(failure, 'Chưa thể chuyển. Vui lòng thử lại.'));
      refreshTree();
    });
  }

  function viewOriginal(item: DocumentSummary) {
    setError('');
    setPreviewOf(item);
  }

  function place(next: DocumentSummary) {
    setDocuments((previous) => matchesFilters(next, currentFilters.current)
      ? previous.map((known) => known.id === next.id ? next : known)
      : previous.filter((known) => known.id !== next.id));
  }

  function keep(folder: Folder) {
    setTree((current) => current && { ...current, folders: [...current.folders.filter((known) => known.id !== folder.id), folder] });
    refreshTree();
  }

  async function createFolder(parentId: string | null, folderName: string, purpose: string | null) {
    setUndo(null);
    const result = await foldersApi.create({ name: folderName, purpose, parentId }, user.id);
    keep(result.folder);
    setNotice(result.renamed
      ? `Đã có thư mục cùng tên ở đây nên thư mục mới được đặt là ${quoted(result.folder.name)}.`
      : `Đã tạo thư mục ${quoted(result.folder.name)}.`);
    setParams({ folder: result.folder.id });
  }

  async function editFolder(folder: Folder, folderName: string, purpose: string | null) {
    setUndo(null);
    const result = await foldersApi.update(folder.id, { ...(folderName !== folder.name ? { name: folderName } : {}), purpose }, user.id);
    keep(result.folder);
    setNotice(result.renamed ? `Đã có thư mục cùng tên ở đây nên tên được lưu là ${quoted(result.folder.name)}.` : 'Đã lưu thư mục.');
  }

  async function moveFolder(folder: Folder, parentId: string | null) {
    setUndo(null);
    const result = await foldersApi.update(folder.id, { parentId }, user.id);
    keep(result.folder);
    const place = parentId ? quoted(pathLabel(folders, parentId)) : 'cấp ngoài cùng';
    setNotice(`Đã chuyển thư mục tới ${place}${result.renamed ? `, lưu với tên ${quoted(result.folder.name)} vì ở đó đã có thư mục cùng tên` : ''}.`);
  }

  async function renameDocument(item: DocumentSummary, title: string) {
    setUndo(null);
    const result = await documentsApi.update(item.id, { title }, user.id);
    place(result.document);
    setNotice(result.renamed ? `Tên này đã có trong thư mục nên tài liệu được lưu là ${quoted(result.document.title)}.` : 'Đã đổi tên tài liệu.');
  }

  async function moveDocument(item: DocumentSummary, folderId: string | null) {
    setUndo(null);
    const result = await documentsApi.update(item.id, { folderId }, user.id);
    place(result.document);
    refreshTree();
    const target = folderId ? quoted(pathLabel(folders, folderId)) : quoted(UNFILED_LABEL);
    setNotice(`Đã chuyển ${quoted(item.title)} tới ${target}${result.renamed ? `, lưu với tên ${quoted(result.document.title)} vì ở đó đã có tài liệu cùng tên` : ''}.`);
  }

  async function moveDocuments(ids: string[], folderId: string | null) {
    setUndo(null);
    const items = documents.filter((known) => ids.includes(known.id) && known.folderId !== folderId);
    if (items.length === 1) { await moveDocument(items[0], folderId); setSelected([]); return; }
    let moved = 0;
    let renamed = 0;
    for (const item of items) {
      try {
        const result = await documentsApi.update(item.id, { folderId }, user.id);
        place(result.document);
        moved++;
        if (result.renamed) renamed++;
      } catch (failure) {
        if (failure instanceof StaleSessionError) throw failure;
        if (failure instanceof ApiError && failure.fieldErrors.folderId) { refreshTree(); throw failure; }
      }
    }
    refreshTree();
    setSelected([]);
    const target = folderId ? quoted(pathLabel(folders, folderId)) : quoted(UNFILED_LABEL);
    setNotice(moved ? `Đã chuyển ${moved} tài liệu tới ${target}${renamed ? `; ${renamed} tài liệu được thêm hậu tố vì ở đó đã có tên trùng` : ''}.` : '');
    if (moved < items.length) setError(`Chưa chuyển được ${items.length - moved} tài liệu. Vui lòng thử lại.`);
  }

  const removeDocuments = useCallback(async (ids: string[]) => {
    const gone: string[] = [];
    for (const id of ids) {
      try {
        await documentsApi.remove(id);
        gone.push(id);
      } catch (failure) {
        if (failure instanceof StaleSessionError) throw failure;
        if (failure instanceof ApiError && failure.status === 404) gone.push(id);
      }
    }
    setDocuments((previous) => previous.filter((known) => !gone.includes(known.id)));
    setSelected((previous) => previous.filter((id) => !gone.includes(id)));
    refreshUsage();
    refreshTree();
    announceReviewChange();
    announceTasksChange();
    setNotice(gone.length ? `Đã chuyển ${gone.length} tài liệu vào thùng rác.` : '');
    setUndo(gone.length ? { kind: 'DOCUMENT', ids: gone } : null);
    if (gone.length < ids.length) setError(`Chưa xóa được ${ids.length - gone.length} tài liệu. Vui lòng thử lại.`);
  }, [refreshUsage, refreshTree]);

  async function removeFolder(folder: Folder) {
    const inside = pathOf(folders, view).some((known) => known.id === folder.id);
    await foldersApi.remove(folder.id, user.id);
    if (inside) setParams(folder.parentId ? { folder: folder.parentId } : {});
    else setDocuments((previous) => previous.filter((known) => !pathOf(folders, known.folderId).some((ancestor) => ancestor.id === folder.id)));
    refreshTree();
    refreshUsage();
    announceReviewChange();
    announceTasksChange();
    setNotice(`Đã chuyển thư mục ${quoted(folder.name)} vào thùng rác.`);
    setUndo({ kind: 'FOLDER', ids: [folder.id] });
  }

  const deleteNow = useCallback((work: Promise<void>) => {
    setError('');
    work.catch((failure: unknown) => {
      if (failure instanceof StaleSessionError) return;
      setError(failure instanceof ApiError ? failure.message : 'Chưa thể xóa. Vui lòng thử lại.');
      refreshTree();
    });
  }, [refreshTree]);

  function folderAction(folderId: string, action: FolderAction) {
    const folder = folders.find((known) => known.id === folderId);
    if (!folder) return;
    if (action === 'delete') deleteNow(removeFolder(folder));
    else if (action === 'create') setDialog({ kind: 'create', parentId: folder.id });
    else setDialog({ kind: action === 'edit' ? 'edit' : 'move-folder', folder });
  }

  function toggleSelected(id: string) {
    setSelected((previous) => previous.includes(id) ? previous.filter((known) => known !== id) : [...previous, id]);
  }

  const chosen = selected.filter((id) => documents.some((known) => known.id === id));
  const chosenUnfiled = documents.filter((known) => chosen.includes(known.id) && known.folderId === null && !known.organizing).map((known) => known.id);
  const allChosen = documents.length > 0 && chosen.length === documents.length;
  const hasModal = Boolean(dialog || summaryOf || previewOf || questions.length);
  const marquee = useMarquee(documents.length > 0 && !hasModal, chosen, setSelected);
  const barBefore = useRef(false);
  if (!marquee.box) barBefore.current = chosen.length > 0;
  const showBar = marquee.box ? barBefore.current : chosen.length > 0;

  useEffect(() => {
    if (!chosen.length || hasModal) return;
    const onKey = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target) || window.document.querySelector('details[open], dialog[open]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setSelected([]);
      } else if (event.key === 'Delete') {
        event.preventDefault();
        deleteNow(removeDocuments(chosen));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [chosen, hasModal, deleteNow, removeDocuments]);

  async function undoDelete() {
    const target = undo;
    if (!target) return;
    setUndoing(true); setError('');
    try {
      let restored = 0;
      for (const entry of undoTargets(await trashApi.list(), target)) {
        try {
          await trashApi.restore(entry.id, user.id);
          restored++;
        } catch (failure) {
          if (failure instanceof StaleSessionError) throw failure;
        }
      }
      setUndo(null);
      setNotice(restored >= target.ids.length ? 'Đã hoàn tác: mục vừa xóa đã trở lại chỗ cũ.' : 'Chưa hoàn tác được hết; hãy xem các mục còn lại trong thùng rác.');
      setReload((value) => value + 1);
      refreshTree();
      refreshUsage();
      announceReviewChange();
      announceTasksChange();
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa thể hoàn tác. Vui lòng thử lại.'));
    } finally { setUndoing(false); }
  }

  const uploadSummary = summarizeUploads(uploads);
  const uploadTone = uploadSummary?.tone;
  const subfolders = openFolder ? childrenOf(folders, openFolder.id) : [];

  useEffect(() => {
    if (!notice || undoing) return;
    const timer = setTimeout(() => { setNotice(''); setUndo(null); }, undo ? NOTICE_UNDO_MS : NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice, undo, undoing]);

  useEffect(() => {
    if (!autoNotice || undoingAuto) return;
    const timer = setTimeout(() => { setAutoNotice(''); setAutoMoved(null); }, autoMoved ? NOTICE_UNDO_MS : NOTICE_MS);
    return () => clearTimeout(timer);
  }, [autoNotice, autoMoved, undoingAuto]);

  useEffect(() => {
    if (uploadTone !== 'done') return;
    const timer = setTimeout(() => setUploads((previous) => previous.some((item) => isRunning(item) || item.state === 'asking') ? previous : []), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [uploadTone, uploads.length]);

  const path = pathOf(folders, openFolder?.id ?? null);
  const viewLabel = openFolder ? pathLabel(folders, openFolder.id) : view === UNFILED ? UNFILED_LABEL : 'Tất cả tài liệu';
  const mayNest = canCreateIn(folders, openFolder?.id ?? null);
  const showSkeleton = loading && !documents.length && !subfolders.length && !error;
  const emptyText = filtered
    ? { title: 'Không có tài liệu khớp bộ lọc', hint: 'Thử chọn hoặc bỏ bộ lọc khác.' }
    : openFolder
      ? { title: 'Thư mục này chưa có tài liệu', hint: 'Bấm “Tải tài liệu” hoặc kéo thả tệp vào đây. Tài liệu đã có thì kéo vào thư mục ở cây bên trái.' }
      : view === UNFILED
        ? { title: 'Không có tài liệu nào chưa phân loại', hint: 'Mọi tài liệu của bạn đều đã nằm trong thư mục.' }
        : { title: 'Chưa có tài liệu nào', hint: 'Bấm “Tải tài liệu” hoặc kéo thả hợp đồng, hóa đơn, giấy bảo hành vào đây để bắt đầu.' };

  return <>
    <section className="documents-workspace" aria-labelledby="documents-title">
      <div className="library" style={{ '--pane-width': `${paneWidth}px` } as CSSProperties}>
        <FolderPane tree={tree} view={view} usage={usage} onSelect={select} onCreate={() => setDialog({ kind: 'create', parentId: mayNest ? openFolder?.id ?? null : null })}
          accepts={accepts} onDrop={dropOn} onDragFolder={(id) => setDrag(id ? { kind: 'folder', ids: [id] } : null)}
          onAction={folderAction} mayNest={(id) => canCreateIn(folders, id)} width={paneWidth} onResize={resizePane} />
        <div className={`library-main${dragging ? ' dragging' : ''}`}
          onDragOver={(event) => { if (!hasFiles(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true); }}
          onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
          onDrop={drop}>
          <header className="library-head">
            <div className="library-head-copy">
              {openFolder
                ? <nav className="folder-crumbs" aria-label="Vị trí">
                  <button type="button" className="text-button" onClick={() => select(ALL)}>Tất cả tài liệu</button>
                  {path.slice(0, -1).map((folder) => <span key={folder.id}><i aria-hidden="true">›</i>
                    <button type="button" className="text-button" onClick={() => select(folder.id)}>{folder.name}</button>
                  </span>)}
                </nav>
                : null}
              <div className="library-title-row">
                <h1 id="documents-title">{openFolder ? openFolder.name : viewLabel}</h1>
                {openFolder && <ActionMenu label={`Tùy chọn cho thư mục ${openFolder.name}`} actions={[
                  { label: 'Thư mục con mới…', onSelect: () => setDialog({ kind: 'create', parentId: openFolder.id }), disabled: !mayNest, hint: mayNest ? undefined : `Thư mục chỉ được lồng tối đa ${MAX_FOLDER_DEPTH} cấp.` },
                  { label: 'Sửa tên và mục đích…', onSelect: () => setDialog({ kind: 'edit', folder: openFolder }) },
                  { label: 'Chuyển tới…', onSelect: () => setDialog({ kind: 'move-folder', folder: openFolder }) },
                  { label: 'Xóa thư mục', onSelect: () => deleteNow(removeFolder(openFolder)), danger: true, hint: 'Thư mục và mọi thứ bên trong vào thùng rác; khôi phục được trong 30 ngày.' },
                ]} />}
              </div>
              {openFolder?.purpose && <p className="library-subtitle" title={openFolder.purpose}>{openFolder.purpose}</p>}
            </div>
            <div className="library-head-side">
              {showBox && organize && <div className="organize-trigger-wrap" ref={organizeWrap}>
                <button type="button" className={`organize-trigger${organizeOpen ? ' is-open' : ''}${organizeCount ? ' has-items' : ''}`}
                  aria-expanded={organizeOpen} aria-haspopup="dialog" onClick={() => setOrganizeOpen((value) => !value)}
                  aria-label={organizeCount ? `Tự phân loại: ${organizeCount} tệp chờ bạn xác nhận` : organize.waiting ? `Tự phân loại: đang xử lý ${organize.waiting} tệp` : 'Tự phân loại: xem các tệp vừa được xếp'}
                  title="Xem và xác nhận các tệp DocFlow tự xếp vào thư mục">
                  <Icon name="folder" size={16} />
                  <span>{organizeCount > 0 ? 'Chờ phân loại' : organize.waiting > 0 ? 'Đang phân loại' : 'Vừa phân loại'}</span>
                  {organizeCount > 0 && <span className="organize-trigger-badge">{organizeCount > 99 ? '99+' : organizeCount}</span>}
                  {organizeCount === 0 && organize.waiting > 0 && <span className="organize-trigger-dot" aria-hidden="true" />}
                </button>
                <div className={`organize-popover${organizeOpen ? ' is-open' : ''}`} role="dialog" aria-label="Tự phân loại" hidden={!organizeOpen}>
                  <OrganizeBox key={user.id} userId={user.id} view={organize} folders={folders} onInspect={inspectOrganizeItem} onChanged={organizeChanged} onClose={() => setOrganizeOpen(false)} />
                </div>
              </div>}
              {usage && <div className="mobile-storage" aria-label={`Đã dùng ${formatBytes(usage.encryptedBytes)} trên ${formatBytes(usage.quotaBytes)}`}>
                <Icon name="lock" size={13} />
                <strong>{formatBytes(usage.encryptedBytes)}</strong>
                <span>/ {formatBytes(usage.quotaBytes)}</span>
              </div>}
              {view === UNFILED && (tree?.unfiledCount ?? 0) > 0 && <button type="button" className="button-secondary auto-upload-compact"
                disabled={runningOrganize || organizing} onClick={() => void runOrganizeNow()}
                title="Đọc và xếp các tài liệu đang ở Chưa phân loại vào thư mục phù hợp">
                {runningOrganize ? 'Đang xếp…' : 'Tự phân loại tất cả'}
              </button>}
            </div>
          </header>

          <div className={`organize-drop${zoneOver ? ' over' : ''}`}
            onDragOver={(event) => { if (!hasFiles(event)) return; event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy'; setDragging(false); setZoneOver(true); }}
            onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setZoneOver(false); }}
            onDrop={openFolder ? drop : dropAuto}>
            <span className="organize-drop-icon" aria-hidden="true"><Icon name="upload" size={17} /></span>
            <div className="organize-drop-copy">
              <strong>{openFolder ? `Kéo thả tệp vào “${openFolder.name}”` : 'Kéo thả tệp vào đây'}</strong>
              <small>PDF, Word, văn bản, Markdown, ảnh · tối đa {MAX_UPLOAD_MB} MB · mã hóa trước khi lưu · {openFolder ? 'lưu thẳng vào thư mục này' : 'tự đọc và gợi ý thư mục'}</small>
            </div>
            {!openFolder
              ? <button type="button" className="text-button organize-alt-link" onClick={() => input.current?.click()}>Tải lên không tự phân loại</button>
              : <button type="button" className="text-button organize-alt-link" onClick={() => autoInput.current?.click()}>Tải lên &amp; tự phân loại</button>}
            <button type="button" className="button-primary upload-button" onClick={() => (openFolder ? input.current?.click() : autoInput.current?.click())}>
              Chọn tệp
            </button>
            <input ref={input} type="file" multiple hidden accept={ACCEPT_ATTRIBUTE} onChange={choose} />
            <input ref={autoInput} type="file" multiple hidden accept={ACCEPT_ATTRIBUTE} onChange={chooseAuto} />
          </div>

          {uploadSummary && <div className={`upload-summary tone-${uploadSummary.tone}`} role="status" aria-live="polite">
            {uploadSummary.tone === 'busy' ? <span className="spinner spinner-small" /> : <span className="upload-summary-icon" aria-hidden="true">{uploadSummary.tone === 'done' ? '✓' : '!'}</span>}
            <div>
              <p>{uploadSummary.text}</p>
              {uploadSummary.progress !== undefined && <div className="upload-progress" aria-hidden="true"><span style={{ width: `${uploadSummary.progress}%` }} /></div>}
              {uploadSummary.details.length > 0 && <ul>{uploadSummary.details.map((detail) => <li key={detail}>{detail}</li>)}</ul>}
            </div>
          </div>}
          {error && <div className="form-alert documents-alert" role="alert"><span aria-hidden="true">!</span><p>{error}</p></div>}

          <div className="library-section-bar">
            <div className="library-section-title">
              <h2>{filtered ? 'Kết quả lọc' : 'Gần đây'}</h2>
              <span className="library-section-count">{documents.length}</span>
            </div>
            {(documents.length > 0 || filtered) && <div className="document-filters" role="group" aria-label="Lọc tài liệu">
              {types.length > 0 && <FilterMenu name="Loại" icon="folder" value={docType} options={docTypeOptions(types)}
                currentLabel={docTypeLabel(types, docType)} onChange={setDocType} />}
              <TypeFilterMenu value={fileType} onChange={setFileType} />
              <StateFilterMenu value={docState} onChange={setDocState} />
              {filtered && <button type="button" className="text-button search-reset" onClick={() => { setFileType(undefined); setDocType(undefined); setDocState(undefined); }}>Bỏ lọc</button>}
              <select className="filter-select sort-select" aria-label="Sắp xếp" value={sort} onChange={(event) => setSort(event.target.value as DocumentSort)}>
                {(Object.keys(sortLabels) as DocumentSort[]).map((key) => <option key={key} value={key}>{sortLabels[key]}</option>)}
              </select>
            </div>}
          </div>
          {showBar && <div className="bulk-bar" role="group" aria-label="Thao tác với tài liệu đã chọn">
            <strong>Đã chọn {chosen.length} tài liệu</strong>
            {chosenUnfiled.length > 0 && <button type="button" className="action-button" disabled={runningOrganize}
              title="Đề xuất hoặc tự xếp các tài liệu chưa phân loại đang chọn"
              aria-label={`Tự phân loại ${chosenUnfiled.length} tài liệu chưa xếp`}
              onClick={() => void runOrganizeNow(chosenUnfiled)}>
              <Icon name="summary" size={15} /><span>Tự phân loại</span>
            </button>}
            <button type="button" className="action-button" title="Chuyển tới thư mục…" aria-label={`Chuyển ${chosen.length} tài liệu đã chọn tới thư mục`} onClick={() => setDialog({ kind: 'move-many', ids: chosen })}><Icon name="folder" size={15} /><span>Chuyển…</span></button>
            <button type="button" className="action-button bulk-danger" title="Xóa — vào thùng rác; khôi phục được trong 30 ngày (Delete)" aria-label={`Xóa ${chosen.length} tài liệu đã chọn`} onClick={() => deleteNow(removeDocuments(chosen))}><Icon name="trash" size={15} /><span>Xóa</span></button>
            <button type="button" className="action-button icon-only bulk-clear" title="Bỏ chọn (Esc)" aria-label="Bỏ chọn" onClick={() => setSelected([])}><Icon name="close" size={16} /></button>
          </div>}
          {showSkeleton && <ul className="document-list skeleton-list" aria-hidden="true">
            {SKELETON_ROWS.map((width, index) => <li key={index} className="document-row skeleton-row">
              <span />
              <span className="skeleton-line skeleton-badge" />
              <div className="document-info">
                <span className="skeleton-line" style={{ width: `${width}%`, height: 15 }} />
                <span className="skeleton-line" style={{ width: '36%', height: 11, marginTop: 8 }} />
              </div>
              <span className="skeleton-line" style={{ width: 68, height: 12 }} />
              <span className="skeleton-line" style={{ width: 64, height: 28, borderRadius: 8 }} />
            </li>)}
          </ul>}
          {!loading && !documents.length && !subfolders.length && !error && <div className="documents-empty">
            <span><Icon name="folder" size={26} /></span>
            <strong>{emptyText.title}</strong>
            <p>{emptyText.hint}</p>
            {filtered && <button type="button" className="button-secondary" onClick={() => { setFileType(undefined); setDocType(undefined); setDocState(undefined); }}>Bỏ lọc</button>}
          </div>}
          {(documents.length > 0 || subfolders.length > 0) && <ul className={`document-list${loading ? ' is-reloading' : ''}`} aria-busy={loading}>
            <li className="document-columns">
              <label className="document-check" title={allChosen ? 'Bỏ chọn tất cả' : 'Chọn tất cả tài liệu đang hiện'}>
                <input type="checkbox" checked={allChosen} disabled={!documents.length} aria-label="Chọn tất cả tài liệu đang hiện" onChange={() => setSelected(allChosen ? [] : documents.map((item) => item.id))} />
              </label>
              <span aria-hidden="true" /><span aria-hidden="true">Tài liệu</span><span aria-hidden="true">Cập nhật</span><span aria-hidden="true" /></li>
            {subfolders.map((folder) => <li key={folder.id} className={`document-row folder-entry${over === folder.id ? ' drop-target' : ''}`}
              onDragOver={(event) => {
                if (!accepts(folder.id, hasFiles(event))) return;
                event.preventDefault(); event.stopPropagation();
                event.dataTransfer.dropEffect = hasFiles(event) ? 'copy' : 'move';
                setOver(folder.id);
              }}
              onDragLeave={() => setOver((current) => current === folder.id ? null : current)}
              onDrop={(event) => {
                setOver(null); setDragging(false);
                if (!accepts(folder.id, hasFiles(event))) return;
                event.preventDefault(); event.stopPropagation();
                dropOn(folder.id, Array.from(event.dataTransfer.files));
              }}>
              <span aria-hidden="true" />
              <button type="button" className="document-type type-folder" onClick={() => select(folder.id)} aria-label={`Mở thư mục ${folder.name}`} tabIndex={-1}><Icon name="folder" size={19} /></button>
              <div className="document-info">
                <button type="button" className="document-title folder-open" onClick={() => select(folder.id)} title={folder.purpose ?? 'Mở thư mục'}>{folder.name}</button>
                <p className="document-line">Thư mục · {folderContents(folders, folder.id).documents} tài liệu{folderContents(folders, folder.id).folders > 0 && ` · ${folderContents(folders, folder.id).folders} thư mục con`}</p>
              </div>
              <p className="document-updated"><span>Cập nhật </span><time dateTime={folder.updatedAt}>{shortDate(folder.updatedAt)}</time></p>
              <div className="document-actions">
                <ActionMenu label={`Tùy chọn cho thư mục ${folder.name}`} actions={[
                  { label: 'Thư mục con mới…', onSelect: () => folderAction(folder.id, 'create'), disabled: !canCreateIn(folders, folder.id) },
                  { label: 'Sửa tên và mục đích…', onSelect: () => folderAction(folder.id, 'edit') },
                  { label: 'Chuyển tới…', onSelect: () => folderAction(folder.id, 'move') },
                  { label: 'Xóa thư mục', onSelect: () => folderAction(folder.id, 'delete'), danger: true },
                ]} />
              </div>
            </li>)}
            {documents.map((item) => {
              const summaryMeta = summaryButtonMeta(item);
              return <li key={item.id} draggable data-document-id={item.id}
                className={`document-row${drag?.kind === 'document' && drag.ids.includes(item.id) ? ' is-dragged' : ''}${chosen.includes(item.id) ? ' is-selected' : ''}`}
                onDragStart={(event) => {
                  if (marquee.armed.current) { event.preventDefault(); return; }
                  const ids = chosen.includes(item.id) ? chosen : [item.id];
                  event.dataTransfer.setData(DOCUMENT_DRAG, ids.join(','));
                  event.dataTransfer.effectAllowed = 'move';
                  setDrag({ kind: 'document', ids });
                }}
                onDragEnd={() => setDrag(null)}>
                <label className="document-check">
                  <input type="checkbox" checked={chosen.includes(item.id)} aria-label={`Chọn ${item.title}`} onChange={() => toggleSelected(item.id)} />
                </label>
                <button type="button" className={`document-type type-${fileBadgeKind(item)}`} onClick={() => viewOriginal(item)} tabIndex={-1}
                  disabled={!canViewOriginal(item)} aria-label={`Xem ${item.title}`}>
                  {fileBadgeText(item)}
                </button>
                <div className="document-info">
                  {canViewOriginal(item)
                    ? <button type="button" className="document-title file-open" onClick={() => viewOriginal(item)}
                      title={`Bấm để xem nhanh · Tên tệp gốc: ${item.file.name}`}>{item.title}</button>
                    : <strong className="document-title" title={`Bản gốc không còn lưu nên không xem được · Tên tệp gốc: ${item.file.name}`}>{item.title}</strong>}
                  <p className={`document-line tone-${statusTone(item)}`}>
                    {isProcessing(item) ? <span className="spinner spinner-tiny" /> : <span className="status-dot" aria-hidden="true" />}
                    {infoLine(item, typeName(types, item.typeCode))}{item.originalDeleting && ' · Đang xóa bản gốc…'}
                    {item.extractedHeadline && item.extractionStatus === 'CONFIRMED' && <span className="extraction-headline"> · {item.extractedHeadline}</span>}
                    {item.extractionStatus === 'PENDING' && <> <Link className="extraction-pill" to={`/review?doc=${item.id}`} title="AI đã đọc được thông tin — bấm để kiểm tra và xác nhận">Chờ duyệt</Link></>}
                  </p>
                  {view === ALL && item.folderId && pathLabel(folders, item.folderId) && <button type="button" className="document-folder" onClick={() => select(item.folderId!)}
                    title="Mở thư mục này"><Icon name="folder" size={13} />{pathLabel(folders, item.folderId)}</button>}
                  {problemMessage(item) && <p className="document-problem">{problemMessage(item)}</p>}
                </div>
                <p className="document-updated">
                  <span>Cập nhật </span><time dateTime={item.updatedAt} title={dateFormat.format(new Date(item.updatedAt))}>{shortDate(item.updatedAt)}</time>
                </p>
                <div className="document-actions">
                  <button type="button" className={`action-button summary-trigger tone-${summaryMeta.tone}`} onClick={() => setSummaryOf(item)}
                    title={summaryMeta.title} aria-label={summaryMeta.ariaLabel}>
                    {summaryMeta.tone === 'pending' ? <span className="spinner spinner-tiny" /> : <Icon name="summary" size={15} />}
                    {summaryMeta.tone !== 'idle' && summaryMeta.tone !== 'pending' && <i className="summary-dot" aria-hidden="true" />}
                    <span className="mobile-action-label">{summaryMeta.shortLabel}</span>
                  </button>
                  <DocumentOptions document={item}
                    onRename={() => setDialog({ kind: 'rename', document: item })}
                    onMove={() => setDialog({ kind: 'move-document', document: item })}
                    onRemove={() => {
                      setDocuments((previous) => previous.filter((known) => known.id !== item.id));
                      refreshUsage(); refreshTree();
                      announceReviewChange(); announceTasksChange();
                      setNotice(`Đã chuyển ${quoted(item.title)} vào thùng rác.`); setUndo({ kind: 'DOCUMENT', ids: [item.id] });
                    }} />
                </div>
              </li>;
            })}
          </ul>}
          {marquee.box && <div className="marquee-box" aria-hidden="true" style={marquee.box} />}
          {dragging && !zoneOver && <div className="drop-overlay" aria-hidden="true"><Icon name="upload" size={22} />Thả tệp để tải vào {openFolder ? quoted(viewLabel) : quoted(UNFILED_LABEL)}</div>}
          {(loading || documents.length > 0 || cursor) && <div className="profile-bottom">
            <p role="status">{loading ? 'Đang tải danh sách…' : `${documents.length}${cursor ? '+' : ''} tài liệu${filtered ? ' khớp bộ lọc' : ''}`}</p>
            {cursor && <button type="button" className="button-secondary" onClick={loadMore} disabled={loading}>Tải thêm</button>}
          </div>}
        </div>
      </div>
      {questions.length > 0 && !uploads.some(isRunning) && <DuplicateDialog key={questions.map((question) => question.key).join(',')} questions={questions} onSubmit={answer} />}
      {previewOf && <OriginalPreviewModal key={previewOf.id} document={previewOf} userId={user.id} onSummary={() => setSummaryOf(previewOf)} onClose={() => setPreviewOf(null)} />}
      {summaryOf && <SummaryDialog key={summaryOf.id} document={summaryOf} userId={user.id} onClose={() => setSummaryOf(null)} />}
      {dialog?.kind === 'create' && <FolderFormDialog path={pathOf(folders, dialog.parentId)}
        onSubmit={(folderName, purpose, parentId) => createFolder(parentId, folderName, purpose)} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'edit' && <FolderFormDialog folder={dialog.folder}
        onSubmit={(folderName, purpose) => editFolder(dialog.folder, folderName, purpose)} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'move-folder' && <MoveDialog kicker="CHUYỂN THƯ MỤC" title={dialog.folder.name} folders={folders} currentId={dialog.folder.parentId}
        rootLabel="Cấp ngoài cùng" problemFor={(target) => moveProblem(folders, dialog.folder.id, target)}
        note={<p className="dialog-note">Mọi thư mục con và tài liệu bên trong đi theo. Cây thư mục sâu tối đa {MAX_FOLDER_DEPTH} cấp.</p>}
        onSubmit={(target) => moveFolder(dialog.folder, target)} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'rename' && <RenameDialog title={dialog.document.title} fileName={dialog.document.file.name}
        onSubmit={(title) => renameDocument(dialog.document, title)} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'move-document' && <MoveDialog kicker="CHUYỂN TÀI LIỆU" title={dialog.document.title} folders={folders} currentId={dialog.document.folderId}
        rootLabel={UNFILED_LABEL} onSubmit={(target) => moveDocument(dialog.document, target)} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'move-many' && <MoveDialog kicker="CHUYỂN TÀI LIỆU" title={`${dialog.ids.length} tài liệu đã chọn`} folders={folders} currentId={undefined}
        rootLabel={UNFILED_LABEL} onSubmit={(target) => moveDocuments(dialog.ids, target)} onClose={() => setDialog(null)} />}
    </section>

    {(notice || autoNotice) && <div className="toast-stack" role="status" aria-live="polite">
      {notice && <div className="toast-card">
        <span className="toast-icon" aria-hidden="true">✓</span>
        <div className="toast-body">
          <p>{notice}{undo && <span className="toast-actions">
            <button type="button" className="toast-link" onClick={() => void undoDelete()} disabled={undoing}>{undoing ? 'Đang hoàn tác…' : 'Hoàn tác'}</button>
            <i className="toast-sep" aria-hidden="true">·</i>
            <Link className="toast-link" to="/trash">Mở thùng rác</Link>
          </span>}</p>
        </div>
        <button type="button" className="toast-close" aria-label="Đóng thông báo" onClick={() => { setNotice(''); setUndo(null); }}><Icon name="close" size={15} /></button>
      </div>}
      {autoNotice && <div className="toast-card">
        <span className="toast-icon" aria-hidden="true">✓</span>
        <div className="toast-body">
          <p>{autoNotice}{autoMoved && <span className="toast-actions">
            <button type="button" className="toast-link" onClick={() => void undoAutoMoves()} disabled={undoingAuto}>{undoingAuto ? 'Đang hoàn tác…' : 'Hoàn tác'}</button>
          </span>}</p>
        </div>
        <button type="button" className="toast-close" aria-label="Đóng thông báo" onClick={() => { setAutoNotice(''); setAutoMoved(null); }}><Icon name="close" size={15} /></button>
      </div>}
    </div>}
  </>;
}
