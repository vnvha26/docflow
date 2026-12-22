import { Global, Module } from '@nestjs/common';

export const API_CONFIG = Symbol('API_CONFIG');

export interface MailConfig {
  host: string;
  port: number;
  secure: boolean;
  from: string;
  user?: string;
  pass?: string;
}

export interface StorageConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  createBucket: boolean;
}

export interface Kek { id: string; key: Buffer }

export interface FilesConfig {
  keks: Kek[];
  trashTtlMs: number;
  encryptedQuotaBytes: number;
}

export interface WorkerConfig {
  pollMs: number;
  maintenanceMs: number;
}

export interface OcrConfig {
  baseUrl?: string;
  timeoutMs: number;
  maxPages: number;
}

export interface AiConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  embedModel?: string;
  timeoutMs: number;
  maxInputChars: number;
  maxOutputTokens: number;
  extraBody: Record<string, unknown>;
}

export interface ApiConfig {
  databaseUrl: string;
  jwtSecret: string;
  webOrigin: string;
  port: number;
  production: boolean;
  mail?: MailConfig;
  storage: StorageConfig;
  files: FilesConfig;
  worker: WorkerConfig;
  ai: AiConfig;
  ocr: OcrConfig;
  organize: OrganizeConfig;
  extraction: ExtractionConfig;
  search: SearchConfig;
  qa: QaConfig;
  telegram: TelegramConfig;
}

export type TelegramMode = 'polling' | 'webhook' | 'off';

export interface TelegramConfig {
  botToken?: string;
  botUsername?: string;
  mode: TelegramMode;
  webhookSecret?: string;
  apiBaseUrl: string;
  timeoutMs: number;
}

export interface SearchConfig { semanticMin: number; embedTimeoutMs: number }

export type RerankMode = 'off' | 'llm' | 'api';

export interface RerankConfig {
  mode: RerankMode;
  url: string;
  model: string;
  apiKey?: string;
  candidates: number;
  minScore: number;
  timeoutMs: number;
  concurrency: number;
}

export interface QaConfig {
  maxPerHour: number;
  topChunks: number;
  contextMaxChars: number;
  historyTurns: number;
  semanticMin: number;
  embedTimeoutMs: number;
  streamDraft: boolean;
  rerank: RerankConfig;
}

export interface ExtractionConfig { classifyMin: number }

export interface OrganizeConfig {
  matchMin: number;
  autoMin: number;
  autoMargin: number;
  clusterMin: number;
  shortlist: number;
  waitSeconds: number;
}

function ratio(value: string | undefined, fallback: number, name: string): number {
  const parsed = Number(value?.trim() || fallback);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) throw new Error(`${name} phải là số từ 0 đến 1.`);
  return parsed;
}

export function readSearchConfig(env: NodeJS.ProcessEnv): SearchConfig {
  return {
    semanticMin: ratio(env.SEARCH_SEMANTIC_MIN, 0.35, 'SEARCH_SEMANTIC_MIN'),
    embedTimeoutMs: positiveNumber(env.SEARCH_EMBED_TIMEOUT_MS, 2_500, 'SEARCH_EMBED_TIMEOUT_MS'),
  };
}

function integerIn(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  const parsed = Number(value?.trim() || fallback);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} phải là số nguyên từ ${min} đến ${max}.`);
  return parsed;
}

export function readTelegramConfig(env: NodeJS.ProcessEnv): TelegramConfig {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const requested = env.TELEGRAM_MODE?.trim() || (botToken ? 'polling' : 'off');
  if (!['polling', 'webhook', 'off'].includes(requested)) throw new Error('TELEGRAM_MODE phải là polling, webhook hoặc off.');
  const mode = (botToken ? requested : 'off') as TelegramMode;
  const botUsername = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '') || undefined;
  if (mode !== 'off' && (!botUsername || !/^[A-Za-z0-9_]{5,32}$/.test(botUsername))) {
    throw new Error('TELEGRAM_BOT_USERNAME phải là tên bot hợp lệ (5–32 ký tự chữ, số, gạch dưới).');
  }
  const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim() || undefined;
  if (mode === 'webhook' && (!webhookSecret || webhookSecret.length < 16 || !/^[A-Za-z0-9_-]+$/.test(webhookSecret))) {
    throw new Error('Chế độ webhook cần TELEGRAM_WEBHOOK_SECRET ít nhất 16 ký tự (chữ, số, _ hoặc -).');
  }
  const apiBaseUrl = (env.TELEGRAM_API_BASE_URL?.trim() || 'https://api.telegram.org').replace(/\/+$/, '');
  try {
    const parsed = new URL(apiBaseUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
  } catch {
    throw new Error('TELEGRAM_API_BASE_URL phải là URL HTTP/HTTPS.');
  }
  return {
    ...(mode === 'off' ? {} : { botToken, botUsername }),
    mode,
    ...(mode === 'webhook' ? { webhookSecret } : {}),
    apiBaseUrl,
    timeoutMs: integerIn(env.TELEGRAM_TIMEOUT_MS, 10_000, 1_000, 60_000, 'TELEGRAM_TIMEOUT_MS'),
  };
}

export function readRerankConfig(env: NodeJS.ProcessEnv): RerankConfig {
  const mode = (env.QA_RERANK?.trim() || 'off') as RerankMode;
  if (!['off', 'llm', 'api'].includes(mode)) throw new Error('QA_RERANK phải là off, llm hoặc api.');
  const aiBase = (env.AI_BASE_URL?.trim() || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
  const url = (env.QA_RERANK_URL?.trim() || (mode === 'llm' ? aiBase.replace(/\/v1$/, '') : '')).replace(/\/+$/, '');
  if (mode !== 'off') {
    try {
      if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error();
    } catch {
      throw new Error('QA_RERANK_URL phải là URL HTTP/HTTPS, ví dụ http://127.0.0.1:11434 (llm) hoặc http://127.0.0.1:8081/v1 (api).');
    }
  }
  return {
    mode,
    url,
    model: env.QA_RERANK_MODEL?.trim() || env.AI_MODEL?.trim() || 'qwen3.5:9b',
    ...(env.QA_RERANK_API_KEY?.trim() ? { apiKey: env.QA_RERANK_API_KEY.trim() } : {}),
    candidates: integerIn(env.QA_RERANK_CANDIDATES, 12, 2, 40, 'QA_RERANK_CANDIDATES'),
    minScore: ratio(env.QA_RERANK_MIN, 0.1, 'QA_RERANK_MIN'),
    timeoutMs: integerIn(env.QA_RERANK_TIMEOUT_MS, 10_000, 500, 60_000, 'QA_RERANK_TIMEOUT_MS'),
    concurrency: integerIn(env.QA_RERANK_CONCURRENCY, 4, 1, 16, 'QA_RERANK_CONCURRENCY'),
  };
}

export function readQaConfig(env: NodeJS.ProcessEnv): QaConfig {
  const stream = env.QA_STREAM?.trim().toLowerCase() || 'true';
  if (!['true', 'false'].includes(stream)) throw new Error('QA_STREAM phải là true hoặc false.');
  return {
    maxPerHour: integerIn(env.QA_MAX_PER_HOUR, 40, 1, 10_000, 'QA_MAX_PER_HOUR'),
    topChunks: integerIn(env.QA_TOP_CHUNKS, 8, 1, 20, 'QA_TOP_CHUNKS'),
    contextMaxChars: integerIn(env.QA_CONTEXT_MAX_CHARS, 12_000, 2_000, 60_000, 'QA_CONTEXT_MAX_CHARS'),
    historyTurns: integerIn(env.QA_HISTORY_TURNS, 3, 0, 10, 'QA_HISTORY_TURNS'),
    semanticMin: ratio(env.QA_SEMANTIC_MIN, 0.35, 'QA_SEMANTIC_MIN'),
    embedTimeoutMs: positiveNumber(env.QA_EMBED_TIMEOUT_MS, 5_000, 'QA_EMBED_TIMEOUT_MS'),
    streamDraft: stream === 'true',
    rerank: readRerankConfig(env),
  };
}

export function readOrganizeConfig(env: NodeJS.ProcessEnv): OrganizeConfig {
  const shortlist = Number(env.ORGANIZE_SHORTLIST?.trim() || 5);
  if (!Number.isInteger(shortlist) || shortlist < 1 || shortlist > 10) throw new Error('ORGANIZE_SHORTLIST phải là số nguyên từ 1 đến 10.');
  return {
    matchMin: ratio(env.ORGANIZE_MATCH_MIN, 0.45, 'ORGANIZE_MATCH_MIN'),
    autoMin: ratio(env.ORGANIZE_AUTO_MIN, 0.6, 'ORGANIZE_AUTO_MIN'),
    autoMargin: ratio(env.ORGANIZE_AUTO_MARGIN, 0.06, 'ORGANIZE_AUTO_MARGIN'),
    clusterMin: ratio(env.ORGANIZE_CLUSTER_MIN, 0.5, 'ORGANIZE_CLUSTER_MIN'),
    shortlist,
    waitSeconds: positiveNumber(env.ORGANIZE_WAIT_SECONDS, 120, 'ORGANIZE_WAIT_SECONDS'),
  };
}

export function readExtractionConfig(env: NodeJS.ProcessEnv): ExtractionConfig {
  return { classifyMin: ratio(env.CLASSIFY_MIN_CONFIDENCE, 0.65, 'CLASSIFY_MIN_CONFIDENCE') };
}

const KEK_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function parseKeks(value: string | undefined): Kek[] {
  if (!value?.trim() || /replace-with/.test(value)) throw new Error('FILE_KEKS chưa được cấu hình; chạy npm run setup để tạo khóa mã hóa tệp cục bộ.');
  const keks = value.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const separator = entry.indexOf(':');
    const id = entry.slice(0, separator);
    const key = Buffer.from(entry.slice(separator + 1), 'base64');
    if (separator < 1 || !KEK_ID.test(id) || key.length !== 32 || key.toString('base64') !== entry.slice(separator + 1)) {
      throw new Error('FILE_KEKS phải có dạng id:<32 byte base64>, ngăn cách bằng dấu phẩy.');
    }
    return { id, key };
  });
  if (new Set(keks.map((kek) => kek.id)).size !== keks.length) throw new Error('FILE_KEKS có id bị trùng.');
  return keks;
}

function positiveNumber(value: string | undefined, fallback: number, name: string): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} phải là số dương.`);
  return parsed;
}

const RESERVED_AI_FIELDS = ['model', 'messages', 'input', 'response_format', 'max_tokens', 'stream'];

export function readAiConfig(env: NodeJS.ProcessEnv): AiConfig {
  const production = env.NODE_ENV === 'production';
  const baseUrl = (env.AI_BASE_URL?.trim() || (production ? '' : 'http://127.0.0.1:11434/v1')).replace(/\/+$/, '');
  if (!baseUrl) throw new Error('Production cần cấu hình AI_BASE_URL.');
  try {
    if (!['http:', 'https:'].includes(new URL(baseUrl).protocol)) throw new Error();
  } catch {
    throw new Error('AI_BASE_URL phải là URL HTTP/HTTPS, ví dụ http://127.0.0.1:11434/v1.');
  }
  let extraBody: unknown = { reasoning_effort: 'none' };
  if (env.AI_EXTRA_BODY !== undefined) {
    try { extraBody = JSON.parse(env.AI_EXTRA_BODY || '{}'); } catch { extraBody = null; }
  }
  if (typeof extraBody !== 'object' || extraBody === null || Array.isArray(extraBody)) {
    throw new Error('AI_EXTRA_BODY phải là một đối tượng JSON, ví dụ {"reasoning_effort":"none"}.');
  }
  if (Object.keys(extraBody).some((key) => RESERVED_AI_FIELDS.includes(key))) {
    throw new Error(`AI_EXTRA_BODY không được ghi đè ${RESERVED_AI_FIELDS.join(', ')}.`);
  }
  const integer = (value: string | undefined, fallback: number, name: string) => {
    const parsed = positiveNumber(value, fallback, name);
    if (!Number.isInteger(parsed)) throw new Error(`${name} phải là số nguyên dương.`);
    return parsed;
  };
  return {
    baseUrl,
    ...(env.AI_API_KEY?.trim() ? { apiKey: env.AI_API_KEY.trim() } : {}),
    model: env.AI_MODEL?.trim() || 'qwen3.5:9b',
    ...(env.AI_EMBED_MODEL?.trim() ? { embedModel: env.AI_EMBED_MODEL.trim() } : {}),
    timeoutMs: integer(env.AI_TIMEOUT_MS, 180_000, 'AI_TIMEOUT_MS'),
    maxInputChars: integer(env.AI_MAX_INPUT_CHARS, 36_000, 'AI_MAX_INPUT_CHARS'),
    maxOutputTokens: integer(env.AI_MAX_OUTPUT_TOKENS, 2_048, 'AI_MAX_OUTPUT_TOKENS'),
    extraBody: extraBody as Record<string, unknown>,
  };
}

export function readOcrConfig(env: NodeJS.ProcessEnv): OcrConfig {
  const baseUrl = env.OCR_BASE_URL?.trim().replace(/\/+$/, '');
  if (baseUrl) {
    try {
      if (!['http:', 'https:'].includes(new URL(baseUrl).protocol)) throw new Error();
    } catch {
      throw new Error('OCR_BASE_URL phải là URL HTTP/HTTPS, ví dụ http://127.0.0.1:8118.');
    }
  }
  const timeoutMs = positiveNumber(env.OCR_TIMEOUT_MS, 240_000, 'OCR_TIMEOUT_MS');
  const maxPages = positiveNumber(env.OCR_MAX_PAGES, 50, 'OCR_MAX_PAGES');
  if (!Number.isInteger(timeoutMs) || timeoutMs > 280_000) throw new Error('OCR_TIMEOUT_MS phải là số nguyên dương, tối đa 280000.');
  if (!Number.isInteger(maxPages) || maxPages > 1_000) throw new Error('OCR_MAX_PAGES phải là số nguyên từ 1 đến 1000.');
  return { ...(baseUrl ? { baseUrl } : {}), timeoutMs, maxPages };
}

export function readConfig(env: NodeJS.ProcessEnv): ApiConfig {
  if (!env.DATABASE_URL?.trim()) throw new Error('DATABASE_URL chưa được cấu hình.');
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32 || /replace-this|change-me|your-secret/i.test(env.JWT_SECRET)) {
    throw new Error('JWT_SECRET phải là khóa riêng có ít nhất 32 ký tự; chạy npm run setup để tạo khóa cục bộ.');
  }
  const webOrigin = env.WEB_ORIGIN ?? 'http://127.0.0.1:5173';
  try {
    const parsed = new URL(webOrigin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== webOrigin) throw new Error();
  } catch {
    throw new Error('WEB_ORIGIN phải là một origin HTTP/HTTPS, không có đường dẫn.');
  }
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT không hợp lệ.');
  const production = env.NODE_ENV === 'production';
  if (production && (!env.SMTP_HOST?.trim() || !env.MAIL_FROM?.trim())) {
    throw new Error('Production cần cấu hình SMTP_HOST và MAIL_FROM.');
  }
  if (env.SMTP_SECURE !== undefined && !['true', 'false'].includes(env.SMTP_SECURE)) {
    throw new Error('SMTP_SECURE phải là true hoặc false.');
  }
  const smtpPort = Number(env.SMTP_PORT ?? (production ? 587 : 1025));
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) throw new Error('SMTP_PORT không hợp lệ.');
  if (Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASS)) throw new Error('SMTP_USER và SMTP_PASS phải được cấu hình cùng nhau.');
  const from = env.MAIL_FROM?.trim() || 'DocFlow <no-reply@docflow.local>';
  if (/[\r\n]/.test(from) || !from.includes('@')) throw new Error('MAIL_FROM không hợp lệ.');
  const storage: StorageConfig = {
    endpoint: env.S3_ENDPOINT?.trim() || (production ? undefined : 'http://127.0.0.1:9000'),
    region: env.S3_REGION?.trim() || 'us-east-1',
    bucket: env.S3_BUCKET?.trim() || 'docflow',
    accessKeyId: env.S3_ACCESS_KEY?.trim() || (production ? '' : 'docflow'),
    secretAccessKey: env.S3_SECRET_KEY?.trim() || (production ? '' : 'docflow_local_only'),
    forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
    createBucket: !production,
  };
  if (production && (!storage.accessKeyId || !storage.secretAccessKey || !env.S3_BUCKET?.trim())) {
    throw new Error('Production cần cấu hình S3_BUCKET, S3_ACCESS_KEY và S3_SECRET_KEY.');
  }
  if (storage.endpoint) {
    try { new URL(storage.endpoint); } catch { throw new Error('S3_ENDPOINT phải là URL hợp lệ.'); }
  }
  const files: FilesConfig = {
    keks: parseKeks(env.FILE_KEKS),
    trashTtlMs: positiveNumber(env.TRASH_DAYS, 30, 'TRASH_DAYS') * 86_400_000,
    encryptedQuotaBytes: Math.floor(positiveNumber(env.ENCRYPTED_QUOTA_MB, 1024, 'ENCRYPTED_QUOTA_MB') * 1024 * 1024),
  };
  const worker: WorkerConfig = {
    pollMs: positiveNumber(env.WORKER_POLL_MS, 2_000, 'WORKER_POLL_MS'),
    maintenanceMs: positiveNumber(env.WORKER_MAINTENANCE_MS, 5 * 60_000, 'WORKER_MAINTENANCE_MS'),
  };
  return {
    databaseUrl: env.DATABASE_URL,
    jwtSecret: env.JWT_SECRET,
    webOrigin,
    port,
    production,
    mail: {
      host: env.SMTP_HOST?.trim() || '127.0.0.1', port: smtpPort,
      secure: env.SMTP_SECURE === 'true', from,
      ...(env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : {}),
    },
    storage,
    files,
    worker,
    ai: readAiConfig(env),
    ocr: readOcrConfig(env),
    organize: readOrganizeConfig(env),
    extraction: readExtractionConfig(env),
    search: readSearchConfig(env),
    qa: readQaConfig(env),
    telegram: readTelegramConfig(env),
  };
}

@Global()
@Module({
  providers: [{ provide: API_CONFIG, useFactory: () => readConfig(process.env) }],
  exports: [API_CONFIG],
})
export class SettingsModule {}
