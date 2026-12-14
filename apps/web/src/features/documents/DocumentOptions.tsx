import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import { ApiError, StaleSessionError } from '../../lib/api';
import { canAskDocument, documentsApi } from '../../lib/documents';
import type { DocumentSummary } from '../../lib/documents';
import { openAskChat } from '../../lib/qa';
import { openOriginal } from './original-file';

interface Props {
  document: DocumentSummary;
  onRemove: () => void;
  onRename: () => void;
  onMove: () => void;
}

export function DocumentOptions({ document, onRemove, onRename, onMove }: Props) {
  const [removing, setRemoving] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const [flipUp, setFlipUp] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    function close(event: Event) {
      const details = menu.current;
      if (!details?.open) return;
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !details.contains(event.target as Node)) details.open = false;
    }
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', close); };
  }, []);

  function toggled() {
    const details = menu.current;
    if (!details?.open) { setError(''); return; }
    for (const other of window.document.querySelectorAll<HTMLDetailsElement>('details.document-menu[open]')) {
      if (other !== details) other.open = false;
    }
    const rect = details.getBoundingClientRect();
    setFlipUp(window.innerHeight - rect.bottom < 230 && rect.top > 230);
  }

  function leave(action: () => void) {
    if (menu.current) menu.current.open = false;
    action();
  }

  async function download() {
    setDownloading(true); setError('');
    try {
      await openOriginal(document, 'download');
      if (menu.current) menu.current.open = false;
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) setError(failure instanceof Error ? failure.message : 'Chưa thể tải bản gốc.');
    } finally { setDownloading(false); }
  }

  async function remove() {
    setRemoving(true); setError('');
    try {
      await documentsApi.remove(document.id);
      onRemove();
    } catch (failure) {
      if (failure instanceof StaleSessionError) return;
      if (failure instanceof ApiError && failure.status === 404) { onRemove(); return; }
      setError(failure instanceof ApiError ? failure.message : 'Chưa thể xóa. Vui lòng thử lại.');
    } finally { setRemoving(false); }
  }

  return <details ref={menu} className="document-menu" onToggle={toggled}>
    <summary aria-label={`Tùy chọn cho ${document.title}`} title="Tùy chọn"><Icon name="more" size={18} /></summary>
    <div className={`document-menu-body${flipUp ? ' flip-up' : ''}`}>
      <button type="button" className="text-button menu-item" onClick={() => leave(onRename)}>Đổi tên…</button>
      <button type="button" className="text-button menu-item" onClick={() => leave(onMove)}>Chuyển tới…</button>
      <Link className="text-button menu-item" to={`/review?doc=${document.id}`}>Thông tin & nhắc hạn…</Link>
      <button type="button" className="text-button menu-item" disabled={!canAskDocument(document)}
        title={canAskDocument(document) ? undefined : 'Tệp chưa đọc được nội dung chữ'}
        onClick={() => leave(() => openAskChat({ documentId: document.id }))}>Hỏi tài liệu này…</button>
      {document.originalAvailable && <button type="button" className="text-button menu-item" onClick={download} disabled={downloading}>
        {downloading ? 'Đang tải…' : 'Tải bản gốc'}
      </button>}
      <button type="button" className="text-button danger menu-item" title="Tài liệu vào thùng rác; khôi phục được trong 30 ngày."
        disabled={removing} onClick={remove}>{removing ? 'Đang xóa…' : 'Xóa'}</button>
      {error && <p className="field-error" role="alert">{error}</p>}
    </div>
  </details>;
}
