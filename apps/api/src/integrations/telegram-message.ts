import { formatMoney } from '../extraction/review-fields';

export type NotificationDetail = 'MINIMAL' | 'DETAILED';

export interface ReminderMessage {
  kind: string;
  title: string;
  dueDate: string;
  today: string;
  amount: number | null;
  currency: string | null;
  counterparty: string | null;
  detail: NotificationDetail;
  webOrigin: string;
}

const KIND_LABELS: Record<string, string> = {
  PAYMENT: 'Thanh toán', RENEWAL: 'Gia hạn', CANCELLATION: 'Báo trước / hủy', EXPIRY: 'Hết hạn', WARRANTY: 'Bảo hành', CUSTOM: 'Việc cần làm',
};

const MAX_TITLE = 120;

function dayCount(from: string, to: string): number {
  const parse = (value: string) => { const [y, m, d] = value.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((parse(to) - parse(from)) / 86_400_000);
}

export function displayDay(value: string): string {
  const [year, month, day] = value.split('-');
  return `${day}/${month}/${year}`;
}

export function remainingText(dueDate: string, today: string): string {
  const days = dayCount(today, dueDate);
  if (days < 0) return `quá hạn ${-days} ngày`;
  if (days === 0) return 'đến hạn hôm nay';
  if (days === 1) return 'còn 1 ngày';
  return `còn ${days} ngày`;
}

function clean(value: string, max: number): string {
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function reminderMessage(input: ReminderMessage): string {
  const lines = [
    `Nhắc hạn DocFlow (${remainingText(input.dueDate, input.today)})`,
    `${KIND_LABELS[input.kind] ?? KIND_LABELS.CUSTOM}: ${clean(input.title, MAX_TITLE)}`,
    `Hạn: ${displayDay(input.dueDate)}`,
  ];
  if (input.detail === 'DETAILED') {
    if (input.amount !== null) lines.push(`Số tiền: ${formatMoney(input.amount, input.currency)}`);
    if (input.counterparty) lines.push(`Bên liên quan: ${clean(input.counterparty, 80)}`);
  }
  lines.push(`Xem và đánh dấu hoàn thành: ${input.webOrigin}/tasks`);
  return lines.join('\n');
}

export const LINKED_MESSAGE = 'Đã liên kết DocFlow thành công. Bạn sẽ nhận nhắc hạn tại đây.';
export const EXPIRED_LINK_MESSAGE = 'Liên kết đã hết hạn hoặc không hợp lệ. Hãy tạo liên kết mới trong DocFlow.';
export const GROUP_CHAT_MESSAGE = 'DocFlow chỉ gửi nhắc hạn trong cuộc trò chuyện riêng với bot.';
export const TAKEN_CHAT_MESSAGE = 'Cuộc trò chuyện này đã được liên kết với một tài khoản DocFlow khác.';
export const HELP_MESSAGE = 'Để nhận nhắc hạn, hãy mở Cài đặt tài khoản trong DocFlow và bấm "Liên kết Telegram".';
export const TEST_MESSAGE = 'Tin thử từ DocFlow: kênh Telegram của bạn đang hoạt động.';
