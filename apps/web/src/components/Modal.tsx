import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { Icon } from './Brand';

interface Props {
  kicker: string;
  title: string;
  onClose: () => void;
  locked?: boolean;
  children: ReactNode;
}

export function Modal({ kicker, title, onClose, locked = false, children }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);

  return <dialog ref={dialog} className="summary-dialog" aria-labelledby={titleId} onClose={onClose}
    onCancel={(event) => { if (locked) event.preventDefault(); }}
    onClick={(event) => { if (event.target === dialog.current && !locked) dialog.current.close(); }}>
    <div className="summary-dialog-body">
      <header className="modal-header">
        <div className="modal-heading">
          <span className="auth-kicker">{kicker}</span>
          <h2 id={titleId}>{title}</h2>
        </div>
        <button type="button" className="modal-close" aria-label="Đóng" title="Đóng" disabled={locked}
          onClick={() => dialog.current?.close()}>
          <Icon name="close" size={18} />
        </button>
      </header>
      {children}
    </div>
  </dialog>;
}
