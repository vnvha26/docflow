import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { authClient } from '../lib/api';
import type { User } from '../lib/api';
import { usePendingReviews } from '../features/review/ReviewPage';
import { ChatWidget } from '../features/qa/ChatWidget';
import { useTaskCount } from '../features/tasks/TasksPage';
import { isTypingTarget } from '../lib/search';
import { Brand, Icon } from './Brand';
import './AppShell.css';

export function AppShell({ user, children }: { user: User; children: ReactNode }) {
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState('');
  const menu = useRef<HTMLDetailsElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const pending = usePendingReviews(user);
  const tasks = useTaskCount(user);
  const name = user.displayName || user.email.split('@')[0];
  const initials = name.trim().split(/\s+/).slice(-2).map((part) => part[0]).join('').toLocaleUpperCase('vi');

  useEffect(() => {
    if (menu.current) menu.current.open = false;
  }, [location.pathname]);

  useEffect(() => {
    function close(event: Event) {
      const details = menu.current;
      if (!details?.open) return;
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !details.contains(event.target as Node)) details.open = false;
    }
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
    };
  }, []);

  useEffect(() => {
    function jump(event: KeyboardEvent) {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || isTypingTarget(event.target)) return;
      if (document.querySelector('dialog[open], [role="dialog"]')) return;
      event.preventDefault();
      if (location.pathname === '/search') document.querySelector<HTMLInputElement>('.search-bar input')?.focus();
      else navigate('/search');
    }
    window.addEventListener('keydown', jump);
    return () => window.removeEventListener('keydown', jump);
  }, [location.pathname, navigate]);

  async function logout() {
    setError(''); setLoggingOut(true);
    try { await authClient.logout(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Chưa thể đăng xuất. Vui lòng thử lại.'); }
    finally { setLoggingOut(false); }
  }

  return <div className="account-shell">
    <header className="account-header">
      <div className="header-left"><Brand />
        <nav className="app-nav" aria-label="Chính">
          <NavLink to="/" end><Icon name="folder" size={17} />Tài liệu</NavLink>
          <NavLink to="/search" className="nav-search" aria-label="Tìm kiếm" title="Tìm kiếm (phím /)"><Icon name="search" size={17} /><span className="nav-label">Tìm kiếm</span></NavLink>
          <NavLink to="/review" aria-label={pending ? `Cần duyệt, ${pending} tài liệu` : 'Cần duyệt'}><Icon name="check" size={17} />Cần duyệt{pending > 0 && <span className="nav-badge">{pending > 99 ? '99+' : pending}</span>}</NavLink>
          <NavLink to="/tasks" className="nav-tasks" aria-label={tasks.total ? `Việc cần làm, ${tasks.total} việc${tasks.overdue ? `, ${tasks.overdue} quá hạn` : ''}` : 'Việc cần làm'} title="Việc cần làm"><Icon name="calendar" size={17} /><span className="nav-label">Việc cần làm</span>{tasks.total > 0 && <span className={`nav-badge${tasks.overdue > 0 ? ' is-alert' : ''}`}>{tasks.total > 99 ? '99+' : tasks.total}</span>}</NavLink>
          <NavLink to="/trash" className="nav-trash" aria-label="Thùng rác"><Icon name="trash" size={17} /><span className="nav-label">Thùng rác</span></NavLink>
        </nav>
      </div>
      <div className="header-right">
        <details ref={menu} className="account-menu">
          <summary aria-label={`Tài khoản ${name}`}><span className="avatar">{initials}</span><span className="menu-name">{name}</span><Icon name="chevron" size={15} /></summary>
          <div className="account-dropdown">
            <div className="account-dropdown-head">
              <p>Đang đăng nhập bằng</p>
              <strong>{user.email}</strong>
            </div>
            <div className="account-dropdown-actions">
              <Link className="account-dropdown-item mobile-only" to="/ask" onClick={() => { if (menu.current) menu.current.open = false; }}>
                <Icon name="chat" size={16} />Hỏi đáp
              </Link>
              <Link className="account-dropdown-item mobile-only" to="/trash" onClick={() => { if (menu.current) menu.current.open = false; }}>
                <Icon name="trash" size={16} />Thùng rác
              </Link>
              <Link className="account-dropdown-item" to="/account" onClick={() => { if (menu.current) menu.current.open = false; }}>
                <Icon name="user" size={16} />Cài đặt tài khoản
              </Link>
              <button type="button" className="account-dropdown-item danger" onClick={() => void logout()} disabled={loggingOut}>
                <Icon name="logout" size={16} />{loggingOut ? 'Đang đăng xuất…' : 'Đăng xuất'}
              </button>
            </div>
          </div>
        </details>
      </div>
    </header>
    <main className={`account-main${location.pathname === '/' ? ' is-bleed' : ''}${location.pathname === '/ask' || location.pathname === '/review' ? '' : ' has-fab'}`}>
      {error && <div className="form-alert account-alert" role="alert"><span aria-hidden="true">!</span><p>{error}</p></div>}
      {children}
    </main>
    <footer className="account-footer"><span>© 2026 DocFlow</span><span>Tài liệu gọn. Cuộc sống nhẹ.</span></footer>
    <ChatWidget user={user} />
  </div>;
}
