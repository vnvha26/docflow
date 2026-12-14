import { useEffect, useRef } from 'react';
import { Icon } from '../../components/Brand';
import { STATE_FILTERS, TYPE_FILTERS, stateFilterLabels, typeFilterLabels } from '../../lib/documents';
import type { DocumentStateFilter, DocumentTypeFilter } from '../../lib/documents';

interface Option<T extends string> { value: T; label: string }

interface FilterMenuProps<T extends string> {
  name: string;
  icon: 'file' | 'folder' | 'check';
  value: T | undefined;
  options: readonly Option<T>[];
  currentLabel: string;
  onChange: (next: T | undefined) => void;
}

export function FilterMenu<T extends string>({ name, icon, value, options, currentLabel, onChange }: FilterMenuProps<T>) {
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

  function choose(next: T | undefined) {
    if (menu.current) menu.current.open = false;
    onChange(next);
  }

  return <details ref={menu} className="type-filter">
    <summary className={`type-filter-button${value ? ' is-active' : ''}`} aria-label={`${name}: ${currentLabel}`}>
      <Icon name={icon} size={15} /><span>{name}: <strong>{currentLabel}</strong></span><Icon name="chevron" size={15} />
    </summary>
    <div className="type-filter-body" role="menu" aria-label={name}>
      {[{ value: undefined, label: 'Tất cả' }, ...options].map((option) => <button key={option.value ?? 'all'} type="button" role="menuitemradio"
        aria-checked={value === option.value} className="type-filter-option" onClick={() => choose(option.value)}>
        <span>{option.label}</span>
        {value === option.value && <Icon name="check" size={15} />}
      </button>)}
    </div>
  </details>;
}

const FILE_OPTIONS = TYPE_FILTERS.map((type) => ({ value: type, label: typeFilterLabels[type] }));
const STATE_OPTIONS = STATE_FILTERS.map((state) => ({ value: state, label: stateFilterLabels[state] }));

export function TypeFilterMenu({ value, onChange }: { value: DocumentTypeFilter | undefined; onChange: (next: DocumentTypeFilter | undefined) => void }) {
  return <FilterMenu name="Định dạng" icon="file" value={value} options={FILE_OPTIONS} currentLabel={value ? typeFilterLabels[value] : 'Tất cả'} onChange={onChange} />;
}

export function StateFilterMenu({ value, onChange }: { value: DocumentStateFilter | undefined; onChange: (next: DocumentStateFilter | undefined) => void }) {
  return <FilterMenu name="Trạng thái" icon="check" value={value} options={STATE_OPTIONS} currentLabel={value ? stateFilterLabels[value] : 'Tất cả'} onChange={onChange} />;
}
