import { authClient } from './api.ts';

export type NotificationDetail = 'MINIMAL' | 'DETAILED';

export interface TelegramStatus {
  configured: boolean;
  botUsername: string | null;
  linked: boolean;
  enabled: boolean;
  verifiedAt: string | null;
  targetMasked: string | null;
  pendingExpiresAt: string | null;
}

export interface IntegrationsStatus { telegram: TelegramStatus; notificationDetail: NotificationDetail }
export interface TelegramLink { deepLink: string; expiresAt: string }

export const LINK_POLL_MS = 2_500;

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const integrationsApi = {
  status(userId: string) {
    return authClient.request<IntegrationsStatus>('/integrations', {}, { asUser: userId });
  },
  link(userId: string) {
    return authClient.request<TelegramLink>('/integrations/telegram/link', json('POST'), { asUser: userId });
  },
  setEnabled(userId: string, enabled: boolean) {
    return authClient.request<IntegrationsStatus>('/integrations/telegram', json('PATCH', { enabled }), { asUser: userId });
  },
  unlink(userId: string) {
    return authClient.request<IntegrationsStatus>('/integrations/telegram', json('DELETE'), { asUser: userId });
  },
  test(userId: string) {
    return authClient.request<{ sent: true }>('/integrations/telegram/test', json('POST'), { asUser: userId });
  },
  setDetail(userId: string, notificationDetail: NotificationDetail) {
    return authClient.request<IntegrationsStatus>('/integrations/notification-detail', json('PATCH', { notificationDetail }), { asUser: userId });
  },
};

export type TelegramView = 'unavailable' | 'unlinked' | 'waiting' | 'on' | 'off';

export function telegramView(status: TelegramStatus, link: TelegramLink | null, now = Date.now()): TelegramView {
  if (!status.configured) return 'unavailable';
  if (status.linked) return status.enabled ? 'on' : 'off';
  return link && new Date(link.expiresAt).getTime() > now ? 'waiting' : 'unlinked';
}

export function countdown(expiresAt: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function linkedSince(iso: string | null, timeZone: string): string {
  if (!iso) return '';
  const options: Intl.DateTimeFormatOptions = { day: '2-digit', month: '2-digit', year: 'numeric' };
  let parts: Intl.DateTimeFormatPart[];
  try { parts = new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).formatToParts(new Date(iso)); }
  catch { parts = new Intl.DateTimeFormat('en-GB', options).formatToParts(new Date(iso)); }
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('day')}/${get('month')}/${get('year')}`;
}

export function shouldSuggestTelegram(status: IntegrationsStatus | null, upcoming: number): boolean {
  return Boolean(status && status.telegram.configured && !status.telegram.linked && upcoming > 0);
}
