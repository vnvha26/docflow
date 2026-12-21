import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Icon } from '../../components/Brand';
import type { User } from '../../lib/api';
import { ASK_OPEN } from '../../lib/qa';
import type { AskOpenDetail } from '../../lib/qa';
import { AskWorkspace } from './AskPage';
import './ask.css';

export function ChatWidget({ user }: { user: User }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [docParam, setDocParam] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [pending, setPending] = useState(false);
  const onAskPage = location.pathname === '/ask' || location.pathname === '/review';

  useEffect(() => {
    if (onAskPage && open) setOpen(false);
  }, [onAskPage, open]);

  useEffect(() => {
    function handleOpen(event: Event) {
      const detail = (event as CustomEvent<AskOpenDetail>).detail ?? {};
      if (onAskPage) {
        const next = new URLSearchParams();
        if (detail.conversationId) next.set('c', detail.conversationId);
        else if (detail.documentId) next.set('doc', detail.documentId);
        navigate(next.toString() ? `/ask?${next}` : '/ask');
        return;
      }
      if (detail.conversationId) {
        setActiveId(detail.conversationId);
        setDocParam(null);
      } else if (detail.documentId) {
        setActiveId(null);
        setDocParam(detail.documentId);
      }
      setMounted(true);
      setOpen(true);
      setFocusTick((value) => value + 1);
    }
    window.addEventListener(ASK_OPEN, handleOpen);
    return () => window.removeEventListener(ASK_OPEN, handleOpen);
  }, [onAskPage, navigate]);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (window.document.querySelector('dialog[open]')) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('.ask-rename')) return;
      setOpen(false);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const handleSelect = useCallback((id: string | null) => {
    setActiveId(id);
    if (!id) setDocParam(null);
  }, []);

  const handleNavigate = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 860) setOpen(false);
  }, []);

  if (onAskPage) return null;

  return <>
    {!open && <button type="button" className="ask-fab" onClick={() => { setMounted(true); setOpen(true); setFocusTick((value) => value + 1); }}
      aria-label="Mở trợ lý hỏi đáp tài liệu" title="Hỏi đáp tài liệu">
      <Icon name="chat" size={21} />
      <span className="ask-fab-label">Hỏi đáp</span>
      {pending && <i className="ask-fab-dot" aria-label="Đang trả lời" />}
    </button>}
    {mounted && <>
      {open && <button type="button" className="ask-popup-backdrop" aria-label="Thu gọn hỏi đáp" onClick={() => setOpen(false)} />}
      <div className={`ask-popup${open ? ' is-open' : ''}`} role={open ? 'dialog' : undefined} aria-label="Hỏi đáp tài liệu" aria-hidden={!open}>
        <AskWorkspace user={user} variant="popup" activeId={activeId} docParam={docParam} focusTick={focusTick} onSelect={handleSelect}
          onClose={() => setOpen(false)} onNavigate={handleNavigate} onPendingChange={setPending} />
      </div>
    </>}
  </>;
}
