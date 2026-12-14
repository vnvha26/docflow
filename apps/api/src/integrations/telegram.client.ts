import { Inject, Injectable } from '@nestjs/common';
import { API_CONFIG, ApiConfig } from '../config';

export type SendOutcome =
  | { status: 'SENT'; providerMessageId: string }
  | { status: 'UNKNOWN'; code: string }
  | { status: 'RETRYABLE'; code: string; retryAfterSeconds?: number }
  | { status: 'PERMANENT'; code: string };

export interface TelegramUpdate {
  update_id: number;
  message?: { message_id?: number; text?: string; chat?: { id?: number | string; type?: string } };
}

const PRE_CONNECT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

export function isPreConnectError(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown; errors?: unknown } } | null)?.cause;
  if (!cause || typeof cause !== 'object') return false;
  if (typeof cause.code === 'string') return PRE_CONNECT.has(cause.code);
  if (Array.isArray(cause.errors) && cause.errors.length > 0) {
    return cause.errors.every((entry) => typeof (entry as { code?: unknown } | null)?.code === 'string' && PRE_CONNECT.has((entry as { code: string }).code));
  }
  return false;
}

export function classifyResponse(status: number, body: unknown): SendOutcome {
  const data = (body && typeof body === 'object' ? body : {}) as { ok?: unknown; result?: { message_id?: unknown }; parameters?: { retry_after?: unknown } };
  if (status === 200 && data.ok === true) {
    const id = data.result?.message_id;
    return { status: 'SENT', providerMessageId: id === undefined || id === null ? '' : String(id).slice(0, 128) };
  }
  if (status === 429) {
    const after = Number(data.parameters?.retry_after);
    return { status: 'RETRYABLE', code: 'TELEGRAM_RATE_LIMIT', ...(Number.isFinite(after) && after > 0 ? { retryAfterSeconds: Math.min(after, 3600) } : {}) };
  }
  if (status >= 500) return { status: 'RETRYABLE', code: `TELEGRAM_HTTP_${status}` };
  if (status === 401) return { status: 'PERMANENT', code: 'TELEGRAM_UNAUTHORIZED' };
  if (status === 403) return { status: 'PERMANENT', code: 'TELEGRAM_BLOCKED' };
  if (status === 400) return { status: 'PERMANENT', code: 'TELEGRAM_BAD_REQUEST' };
  if (status === 200) return { status: 'PERMANENT', code: 'TELEGRAM_NOT_OK' };
  return { status: 'PERMANENT', code: `TELEGRAM_HTTP_${status}` };
}

@Injectable()
export class TelegramClient {
  constructor(@Inject(API_CONFIG) private readonly config: ApiConfig) {}

  get enabled(): boolean {
    return this.config.telegram.mode !== 'off' && Boolean(this.config.telegram.botToken);
  }

  private url(method: string): string {
    return `${this.config.telegram.apiBaseUrl}/bot${this.config.telegram.botToken}/${method}`;
  }

  async sendMessage(chatId: string, text: string): Promise<SendOutcome> {
    if (!this.enabled) return { status: 'PERMANENT', code: 'TELEGRAM_DISABLED' };
    const signal = AbortSignal.timeout(this.config.telegram.timeoutMs);
    let response: Response;
    try {
      response = await fetch(this.url('sendMessage'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      });
    } catch (error) {
      if (isPreConnectError(error)) return { status: 'RETRYABLE', code: 'TELEGRAM_UNREACHABLE' };
      return { status: 'UNKNOWN', code: signal.aborted ? 'DELIVERY_TIMEOUT' : 'DELIVERY_INTERRUPTED' };
    }
    let body: unknown = null;
    try { body = await response.json(); } catch {
      if (response.status === 200) return { status: 'UNKNOWN', code: 'DELIVERY_INTERRUPTED' };
    }
    return classifyResponse(response.status, body);
  }

  async getUpdates(offset: number, timeoutSeconds = 0): Promise<TelegramUpdate[]> {
    if (!this.enabled) return [];
    const response = await fetch(this.url('getUpdates'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(this.config.telegram.timeoutMs + timeoutSeconds * 1000),
      body: JSON.stringify({ offset, timeout: timeoutSeconds, allowed_updates: ['message'] }),
    });
    const body = await response.json().catch(() => null) as { ok?: unknown; result?: unknown } | null;
    if (!response.ok || body?.ok !== true || !Array.isArray(body.result)) throw new Error('TELEGRAM_UPDATES_FAILED');
    return body.result as TelegramUpdate[];
  }

  async deleteWebhook(): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const response = await fetch(this.url('deleteWebhook'), { method: 'POST', signal: AbortSignal.timeout(this.config.telegram.timeoutMs) });
      const body = await response.json().catch(() => null) as { ok?: unknown } | null;
      return response.ok && body?.ok === true;
    } catch {
      return false;
    }
  }
}
