import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/Brand';

export interface MenuAction { label: string; onSelect: () => void; disabled?: boolean; hint?: string; danger?: boolean }

export function ActionMenu({ label, actions }: { label: string; actions: MenuAction[] }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [flipUp, setFlipUp] = useState(false);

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
    if (!details?.open) return;
    for (const other of window.document.querySelectorAll<HTMLDetailsElement>('details.document-menu[open]')) {
      if (other !== details) other.open = false;
    }
    const rect = details.getBoundingClientRect();
    setFlipUp(window.innerHeight - rect.bottom < 220 && rect.top > 220);
  }

  return <details ref={menu} className="document-menu folder-menu" onToggle={toggled}>
    <summary aria-label={label} title={label}><Icon name="more" size={18} /></summary>
    <div className={`document-menu-body${flipUp ? ' flip-up' : ''}`}>
      {actions.map((action) => <button key={action.label} type="button" className={`text-button menu-item${action.danger ? ' danger' : ''}`} disabled={action.disabled} title={action.hint}
        onClick={() => { if (menu.current) menu.current.open = false; action.onSelect(); }}>{action.label}</button>)}
    </div>
  </details>;
}
