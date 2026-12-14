import { useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import { StaleSessionError } from '../../lib/api';
import { canAskDocument, canSummarizeDocument } from '../../lib/documents';
import type { DocumentSummary } from '../../lib/documents';
import { openAskChat } from '../../lib/qa';
import { OriginalViewer } from '../review/OriginalViewer';
import { openOriginal } from './original-file';
import '../review/review.css';

interface Props {
  document: DocumentSummary;
  userId: string;
  onSummary?: () => void;
  onClose: () => void;
}

export function OriginalPreviewModal({ document, userId, onSummary, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<'tab' | 'download' | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);

  async function openExternal(mode: 'view' | 'download') {
    setBusy(mode === 'view' ? 'tab' : 'download');
    setError('');
    try {
      await openOriginal(document, mode);
    } catch (failure) {
      if (!(failure instanceof StaleSessionError)) {
        setError(failure instanceof Error ? failure.message : 'Chưa mở được tệp gốc.');
      }
    } finally {
      setBusy(null);
    }
  }

  function closeAnd(run: () => void) {
    dialog.current?.close();
    run();
  }

  const maySummarize = canSummarizeDocument(document);
  const mayAsk = canAskDocument(document);

  return <dialog ref={dialog} className="summary-dialog original-dialog" aria-labelledby={titleId} onClose={onClose}
    onClick={(event) => { if (event.target === dialog.current) dialog.current.close(); }}>
    <div className="original-dialog-body">
      <header className="modal-header original-dialog-head">
        <div className="modal-heading">
          <span className="auth-kicker">BẢN GỐC</span>
          <h2 id={titleId}>{document.title}</h2>
        </div>
        <div className="original-dialog-tools">
          {onSummary && <button type="button" className="button-secondary" disabled={!maySummarize}
            title={maySummarize ? 'Xem tóm tắt' : 'Tệp chưa đọc được nội dung'} onClick={() => closeAnd(onSummary)}>
            <Icon name="summary" size={15} />Tóm tắt
          </button>}
          <Link className="button-secondary" to={`/review?doc=${encodeURIComponent(document.id)}`} onClick={() => dialog.current?.close()}>
            <Icon name="file" size={15} />Thông tin & nhắc hạn
          </Link>
          <button type="button" className="button-secondary" disabled={!mayAsk}
            title={mayAsk ? 'Hỏi về tài liệu này' : 'Tệp chưa đọc được nội dung chữ'}
            onClick={() => closeAnd(() => openAskChat({ documentId: document.id }))}>
            <Icon name="chat" size={15} />Hỏi tài liệu này
          </button>
          <button type="button" className="button-secondary" disabled={busy !== null} onClick={() => void openExternal('download')}>
            <Icon name="download" size={15} />{busy === 'download' ? 'Đang tải…' : 'Tải về'}
          </button>
          <button type="button" className="button-secondary" disabled={busy !== null} onClick={() => void openExternal('view')} title="Mở bản gốc ở tab trình duyệt mới">
            <Icon name="eye" size={15} />{busy === 'tab' ? 'Đang mở…' : 'Tab mới'}
          </button>
          <button type="button" className="modal-close" aria-label="Đóng" title="Đóng (Esc)" onClick={() => dialog.current?.close()}>
            <Icon name="close" size={18} />
          </button>
        </div>
      </header>
      {error && <p className="summary-error original-dialog-error" role="alert">{error}</p>}
      <div className="original-dialog-stage">
        <OriginalViewer
          userId={userId}
          documentId={document.id}
          title={document.title}
          mimeType={document.file.mimeType}
          onOpenNewTab={() => void openExternal('view')}
          onSwitchToText={() => closeAnd(() => navigate(`/review?doc=${encodeURIComponent(document.id)}`))}
        />
      </div>
    </div>
  </dialog>;
}
