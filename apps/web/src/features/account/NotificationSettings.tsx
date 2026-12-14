import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/Brand';
import { ConfirmDialog } from '../documents/FolderDialogs';
import { ApiError, StaleSessionError } from '../../lib/api';
import type { User } from '../../lib/api';
import { LINK_POLL_MS, countdown, integrationsApi, linkedSince, telegramView } from '../../lib/integrations';
import type { IntegrationsStatus, NotificationDetail, TelegramLink } from '../../lib/integrations';
import '../documents/documents.css';

const failureMessage = (failure: unknown, fallback: string) => failure instanceof ApiError ? failure.message : fallback;

export function NotificationSettings({ user }: { user: User }) {
  const [status, setStatus] = useState<IntegrationsStatus | null>(null);
  const [link, setLink] = useState<TelegramLink | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [now, setNow] = useState(Date.now());
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await integrationsApi.status(user.id);
      if (!alive.current) return;
      setError('');
      setStatus(next);
      if (next.telegram.linked) setLink(null);
    } catch (failure) {
      if (alive.current && !(failure instanceof StaleSessionError)) setError(failureMessage(failure, 'Chưa thể tải cài đặt thông báo.'));
    }
  }, [user.id]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => { alive.current = false; };
  }, [refresh]);

  const view = status ? telegramView(status.telegram, link, now) : null;

  useEffect(() => {
    if (view !== 'waiting') return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    const poll = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, LINK_POLL_MS);
    return () => { window.clearInterval(tick); window.clearInterval(poll); };
  }, [view, refresh]);

  async function run(name: string, work: () => Promise<IntegrationsStatus | void>, done?: string) {
    setBusy(name); setError(''); setMessage('');
    try {
      const next = await work();
      if (next && alive.current) setStatus(next);
      if (done && alive.current) setMessage(done);
    } catch (failure) {
      if (failure instanceof StaleSessionError) return;
      if (alive.current) setError(failureMessage(failure, 'Chưa thể cập nhật. Vui lòng thử lại.'));
    } finally { if (alive.current) setBusy(null); }
  }

  const createLink = () => run('link', async () => {
    const created = await integrationsApi.link(user.id);
    setLink(created); setNow(Date.now());
  });

  async function copy() {
    if (!link) return;
    try { await navigator.clipboard.writeText(link.deepLink); setError(''); setMessage('Đã sao chép liên kết.'); }
    catch { setMessage(''); setError('Trình duyệt không cho sao chép. Hãy bấm "Mở Telegram".'); }
  }

  const telegram = status?.telegram;

  return <section id="notifications" className="profile-card notify-card" aria-labelledby="notify-title">
    <div className="profile-heading"><div><span className="auth-kicker">THÔNG BÁO</span><h2 id="notify-title">Nhắc hạn qua Telegram</h2></div><span className="profile-icon"><Icon name="bell" size={24} /></span></div>
    <p className="session-note">DocFlow gửi lời nhắc trước hạn thanh toán, gia hạn hay hết hạn theo các mốc bạn đặt ở trang Việc cần làm.</p>
    {error && <div className="form-alert" role="alert"><span aria-hidden="true">!</span><p>{error}</p></div>}
    {!status && !error && <p className="notify-loading">Đang tải…</p>}
    {view === 'unavailable' && <p className="notify-state">Kênh Telegram chưa được bật trên máy chủ này.</p>}
    {view === 'unlinked' && <div className="notify-row">
      <p className="notify-state"><span className="notify-dot" />Chưa liên kết. Bấm nút bên cạnh, mở bot <strong>@{telegram?.botUsername}</strong> và chọn <strong>Start</strong>.</p>
      <button type="button" className="button-primary button-compact" disabled={busy !== null} onClick={() => void createLink()}>{busy === 'link' ? 'Đang tạo…' : 'Liên kết Telegram'}</button>
    </div>}
    {view === 'waiting' && link && <div className="notify-waiting">
      <p className="notify-state"><span className="spinner spinner-small" />Đang chờ bạn bấm <strong>Start</strong> trong Telegram… Liên kết hết hạn sau <strong>{countdown(link.expiresAt, now)}</strong>.</p>
      <div className="notify-actions">
        <a className="button-primary button-compact" href={link.deepLink} target="_blank" rel="noopener noreferrer">Mở Telegram để xác nhận</a>
        <button type="button" className="button-secondary" onClick={() => void copy()}>Sao chép liên kết</button>
        <button type="button" className="text-button" onClick={() => setLink(null)}>Hủy</button>
      </div>
      <small>Liên kết chỉ dùng được một lần. Nếu mở trên máy khác, hãy sao chép rồi gửi sang điện thoại.</small>
    </div>}
    {(view === 'on' || view === 'off') && telegram && <div className="notify-linked">
      <div className="notify-row">
        <p className="notify-state">
          <span className={`notify-dot ${view === 'on' ? 'is-on' : 'is-off'}`} />
          {view === 'on' ? 'Đang bật' : 'Đang tạm tắt'} · Telegram {telegram.targetMasked}{telegram.verifiedAt ? ` · liên kết ngày ${linkedSince(telegram.verifiedAt, user.timezone)}` : ''}
        </p>
        <label className="notify-switch">
          <input type="checkbox" role="switch" checked={view === 'on'} disabled={busy !== null}
            onChange={(event) => void run('toggle', () => integrationsApi.setEnabled(user.id, event.target.checked), event.target.checked ? 'Đã bật nhắc qua Telegram.' : 'Đã tạm tắt nhắc qua Telegram.')} />
          <span>Nhận nhắc qua Telegram</span>
        </label>
      </div>
      <fieldset className="notify-detail" disabled={busy !== null}>
        <legend>Nội dung tin nhắn</legend>
        {(['MINIMAL', 'DETAILED'] as NotificationDetail[]).map((value) => <label key={value} className={status?.notificationDetail === value ? 'is-on' : ''}>
          <input type="radio" name="notification-detail" value={value} checked={status?.notificationDetail === value}
            onChange={() => void run('detail', () => integrationsApi.setDetail(user.id, value), 'Đã lưu mức chi tiết tin nhắn.')} />
          <span><strong>{value === 'MINIMAL' ? 'Tối giản' : 'Chi tiết'}</strong>
            <small>{value === 'MINIMAL' ? 'Loại việc, tiêu đề, ngày hạn và số ngày còn lại.' : 'Thêm số tiền và bên liên quan.'}</small></span>
        </label>)}
      </fieldset>
      <div className="notify-actions">
        <button type="button" className="button-secondary" disabled={busy !== null || view !== 'on'} onClick={() => void run('test', async () => { await integrationsApi.test(user.id); }, 'Đã gửi tin thử. Kiểm tra Telegram của bạn.')}>
          {busy === 'test' ? 'Đang gửi…' : 'Gửi tin thử'}
        </button>
        <button type="button" className="text-button notify-unlink" disabled={busy !== null} onClick={() => setConfirming(true)}>Ngắt liên kết…</button>
      </div>
    </div>}
    <div className="profile-bottom"><p role="status">{message && <><Icon name="check" size={16} /><span>{message}</span></>}</p></div>
    {confirming && <ConfirmDialog kicker="NGẮT LIÊN KẾT" title="Ngắt liên kết Telegram?" label="Ngắt liên kết" busyLabel="Đang ngắt liên kết…" cancelLabel="Hủy"
      onSubmit={async () => {
        const next = await integrationsApi.unlink(user.id);
        if (!alive.current) return;
        setError(''); setStatus(next); setMessage('Đã ngắt liên kết Telegram.');
      }} onClose={() => setConfirming(false)}>
      <p className="dialog-note">Các lời nhắc chưa gửi sẽ bị hủy. Lịch sử đã gửi vẫn được giữ. Bạn có thể liên kết lại bất cứ lúc nào.</p>
    </ConfirmDialog>}
  </section>;
}
