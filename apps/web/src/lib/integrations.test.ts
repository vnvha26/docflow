import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countdown, linkedSince, shouldSuggestTelegram, telegramView } from './integrations.ts';
import type { IntegrationsStatus, TelegramStatus } from './integrations.ts';

const base: TelegramStatus = { configured: true, botUsername: 'docflow_bot', linked: false, enabled: false, verifiedAt: null, targetMasked: null, pendingExpiresAt: null };
const NOW = Date.parse('2026-12-14T03:00:00Z');

test('the Telegram card shows unavailable, unlinked, waiting, on or off', () => {
  assert.equal(telegramView({ ...base, configured: false }, null, NOW), 'unavailable');
  assert.equal(telegramView(base, null, NOW), 'unlinked');
  assert.equal(telegramView(base, { deepLink: 'https://t.me/x', expiresAt: '2026-12-14T03:15:00Z' }, NOW), 'waiting');
  assert.equal(telegramView(base, { deepLink: 'https://t.me/x', expiresAt: '2026-12-14T02:59:59Z' }, NOW), 'unlinked', 'an expired link goes back to unlinked');
  assert.equal(telegramView({ ...base, linked: true, enabled: true }, null, NOW), 'on');
  assert.equal(telegramView({ ...base, linked: true, enabled: false }, null, NOW), 'off');
});

test('countdown and linked date are formatted for people', () => {
  assert.equal(countdown('2026-12-14T03:15:00Z', NOW), '15:00');
  assert.equal(countdown('2026-12-14T03:00:09.2Z', NOW), '0:10');
  assert.equal(countdown('2026-12-14T02:00:00Z', NOW), '0:00');
  assert.equal(linkedSince('2026-12-14T18:00:00Z', 'Asia/Ho_Chi_Minh'), '15/12/2026');
  assert.equal(linkedSince(null, 'Asia/Ho_Chi_Minh'), '');
});

test('the tasks page suggests linking only when the server has Telegram and there is something to remind', () => {
  const status = (telegram: Partial<TelegramStatus>): IntegrationsStatus => ({ notificationDetail: 'MINIMAL', telegram: { ...base, ...telegram } });
  assert.equal(shouldSuggestTelegram(status({}), 2), true);
  assert.equal(shouldSuggestTelegram(status({}), 0), false);
  assert.equal(shouldSuggestTelegram(status({ configured: false }), 2), false);
  assert.equal(shouldSuggestTelegram(status({ linked: true }), 2), false);
  assert.equal(shouldSuggestTelegram(null, 2), false);
});
