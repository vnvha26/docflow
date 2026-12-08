import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { authClient } from '../lib/api';
import type { User } from '../lib/api';
import { usePendingReviews } from '../features/review/ReviewPage';
import { Brand, Icon } from './Brand';
import './AppShell.css';

export function AppShell({ user, children }: { user: User; children: ReactNode }) {
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState('');
  const menu = useRef<HTMLDetailsElement>(null);
  const location = useLocation();
  const pending = usePendingReviews(user);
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
          <NavLink to="/review" aria-label={pending ? `Cần duyệt, ${pending} tài liệu` : 'Cần duyệt'}><Icon name="check" size={17} />Cần duyệt{pending > 0 && <span className="nav-badge">{pending > 99 ? '99+' : pending}</span>}</NavLink>
          <NavLink to="/trash"><Icon name="trash" size={17} />Thùng rác</NavLink>
          <NavLink to="/account" className="nav-account"><Icon name="user" size={17} />Tài khoản</NavLink>
        </nav>
      </div>
      <div className="header-right"><span className="personal-tag"><span /> Không gian cá nhân</span>
        <details ref={menu} className="account-menu">
          <summary aria-label={`Tài khoản ${name}`}><span className="avatar">{initials}</span><span className="menu-name">{name}</span><Icon name="chevron" size={15} /></summary>
          <div className="account-dropdown">
            <div className="account-dropdown-head">
              <p>Đang đăng nhập bằng</p>
              <strong>{user.email}</strong>
            </div>
            <div className="account-dropdown-actions">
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
    <main className="account-main">
      {error && <div className="form-alert account-alert" role="alert"><span aria-hidden="true">!</span><p>{error}</p></div>}
      {children}
    </main>
    <footer className="account-footer"><span>© 2026 DocFlow</span><span>Tài liệu gọn. Cuộc sống nhẹ.</span></footer>
  </div>;
}
