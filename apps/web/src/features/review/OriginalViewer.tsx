import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/Brand';
import { StaleSessionError } from '../../lib/api';
import { documentsApi } from '../../lib/documents';
import { DOCX_FAILED, layoutDocument, previewDocument } from '../../lib/preview';
import { inlineOriginalKind } from '../../lib/review';

interface Props {
  userId: string;
  documentId: string;
  title: string;
  mimeType: string;
  page?: number | null;
  hidden?: boolean;
  onOpenNewTab?: () => void;
  onSwitchToText: () => void;
}

type ViewState =
  | { status: 'loading' }
  | { status: 'pdf'; url: string }
  | { status: 'image'; url: string }
  | { status: 'docx-layout'; srcDoc: string }
  | { status: 'docx-html'; srcDoc: string }
  | { status: 'text'; text: string }
  | { status: 'unsupported' }
  | { status: 'error'; message: string };

const ZOOM_STEPS = [75, 100, 125, 150, 200] as const;

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const errorMessage = (failure: unknown) => (failure instanceof Error && failure.message ? failure.message : 'Chưa tải được bản gốc.');

export function OriginalViewer({ userId, documentId, title, mimeType, page = null, hidden = false, onOpenNewTab, onSwitchToText }: Props) {
  const [state, setState] = useState<ViewState>({ status: 'loading' });
  const [reloadTick, setReloadTick] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [rotation, setRotation] = useState(0);
  const docxFrame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    setZoom(null);
    setRotation(0);
  }, [documentId]);

  useEffect(() => {
    const kind = inlineOriginalKind(mimeType);
    if (kind === 'unsupported') {
      setState({ status: 'unsupported' });
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    setState({ status: 'loading' });

    const loadFallbackHtml = async () => {
      const { blob } = await documentsApi.preview(documentId, userId);
      const html = await blob.text();
      if (!alive) return;
      setState({ status: 'docx-html', srcDoc: previewDocument(html) });
    };

    const run = async () => {
      if (kind === 'pdf') {
        const { blob } = await documentsApi.original(documentId, userId);
        const url = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
        if (!alive) { URL.revokeObjectURL(url); return; }
        objectUrl = url;
        setState({ status: 'pdf', url });
        return;
      }
      if (kind === 'image') {
        const { blob } = await documentsApi.original(documentId, userId);
        const url = URL.createObjectURL(blob);
        if (!alive) { URL.revokeObjectURL(url); return; }
        objectUrl = url;
        setState({ status: 'image', url });
        return;
      }
      if (kind === 'text') {
        const { blob } = await documentsApi.original(documentId, userId);
        const text = await blob.text();
        if (!alive) return;
        setState({ status: 'text', text });
        return;
      }
      try {
        const [{ blob }, { docxScripts }] = await Promise.all([documentsApi.original(documentId, userId), import('../../lib/docx-scripts')]);
        const srcDoc = layoutDocument(await toBase64(blob), docxScripts, newNonce());
        if (!alive) return;
        setState({ status: 'docx-layout', srcDoc });
      } catch (failure) {
        if (!alive || failure instanceof StaleSessionError) return;
        await loadFallbackHtml();
      }
    };

    void run().catch((failure) => {
      if (!alive || failure instanceof StaleSessionError) return;
      setState({ status: 'error', message: errorMessage(failure) });
    });

    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [userId, documentId, mimeType, reloadTick]);

  useEffect(() => {
    if (state.status !== 'docx-layout') return;
    let alive = true;
    const onMessage = (event: MessageEvent) => {
      if (!docxFrame.current || event.source !== docxFrame.current.contentWindow) return;
      if ((event.data as { type?: unknown } | null)?.type !== DOCX_FAILED) return;
      void documentsApi.preview(documentId, userId)
        .then(({ blob }) => blob.text())
        .then((html) => { if (alive) setState({ status: 'docx-html', srcDoc: previewDocument(html) }); })
        .catch((failure) => { if (alive && !(failure instanceof StaleSessionError)) setState({ status: 'error', message: errorMessage(failure) }); });
    };
    window.addEventListener('message', onMessage);
    return () => {
      alive = false;
      window.removeEventListener('message', onMessage);
    };
  }, [state.status, documentId, userId]);

  function stepZoom(delta: -1 | 1) {
    setZoom((current) => {
      const base = current ?? 100;
      const next = delta > 0
        ? ZOOM_STEPS.find((step) => step > base) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]
        : [...ZOOM_STEPS].reverse().find((step) => step < base) ?? ZOOM_STEPS[0];
      return next;
    });
  }

  return <div className="review-original" hidden={hidden}>
    {state.status === 'loading' && <div className="review-original-state">
      <div className="review-skeleton tall" aria-hidden="true"><span /><span /><span /><span /></div>
      <p className="review-muted">Đang tải bản gốc…</p>
    </div>}

    {state.status === 'error' && <div className="review-placeholder">
      <p role="alert">{state.message}</p>
      <div className="review-placeholder-actions">
        <button type="button" className="button-secondary" onClick={() => setReloadTick((value) => value + 1)}>Thử lại</button>
        <button type="button" className="button-secondary" onClick={onSwitchToText}>Xem văn bản đã đọc</button>
      </div>
    </div>}

    {state.status === 'unsupported' && <div className="review-placeholder">
      <p>Định dạng tệp này chưa hỗ trợ xem trực tiếp tại đây.</p>
      <div className="review-placeholder-actions">
        {onOpenNewTab && <button type="button" className="button-secondary" onClick={onOpenNewTab}><Icon name="eye" size={15} />Mở ở tab mới</button>}
        <button type="button" className="button-secondary" onClick={onSwitchToText}>Xem văn bản đã đọc</button>
      </div>
    </div>}

    {state.status === 'pdf' && <iframe key={page ? `${state.url}#${page}` : state.url} className="review-original-frame"
      src={page && page > 1 ? `${state.url}#page=${page}` : state.url} title={title} />}

    {state.status === 'docx-layout' && <iframe ref={docxFrame} className="review-original-frame" sandbox="allow-scripts"
      referrerPolicy="no-referrer" srcDoc={state.srcDoc} title={title} />}

    {state.status === 'docx-html' && <iframe className="review-original-frame" sandbox=""
      referrerPolicy="no-referrer" srcDoc={state.srcDoc} title={title} />}

    {state.status === 'text' && <pre className="review-original-text">{state.text}</pre>}

    {state.status === 'image' && <div className="review-original-image-wrap">
      <div className="review-image-tools" role="toolbar" aria-label="Điều khiển ảnh bản gốc">
        <button type="button" className="review-tool-btn" onClick={() => stepZoom(-1)} disabled={zoom === ZOOM_STEPS[0]} aria-label="Thu nhỏ">−</button>
        <button type="button" className="review-tool-btn" onClick={() => setZoom(null)} title="Khớp chiều rộng">{zoom === null ? 'Vừa khung' : `${zoom}%`}</button>
        <button type="button" className="review-tool-btn" onClick={() => stepZoom(1)} disabled={zoom === ZOOM_STEPS[ZOOM_STEPS.length - 1]} aria-label="Phóng to">+</button>
        <button type="button" className="review-tool-btn" onClick={() => setRotation((value) => (value + 90) % 360)} title="Xoay 90°">
          <Icon name="restore" size={13} />Xoay
        </button>
      </div>
      <div className="review-image-stage">
        <img className="review-original-image" src={state.url} alt={title}
          style={{
            width: zoom === null ? undefined : `${zoom}%`,
            maxWidth: zoom === null ? '100%' : 'none',
            transform: rotation ? `rotate(${rotation}deg)` : undefined,
          }} />
      </div>
    </div>}
  </div>;
}
