import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const databaseUrl = process.env.DOCS_TEST_DATABASE_URL;
const root = fileURLToPath(new URL('../', import.meta.url));
const origin = 'http://localhost:5173';
const s3 = {
  endpoint: process.env.DOCS_TEST_S3_ENDPOINT ?? 'http://127.0.0.1:9000',
  accessKeyId: process.env.DOCS_TEST_S3_ACCESS_KEY ?? 'docflow',
  secretAccessKey: process.env.DOCS_TEST_S3_SECRET_KEY ?? 'docflow_local_only',
  bucket: process.env.DOCS_TEST_S3_BUCKET ?? 'docflow-it',
};
const prefix = `docs-it-${randomUUID()}-`;
const password = 'Documents integration password 2026!';
const kekId = 'it';
const MiB = 1024 * 1024;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
let db;
let storage;
let S3;
let server;
let baseUrl;
const users = {};

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const docx = () => zip([
  { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
  { name: 'word/document.xml', data: Buffer.from(`<w:document>${randomUUID()}</w:document>`) },
]);
const brokenDocx = () => zip([
  { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
  { name: 'word/document.xml', data: Buffer.from(`<w:document><w:p>${randomUUID()}`) },
]);
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const docxWith = (paragraphs) => zip([
  { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
  { name: '_rels/.rels', data: Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
  { name: 'word/document.xml', data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W}"><w:body>${paragraphs.map((paragraph) => `<w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`, 'utf8') },
]);

function textPdf(pages) {
  const objects = [];
  const add = (body) => objects.push(body);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pagesId = 1 + pages.length * 2 + 2;
  const kids = [];
  for (const lines of pages) {
    const ops = lines.length ? `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((line) => `(${line}) Tj T*`).join(' ')} ET` : '';
    add(`<< /Length ${Buffer.byteLength(ops, 'latin1')} >>\nstream\n${ops}\nendstream`);
    const content = objects.length;
    add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${content} 0 R /Resources << /Font << /F1 1 0 R >> >> >>`);
    kids.push(objects.length);
  }
  add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  const catalog = objects.length;
  add(`<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const pdf = (bytes = 2048) => Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(bytes), Buffer.from('\n%%EOF\n')]);
const png = () => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'), Buffer.from('0000000d49444154789c6360f8cf000000030101005a1d2fd20000000049454e44ae426082', 'hex')]);
const jpeg = () => Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.alloc(64, 0x20), Buffer.from('ffd9', 'hex')]);
const text = (body = `Hợp đồng thuê nhà — tiền cọc 16.000.000 VNĐ. ${randomUUID()}\n`) => Buffer.from(body, 'utf8');

function assertPrivate(body) {
  if (body === null || typeof body !== 'object') return;
  for (const [key, value] of Object.entries(body)) {
    assert.doesNotMatch(key, /storageKey|encryptionKeyRef|sha256|passwordHash|dek/i, `field ${key} must not be returned`);
    assertPrivate(value);
  }
}

async function unusedPort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const keks = { [kekId]: Buffer.alloc(32, 5).toString('base64'), it2: Buffer.alloc(32, 6).toString('base64') };
let fileKeks = `${kekId}:${keks[kekId]}`;
let worker;
let aiServer;
let telegramServer;
let telegramUrl = 'http://127.0.0.1:9';
const telegram = { sent: [], updates: [], hang: new Set(), seen: 0 };
const TELEGRAM_TOKEN = '424242:integration-test-token';
let aiUrl = 'http://127.0.0.1:9/v1';
const aiRequests = [];

function topic(value) {
  const lower = value.toLowerCase();
  if (lower.includes('giải tích') || lower.includes('giai-tich')) return [1, 0, 0, 0];
  if (lower.includes('đà lạt') || lower.includes('da-lat')) return [0, 1, 0, 0];
  if (lower.includes('ký quỹ') || lower.includes('bảo chứng')) return [0, 0, 1, 0];
  return [0, 0, 0, 1];
}

async function startFakeAi() {
  aiServer = createHttpServer((incoming, response) => {
    let raw = '';
    incoming.on('data', (chunk) => { raw += chunk; });
    incoming.on('end', () => {
      const body = JSON.parse(raw || '{}');
      aiRequests.push(body);
      if (incoming.url.endsWith('/embeddings')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model: 'fake-embed', data: body.input.map((input, index) => ({ index, embedding: topic(input) })) }));
        return;
      }
      const system = body.messages?.[0]?.content ?? '';
      const user = JSON.stringify(body.messages?.slice(1) ?? []);
      if (system.includes('chọn thư mục phù hợp nhất') || system.includes('đặt tên tiếng Việt ngắn')) {
        const answer = system.includes('chọn thư mục phù hợp nhất')
          ? { choice: 'F1', sure: !user.split('Các thư mục')[0].includes('chua-chac'), reason: 'Cùng môn Giải tích 2.' }
          : { name: 'Chuyến đi Đà Lạt', parent: 'ROOT' };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model: 'fake-ai', choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }], usage: {} }));
        return;
      }
      if (system.includes('viết lại câu hỏi cuối cùng')) {
        const answer = { standaloneQuery: 'Khoản ký quỹ trong phụ lục hợp đồng được hoàn lại khi nào?' };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model: 'fake-ai', choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }], usage: {} }));
        return;
      }
      if (system.includes('trả lời câu hỏi của người dùng CHỈ dựa trên')) {
        const input = String(body.messages?.[1]?.content ?? '');
        const question = input.match(/Câu hỏi: (.*)/)?.[1] ?? '';
        const blocks = [...input.matchAll(/\[(S\d+)\] Tài liệu[^\n]*\n([\s\S]*?)(?=\n\n\[S\d+\]|\n<\/document>|$)/g)];
        const deposit = blocks.find((block) => block[2].includes('ký quỹ'));
        const answer = question.includes('thủ đô') || !deposit
          ? { found: false, answer: '', citations: [] }
          : question.includes('hoàn lại')
            ? { found: true, answer: `Khoản ký quỹ được hoàn lại khi trả mặt bằng [${deposit[1]}].`, citations: [{ source: deposit[1], quote: 'được hoàn lại khi trả mặt bằng' }] }
            : { found: true, answer: `Khoản ký quỹ là 20.000.000 VNĐ [${deposit[1]}].`, citations: [{ source: deposit[1], quote: 'khoản ký quỹ 20.000.000 VNĐ' }] };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model: 'fake-ai', choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }], usage: {} }));
        return;
      }
      if (system.includes('Trích các trường sau')) {
        const pick = (value, quote) => ({ value, quote });
        const none = pick(null, null);
        const answer = system.includes('Hóa đơn tiện ích')
          ? { confidence: 0.88, fields: {
            utilityKind: pick('ELECTRICITY', 'HÓA ĐƠN TIỀN ĐIỆN'), providerName: pick('EVN Hà Nội', 'EVN Hà Nội'), customerCode: none,
            billingPeriod: pick('10/2026', 'tháng 10/2026'), issueDate: none, dueDate: pick('2026-11-15', 'Hạn thanh toán: 15/11/2026'),
            totalAmount: pick(523000, 'tổng tiền thanh toán:  523.000 VNĐ'), currency: none, paymentStatus: none,
          } }
          : system.includes('Hợp đồng thuê nhà')
            ? { confidence: 0.9, fields: {
              landlordName: pick('Bà Lan', 'Bên cho thuê: Bà Lan'), tenantName: none, propertyAddress: none,
              startDate: pick('2026-01-15', 'từ 15/01/2026'), endDate: pick('2027-01-14', 'đến 14/01/2027'),
              monthlyRent: pick(8000000, 'Giá thuê: 8.000.000 đồng/tháng'), depositAmount: none, currency: none,
              paymentDayOfMonth: pick(5, 'ngày 5 hằng tháng'), paymentCycleMonths: none, noticePeriodDays: pick(30, 'báo trước 30 ngày'),
            } }
            : { confidence: 0.1, fields: {} };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model: 'fake-ai', choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }], usage: {} }));
        return;
      }
      if (system.includes('Xác định loại nghiệp vụ')) {
        const answer = user.includes('HÓA ĐƠN TIỀN ĐIỆN C')
          ? { typeCode: 'UTILITY_BILL', confidence: 0.93, reason: 'Hóa đơn tiền điện có hạn thanh toán.' }
          : user.includes('HỢP ĐỒNG THUÊ NHÀ C5')
            ? { typeCode: 'RENTAL_CONTRACT', confidence: 0.9, reason: 'Hợp đồng thuê nhà.' }
          : user.includes('C2-CHUA-CHAC')
            ? { typeCode: 'RENTAL_CONTRACT', confidence: 0.4, reason: 'Có thể là hợp đồng.' }
            : { typeCode: 'OTHER', confidence: 0.9, reason: 'Không phải loại nào trong danh sách.' };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model: 'fake-ai', choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }], usage: {} }));
        return;
      }
      const photo = JSON.stringify(body.messages ?? []).includes('"image_url"');
      const content = JSON.stringify(photo
        ? { summary: 'Ảnh giả: hai người trên bãi biển.', setting: 'outdoor', place: 'bãi biển', peopleCount: 2, people: 'hai người lớn', weather: 'sunny', timeOfDay: 'day', mainObjects: ['biển'], tags: ['biển'] }
        : { summary: 'Tóm tắt giả của tài liệu.', keyPoints: ['Ý chính thứ nhất'] });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ model: 'fake-ai', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: {} }));
    });
  });
  await new Promise((done) => aiServer.listen(0, '127.0.0.1', done));
  aiUrl = `http://127.0.0.1:${aiServer.address().port}/v1`;
}

async function startFakeTelegram() {
  telegramServer = createHttpServer((incoming, response) => {
    let raw = '';
    incoming.on('data', (chunk) => { raw += chunk; });
    incoming.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const method = incoming.url.split('/').pop();
      const reply = (status, payload) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(payload)); };
      if (!incoming.url.startsWith(`/bot${TELEGRAM_TOKEN}/`)) return reply(401, { ok: false });
      if (method === 'getUpdates') {
        const pending = telegram.updates.filter((update) => update.update_id >= (body.offset ?? 0));
        telegram.updates = pending;
        return reply(200, { ok: true, result: pending });
      }
      if (method === 'deleteWebhook') return reply(200, { ok: true, result: true });
      if (method === 'sendMessage') {
        telegram.sent.push({ chatId: String(body.chat_id), text: body.text });
        if (telegram.hang.has(String(body.chat_id))) return;
        return reply(200, { ok: true, result: { message_id: telegram.sent.length } });
      }
      reply(404, { ok: false });
    });
  });
  await new Promise((done) => telegramServer.listen(0, '127.0.0.1', done));
  telegramUrl = `http://127.0.0.1:${telegramServer.address().port}`;
}

const childEnv = (port) => ({
  ...process.env, NODE_ENV: 'test', DATABASE_URL: databaseUrl, ...(port ? { PORT: String(port) } : {}), WEB_ORIGIN: origin,
  JWT_SECRET: 'docflow-documents-integration-secret-32-chars', FILE_KEKS: fileKeks,
  S3_ENDPOINT: s3.endpoint, S3_ACCESS_KEY: s3.accessKeyId, S3_SECRET_KEY: s3.secretAccessKey, S3_BUCKET: s3.bucket,
  ENCRYPTED_QUOTA_MB: '64', WORKER_POLL_MS: '100', WORKER_MAINTENANCE_MS: '400', OCR_BASE_URL: '', AI_BASE_URL: aiUrl, AI_API_KEY: '', AI_EMBED_MODEL: 'fake-embed', ORGANIZE_WAIT_SECONDS: '3',
  TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN, TELEGRAM_BOT_USERNAME: 'docflow_it_bot', TELEGRAM_MODE: 'polling', TELEGRAM_API_BASE_URL: telegramUrl, TELEGRAM_TIMEOUT_MS: '2000',
});

function startWorker() {
  worker = spawn(process.execPath, ['apps/api/dist/worker.js'], { cwd: root, env: childEnv(null), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', (chunk) => { log = (log + chunk).slice(-4_000); });
  worker.once('exit', (code, signal) => {
    if (signal !== 'SIGTERM' && code !== 0) console.error(`Worker exited unexpectedly (${code ?? signal}).\n${log}`);
  });
}

const workerAlive = () => Boolean(worker) && worker.exitCode === null && worker.signalCode === null;

async function stopWorker() {
  if (workerAlive()) {
    const stopped = once(worker, 'exit');
    worker.kill('SIGTERM');
    const timer = setTimeout(() => worker.kill('SIGKILL'), 3_000);
    await stopped.finally(() => clearTimeout(timer));
  }
}

async function eventually(check, message, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }
  assert.fail(message);
}

async function startApi() {
  const port = await unusedPort();
  baseUrl = `http://127.0.0.1:${port}`;
  let log = '';
  server = spawn(process.execPath, ['apps/api/dist/main.js'], {
    cwd: root,
    env: childEnv(port),
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  for (const stream of [server.stdout, server.stderr]) stream.on('data', (chunk) => { log = (log + chunk).slice(-8_000); });
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) break;
    try { if ((await fetch(`${baseUrl}/api/health`)).ok) return; } catch {}
    await delay(100);
  }
  assert.fail(`API did not start. Build apps/api first.\n${log}`);
}

async function stopApi() {
  if (server && server.exitCode === null && server.signalCode === null) {
    const stopped = once(server, 'exit');
    server.kill('SIGTERM');
    const timer = setTimeout(() => server.kill('SIGKILL'), 3_000);
    await stopped.finally(() => clearTimeout(timer));
  }
}

async function request(path, { method = 'GET', token, body, form, requestOrigin = origin } = {}) {
  const headers = {};
  if (requestOrigin) headers.origin = requestOrigin;
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(30_000),
  });
  const raw = Buffer.from(await response.arrayBuffer());
  let json = null;
  if (raw.length && (response.headers.get('content-type') ?? '').includes('json')) json = JSON.parse(raw.toString('utf8'));
  return { status: response.status, body: json, raw, headers: response.headers };
}

function upload(user, files, { title, requestOrigin, fields = {} } = {}) {
  const form = new FormData();
  for (const { name, data, type = 'application/octet-stream' } of [files].flat()) form.append('file', new Blob([data], { type }), name);
  if (title !== undefined) form.append('title', title);
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return request('/api/documents', { method: 'POST', token: user?.token, form, requestOrigin });
}

async function ballast(user, bytes) {
  const document = await db.document.create({ data: { userId: user.id, title: `Chiếm chỗ ${randomUUID()}`, source: 'WEB_UPLOAD' } });
  const version = await db.documentVersion.create({ data: {
    userId: user.id, documentId: document.id, number: 1, sha256: createHash('sha256').update(randomUUID()).digest('hex'), byteSize: BigInt(bytes),
    mimeType: 'text/plain', originalFilename: 'chiem-cho.txt', source: 'WEB_UPLOAD', parseState: 'UNSUPPORTED', parseErrorCode: 'FILE_DAMAGED', parserVersion: 'p2',
  } });
  const copy = await db.fileCopy.create({ data: {
    userId: user.id, documentId: document.id, versionId: version.id, kind: 'ENCRYPTED_COPY', state: 'AVAILABLE', storageKey: `encrypted/${user.id}/${randomUUID()}`,
    contentType: 'application/octet-stream', byteSize: BigInt(bytes), sha256: createHash('sha256').update('ballast').digest('hex'), encryptionKeyRef: 'w1.it.x',
  } });
  return async () => {
    await db.fileCopy.delete({ where: { id: copy.id } });
    await db.document.delete({ where: { id: document.id } });
  };
}

async function createUser(tag) {
  const argon2 = await import('argon2');
  const email = `${prefix}${tag}@example.test`;
  const user = await db.user.create({
    data: { email, passwordHash: await argon2.hash(password, { type: argon2.argon2id }), emailVerifiedAt: new Date() },
  });
  const login = await request('/api/auth/login', { method: 'POST', body: { email, password } });
  assert.equal(login.status, 200);
  return { id: user.id, email, token: login.body.accessToken };
}

const copiesOf = (documentId) => db.fileCopy.findMany({ where: { documentId }, orderBy: { createdAt: 'asc' } });
const documentCount = (user) => db.document.count({ where: { userId: user.id } });

async function object(key) {
  const result = await storage.send(new S3.GetObjectCommand({ Bucket: s3.bucket, Key: key }));
  return Buffer.from(await result.Body.transformToByteArray());
}

async function objectExists(key) {
  try { await storage.send(new S3.HeadObjectCommand({ Bucket: s3.bucket, Key: key })); return true; }
  catch (error) { if (error.$metadata?.httpStatusCode === 404) return false; throw error; }
}

async function parsed(user, documentId, timeout = 20_000) {
  let document;
  await eventually(async () => {
    document = (await request(`/api/documents/${documentId}`, { token: user.token })).body;
    return !['PENDING', 'PROCESSING'].includes(document.status);
  }, 'the worker should finish parsing', timeout);
  return document;
}

const copyDeleted = (id) => async () => (await db.fileCopy.findUniqueOrThrow({ where: { id } })).state === 'DELETED';
const compiled = (path) => import(new URL(`../apps/api/dist/${path}`, import.meta.url).href);

describe('documents over HTTP with PostgreSQL and S3 storage', {
  skip: databaseUrl ? false : 'Set DOCS_TEST_DATABASE_URL to a migrated disposable database, start MinIO (docker compose up -d minio) and build apps/api.',
  concurrency: false,
}, () => {
  before(async () => {
    const { PrismaClient } = await import('@prisma/client');
    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await db.$connect();
    await db.fileCopy.count();
    S3 = await import('@aws-sdk/client-s3');
    storage = new S3.S3Client({
      region: 'us-east-1', endpoint: s3.endpoint, forcePathStyle: true,
      credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
    await startFakeAi();
    await startFakeTelegram();
    await startApi();
    startWorker();
    users.a = await createUser('a');
    users.b = await createUser('b');
    users.c = await createUser('c');
    users.d = await createUser('d');
    users.e = await createUser('e');
    users.f = await createUser('f');
    users.g = await createUser('g');
  });

  after(async () => {
    await stopWorker();
    await stopApi();
    aiServer?.closeAllConnections();
    aiServer?.close();
    telegramServer?.closeAllConnections();
    telegramServer?.close();
    if (!db) return;
    try {
      const ids = (await db.user.findMany({ where: { email: { startsWith: prefix } }, select: { id: true } })).map((user) => user.id);
      const copies = await db.fileCopy.findMany({ where: { userId: { in: ids } }, select: { storageKey: true } });
      for (const { storageKey } of copies) {
        await storage.send(new S3.DeleteObjectCommand({ Bucket: s3.bucket, Key: storageKey })).catch(() => undefined);
      }
      await db.fileCopy.deleteMany({ where: { userId: { in: ids } } });
      await db.user.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await db.$disconnect();
      storage?.destroy();
    }
  });

  test('uploads require a session and the web origin', async () => {
    assert.equal((await upload(null, { name: 'a.txt', data: text() })).status, 401);
    assert.equal((await upload(users.a, { name: 'a.txt', data: text() }, { requestOrigin: 'https://evil.example' })).status, 403);
    assert.equal(await documentCount(users.a), 0);
  });

  test('an upload is kept as one encrypted original, never in plaintext, and the worker reads its text', async (t) => {
    await stopWorker();
    t.after(() => { if (!workerAlive()) startWorker(); });
    const content = text();
    const result = await upload(users.a, { name: 'Ghi chú thuê nhà.txt', data: content, type: 'text/plain' });
    assert.equal(result.status, 201);
    assertPrivate(result.body);
    const document = result.body.document;
    assert.equal(result.body.duplicate, false);
    assert.equal(document.title, 'Ghi chú thuê nhà');
    assert.deepEqual(document.file, { name: 'Ghi chú thuê nhà.txt', mimeType: 'text/plain', byteSize: content.length });
    assert.equal(document.privacyLevel, undefined, 'there are no storage levels');
    assert.equal(document.status, 'PENDING');
    assert.equal(document.originalAvailable, true);
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: document.id } });
    assert.equal(version.sha256, sha256(content));
    const [copy, ...others] = await copiesOf(document.id);
    assert.equal(others.length, 0);
    assert.equal(copy.kind, 'ENCRYPTED_COPY');
    assert.equal(copy.state, 'AVAILABLE');
    assert.match(copy.storageKey, new RegExp(`^encrypted/${users.a.id}/[0-9a-f-]{36}$`));
    assert.match(copy.encryptionKeyRef, new RegExp(`^w1\\.${kekId}\\.`));
    assert.equal(copy.expiresAt, null, 'originals do not expire');
    const stored = await object(copy.storageKey);
    assert.equal(stored.length, Number(copy.byteSize));
    assert.equal(sha256(stored), copy.sha256);
    assert.equal(stored.subarray(0, 4).toString(), 'DFE1');
    assert.equal(stored.includes(content.subarray(0, 24)), false, 'no plaintext in object storage');
    assert.equal((await request(`/api/documents/${document.id}/original`, { token: users.a.token })).status, 200);
    const detail = await request(`/api/documents/${document.id}`, { token: users.a.token });
    assert.deepEqual(detail.body, document);
    startWorker();
    const done = await parsed(users.a, document.id);
    assert.equal(done.status, 'SUCCEEDED');
    assert.equal(done.problem, null);
    const chunks = await db.documentChunk.findMany({ where: { documentId: document.id }, orderBy: { ordinal: 'asc' } });
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].content, content.toString('utf8').trim());
    const after = await db.documentVersion.findUniqueOrThrow({ where: { id: version.id } });
    assert.equal(after.parserVersion, 'p2');
    assert.equal(after.charCount, chunks[0].content.length);
    assert.equal((await copiesOf(document.id))[0].state, 'AVAILABLE', 'the original stays after its text is read');
    assert.equal(await objectExists(copy.storageKey), true);
  });

  test('identical content is deduplicated per user, including concurrent uploads', async () => {
    const content = text();
    const first = await upload(users.a, { name: 'one.txt', data: content });
    assert.equal(first.status, 201);
    const again = await upload(users.a, { name: 'renamed copy.txt', data: content });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.document.id, first.body.document.id);
    assert.equal(again.body.document.file.name, 'one.txt');
    const fresh = text();
    const race = await Promise.all([upload(users.a, { name: 'race.txt', data: fresh }), upload(users.a, { name: 'race.txt', data: fresh })]);
    assert.deepEqual(race.map((result) => result.status).sort(), [200, 201]);
    assert.equal(race[0].body.document.id, race[1].body.document.id);
    assert.equal(await db.documentVersion.count({ where: { userId: users.a.id, sha256: sha256(fresh) } }), 1);
    assert.equal(await db.fileCopy.count({ where: { documentId: race[0].body.document.id } }), 1);
    const other = await upload(users.b, { name: 'one.txt', data: content });
    assert.equal(other.status, 201, 'another user gets their own document');
    assert.notEqual(other.body.document.id, first.body.document.id);
  });

  test('an identical upload still storing its blob is waited for, never reported as saved before it is', async () => {
    const user = await createUser('in-flight');
    const inFlight = async (content, createdAt = new Date()) => {
      const document = await db.document.create({ data: { userId: user.id, title: `Đang tải ${randomUUID()}`, source: 'WEB_UPLOAD' } });
      const version = await db.documentVersion.create({ data: { userId: user.id, documentId: document.id, number: 1, sha256: sha256(content), byteSize: BigInt(content.length), mimeType: 'text/plain', originalFilename: 'dang-tai.txt', source: 'WEB_UPLOAD' } });
      const copy = await db.fileCopy.create({ data: { userId: user.id, documentId: document.id, versionId: version.id, kind: 'ENCRYPTED_COPY', state: 'UPLOADING', storageKey: `encrypted/${user.id}/${randomUUID()}`, contentType: 'application/octet-stream', byteSize: 7n, encryptionKeyRef: 'w1.it.x', createdAt } });
      return { document, version, copy };
    };
    const track = (promise) => { const state = { done: false }; promise.finally(() => { state.done = true; }); return state; };

    const stored = text();
    const first = await inFlight(stored);
    const waiting = upload(user, { name: 'lan-hai.txt', data: stored });
    const progress = track(waiting);
    await delay(600);
    assert.equal(progress.done, false, 'must not answer while the first upload is unfinished');
    await db.fileCopy.update({ where: { id: first.copy.id }, data: { state: 'AVAILABLE', sha256: sha256('ciphertext') } });
    const duplicate = await waiting;
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(duplicate.body.document.id, first.document.id);

    const lost = text();
    const failed = await inFlight(lost);
    const retry = upload(user, { name: 'lan-hai.txt', data: lost });
    await delay(600);
    await db.fileCopy.delete({ where: { id: failed.copy.id } });
    await db.documentVersion.delete({ where: { id: failed.version.id } });
    await db.document.delete({ where: { id: failed.document.id } });
    const saved = await retry;
    assert.equal(saved.status, 201);
    assert.notEqual(saved.body.document.id, failed.document.id);
    const [copy] = await copiesOf(saved.body.document.id);
    assert.equal(copy.state, 'AVAILABLE');
    assert.equal(await objectExists(copy.storageKey), true, 'the file really is stored');

    const crashed = text();
    const stale = await inFlight(crashed, new Date(Date.now() - 10 * 60_000));
    const started = Date.now();
    const fresh = await upload(user, { name: 'thu-lai.txt', data: crashed });
    assert.equal(fresh.status, 201);
    assert.notEqual(fresh.body.document.id, stale.document.id);
    assert.ok(Date.now() - started < 5_000, 'no waiting on an abandoned upload');
  });

  test('B4: PDF, DOCX and TXT are read by the worker; the text is kept and the original stays', async () => {
    const reader = await createUser('parse-2');
    const pdfDoc = (await upload(reader, { name: 'thue-nha.pdf', data: textPdf([['Hop dong thue nha so 12', 'Tien coc 16.000.000 VND'], ['Thoi han 12 thang']]) })).body.document;
    const docxDoc = (await upload(reader, { name: 'bao-hanh.docx', data: docxWith(['Phiếu bảo hành', 'Bảo hành 12 tháng kể từ ngày giao hàng.']) })).body.document;
    const originalDoc = (await upload(reader, { name: 'goc.txt', data: text() })).body.document;

    assert.equal((await parsed(reader, pdfDoc.id)).status, 'SUCCEEDED');
    const pdfVersion = await db.documentVersion.findFirstOrThrow({ where: { documentId: pdfDoc.id } });
    assert.equal(pdfVersion.pageCount, 2);
    const pdfChunks = await db.documentChunk.findMany({ where: { documentId: pdfDoc.id }, orderBy: { ordinal: 'asc' } });
    assert.match(pdfChunks.map((chunk) => chunk.content).join(' '), /Tien coc 16\.000\.000 VND[\s\S]*Thoi han 12 thang/);
    assert.equal(pdfChunks[0].pageFrom, 1);
    assert.equal(pdfChunks.at(-1).pageTo, 2);
    const [pdfCopy] = await copiesOf(pdfDoc.id);
    assert.deepEqual([pdfCopy.kind, pdfCopy.state], ['ENCRYPTED_COPY', 'AVAILABLE']);

    assert.equal((await parsed(reader, docxDoc.id)).status, 'SUCCEEDED');
    const docxText = (await db.documentChunk.findMany({ where: { documentId: docxDoc.id } })).map((chunk) => chunk.content).join(' ');
    assert.match(docxText, /Phiếu bảo hành\s+Bảo hành 12 tháng kể từ ngày giao hàng\./);

    assert.equal((await parsed(reader, originalDoc.id)).status, 'SUCCEEDED');
    assert.ok(await db.documentChunk.count({ where: { documentId: originalDoc.id } }) > 0);
    const [original] = await copiesOf(originalDoc.id);
    assert.equal(original.kind, 'ENCRYPTED_COPY');
    assert.equal(original.state, 'AVAILABLE');
    assert.equal((await request(`/api/documents/${originalDoc.id}/original`, { token: reader.token })).status, 200);
    assert.equal(await db.aIJob.count({ where: { documentId: { in: [pdfDoc.id, docxDoc.id, originalDoc.id] }, kind: 'PARSE', status: { not: 'SUCCEEDED' } } }), 0);
  });

  test('B4: short notes and one-line PDFs are text, and emoji on a chunk boundary are stored intact', async () => {
    const user = await createUser('parse-short');
    const emoji = String.fromCodePoint(0x1F600);
    const cases = [
      ['hen.txt', Buffer.from('Hẹn trả cọc 30/11.', 'utf8'), 'Hẹn trả cọc 30/11.'],
      ['mot-dong.pdf', textPdf([['Hen tra coc 30/11']]), 'Hen tra coc 30/11'],
      ['emoji.txt', Buffer.from(`${'a'.repeat(1_199)}${emoji}${'b'.repeat(600)}`, 'utf8'), `${'a'.repeat(1_199)}${emoji}`],
    ];
    for (const [name, data, expected] of cases) {
      const doc = (await upload(user, { name, data })).body.document;
      const done = await parsed(user, doc.id);
      assert.equal(done.status, 'SUCCEEDED', `${name}: ${done.problem}`);
      const chunks = await db.documentChunk.findMany({ where: { documentId: doc.id }, orderBy: { ordinal: 'asc' } });
      assert.ok(chunks.length > 0, name);
      assert.ok(chunks.map((chunk) => chunk.content).join('').includes(expected.trim()), name);
    }
  });

  test('B4: scans, legacy Vietnamese fonts and damaged files are kept with a reason instead of failing silently', async () => {
    const user = await createUser('parse-bad');
    const tcvn3 = 'Hîp ®ång thuª nhµ sè 12, tiÒn cäc. '.repeat(12);
    const cases = [
      ['scan.pdf', textPdf([[]]), 'NO_TEXT_LAYER'],
      ['tcvn3.txt', Buffer.from(tcvn3, 'utf8'), 'LEGACY_VIETNAMESE_FONT'],
      ['hong.pdf', pdf(4096), 'FILE_DAMAGED'],
    ];
    for (const [name, data, code] of cases) {
      const doc = (await upload(user, { name, data })).body.document;
      const done = await parsed(user, doc.id);
      assert.equal(done.status, 'UNSUPPORTED', name);
      assert.equal(done.problem, code, name);
      assert.equal(await db.documentChunk.count({ where: { documentId: doc.id } }), 0);
      const [copy] = await copiesOf(doc.id);
      assert.deepEqual([copy.kind, copy.state], ['ENCRYPTED_COPY', 'AVAILABLE'], `${name}: the original is kept even when its text cannot be read`);
      assert.equal((await request(`/api/documents/${doc.id}/original`, { token: user.token })).status, 200);
    }
  });

  test('B4: a newer parser version re-reads files it could not read before, while the stored copy still exists', async () => {
    const user = await createUser('parse-version');
    const doc = (await upload(user, { name: 'scan-cu.pdf', data: textPdf([[]]) })).body.document;
    assert.equal((await parsed(user, doc.id)).status, 'UNSUPPORTED');
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc.id } });
    assert.equal(version.parserVersion, 'p2');
    await db.documentVersion.update({ where: { id: version.id }, data: { parserVersion: 'p1' } });
    await eventually(async () => (await db.aIJob.count({ where: { versionId: version.id, kind: 'PARSE' } })) === 2, 'an older result is queued again');
    const again = await parsed(user, doc.id);
    assert.equal(again.status, 'UNSUPPORTED');
    assert.equal(again.problem, 'NO_TEXT_LAYER');
    assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: version.id } })).parserVersion, 'p2');
    await delay(1_500);
    assert.equal(await db.aIJob.count({ where: { versionId: version.id, kind: 'PARSE' } }), 2, 'a current result is not read again');
  });

  test('B4: documents uploaded before parsing existed are picked up; a lost source fails, and the same file can then be uploaded as a new document', async (t) => {
    const user = await createUser('parse-backfill');
    await stopWorker();
    t.after(() => { if (!workerAlive()) startWorker(); });
    const waiting = (await upload(user, { name: 'cu.txt', data: text() })).body.document;
    const lostContent = text();
    const lost = (await upload(user, { name: 'mat.txt', data: lostContent })).body.document;
    await db.aIJob.deleteMany({ where: { documentId: { in: [waiting.id, lost.id] } } });
    const [lostCopy] = await copiesOf(lost.id);
    await db.fileCopy.update({ where: { id: lostCopy.id }, data: { state: 'DELETE_PENDING', deleteRequestedAt: new Date() } });
    await db.documentVersion.updateMany({ where: { documentId: lost.id }, data: { createdAt: new Date(Date.now() - 2 * 3_600_000) } });
    startWorker();
    assert.equal((await parsed(user, waiting.id)).status, 'SUCCEEDED', 'housekeeping queues documents that never got a job');
    const failed = await parsed(user, lost.id);
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.problem, 'SOURCE_UNAVAILABLE');
    const again = await upload(user, { name: 'mat.txt', data: lostContent });
    assert.deepEqual([again.status, again.body.duplicate, again.body.document.id, again.body.conflict.options], [200, true, lost.id, ['new', 'skip']],
      'there is no "supplement the original" any more: the user is asked');
    const form = new FormData();
    form.append('file', new Blob([lostContent], { type: 'text/plain' }), 'mat.txt');
    form.append('onDuplicate', 'new');
    const fresh = await request('/api/documents', { method: 'POST', token: user.token, form });
    assert.deepEqual([fresh.status, fresh.body.duplicate], [201, false]);
    assert.notEqual(fresh.body.document.id, lost.id);
    assert.equal((await parsed(user, fresh.body.document.id)).status, 'SUCCEEDED');
    assert.equal(await db.documentVersion.count({ where: { documentId: lost.id } }), 1);
  });

  test('OCR outage: a file that failed only because the OCR server was down is read again by itself later; other failures and recent ones are not', async () => {
    const user = users.f;
    const docs = [];
    for (const name of ['ocr-tat.txt', 'vua-loi.txt', 'loi-khac.txt']) {
      const doc = (await upload(user, { name, data: text() })).body.document;
      assert.equal((await parsed(user, doc.id)).status, 'SUCCEEDED');
      docs.push(doc);
    }
    const [outage, recent, other] = docs;
    const fail = async (doc, code, minutesAgo) => {
      const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc.id } });
      await db.documentChunk.deleteMany({ where: { documentId: doc.id } });
      await db.aIJob.updateMany({ where: { versionId: version.id, kind: 'PARSE' }, data: { status: 'DEAD', lastErrorCode: code } });
      await db.$executeRaw`UPDATE "DocumentVersion" SET "parseState" = 'FAILED', "parseErrorCode" = ${code}, "updatedAt" = now() - make_interval(mins => ${minutesAgo}::int) WHERE "id" = ${version.id}::uuid`;
      return version;
    };
    const outageVersion = await fail(outage, 'OCR_UNAVAILABLE', 30);
    await fail(recent, 'OCR_UNAVAILABLE', 1);
    await fail(other, 'SOURCE_UNREADABLE', 30);
    await eventually(async () => (await request(`/api/documents/${outage.id}`, { token: user.token })).body.status === 'SUCCEEDED',
      'the OCR outage failure should be read again without uploading', 15_000);
    assert.ok(await db.documentChunk.count({ where: { versionId: outageVersion.id } }) > 0);
    assert.equal(await db.aIJob.count({ where: { versionId: outageVersion.id, kind: 'PARSE' } }), 2, 'one new job, not a loop');
    assert.deepEqual([(await request(`/api/documents/${recent.id}`, { token: user.token })).body.status, (await request(`/api/documents/${other.id}`, { token: user.token })).body.status],
      ['FAILED', 'FAILED'], 'a fresh outage waits; a broken file is not retried');
  });

  test('B4: a document that failed to parse while its file is still stored is retried by uploading the same file again', async () => {
    const user = await createUser('parse-retry');
    const content = text();
    const doc = (await upload(user, { name: 'thu-lai.txt', data: content })).body.document;
    assert.equal((await parsed(user, doc.id)).status, 'SUCCEEDED');
    await db.documentChunk.deleteMany({ where: { documentId: doc.id } });
    await db.documentVersion.updateMany({ where: { documentId: doc.id }, data: { parseState: 'FAILED', parseErrorCode: 'SOURCE_UNREADABLE' } });
    const failed = (await request(`/api/documents/${doc.id}`, { token: user.token })).body;
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.problem, 'SOURCE_UNREADABLE');
    const again = await upload(user, { name: 'thu-lai.txt', data: content });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.document.id, doc.id);
    assert.equal(again.body.document.status, 'PENDING');
    assert.equal((await parsed(user, doc.id)).status, 'SUCCEEDED');
    assert.ok(await db.documentChunk.count({ where: { documentId: doc.id } }) > 0);
    assert.equal(await db.fileCopy.count({ where: { documentId: doc.id } }), 1, 'no second copy of the file');
  });

  const deadParseJob = (user, documentId, versionId) => db.aIJob.create({
    data: {
      userId: user.id, kind: 'PARSE', documentId, versionId, status: 'DEAD', attempts: 3, maxAttempts: 3,
      lastErrorCode: 'PARSER_CRASHED', idempotencyKey: `parse:${versionId}:old:${randomUUID()}`,
      createdAt: new Date(Date.now() - 3_600_000), finishedAt: new Date(Date.now() - 3_600_000),
    },
  });

  test('B4 review: an old dead job does not fail a version that a newer parser or a fresh job is re-reading', async () => {
    const user = users.c;
    const doc = (await upload(user, { name: 'scan-chet.pdf', data: textPdf([[]]) })).body.document;
    assert.equal((await parsed(user, doc.id)).status, 'UNSUPPORTED');
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc.id } });
    await deadParseJob(user, doc.id, version.id);
    await db.documentVersion.update({ where: { id: version.id }, data: { parserVersion: 'p1' } });
    await eventually(async () => (await db.aIJob.count({ where: { versionId: version.id, kind: 'PARSE', status: { not: 'DEAD' } } })) === 2,
      'the older result is queued again');
    const again = await parsed(user, doc.id);
    assert.equal(again.status, 'UNSUPPORTED', 'an old dead job must not turn the re-read into FAILED');
    assert.equal(again.problem, 'NO_TEXT_LAYER');
    assert.equal((await db.documentVersion.findUniqueOrThrow({ where: { id: version.id } })).parserVersion, 'p2');
  });

  test('B4 review: a version whose file is being uploaded again is not failed by an old dead job', async () => {
    const user = users.c;
    const doc = (await upload(user, { name: 'dang-tai.txt', data: text() })).body.document;
    assert.equal((await parsed(user, doc.id)).status, 'SUCCEEDED');
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc.id } });
    const [copy] = await copiesOf(doc.id);
    await deadParseJob(user, doc.id, version.id);
    await db.fileCopy.update({ where: { id: copy.id }, data: { state: 'UPLOADING', createdAt: new Date() } });
    await db.documentVersion.update({ where: { id: version.id }, data: { parseState: 'PENDING', parseErrorCode: null } });
    await delay(1_500);
    const during = await db.documentVersion.findUniqueOrThrow({ where: { id: version.id } });
    assert.equal(during.parseState, 'PENDING', 'housekeeping waits for the upload instead of reusing the old error');
    await db.documentVersion.update({ where: { id: version.id }, data: { parseState: 'SUCCEEDED' } });
    await db.fileCopy.update({ where: { id: copy.id }, data: { state: 'AVAILABLE' } });
  });

  test('images and Markdown are stored like any file: an image has no text yet, Markdown is read as text', async () => {
    const user = await createUser('kinds');
    const image = png();
    const photo = await upload(user, { name: 'Ảnh CCCD.JPEG', data: jpeg() });
    assert.equal(photo.status, 201);
    assert.deepEqual(photo.body.document.file, { name: 'Ảnh CCCD.jpeg', mimeType: 'image/jpeg', byteSize: jpeg().length });
    const picture = await upload(user, { name: 'so-do.bin', data: image });
    assert.equal(picture.status, 201);
    assert.equal(picture.body.document.file.mimeType, 'image/png', 'the type comes from the bytes');
    assert.equal(picture.body.document.file.name, 'so-do.bin.png');
    const note = await upload(user, { name: 'Việc cần làm.md', data: Buffer.from('# Việc cần làm\n\n- Gia hạn bảo hiểm xe trước 20/12/2026\n') });
    assert.equal(note.status, 201);
    assert.equal(note.body.document.file.mimeType, 'text/markdown');
    for (const doc of [photo.body.document, picture.body.document]) {
      const done = await parsed(user, doc.id, 30_000);
      assert.equal(done.status, 'UNSUPPORTED');
      assert.equal(done.problem, 'IMAGE_NO_TEXT');
      assert.equal(done.originalAvailable, true);
      assert.equal(await db.documentChunk.count({ where: { documentId: doc.id } }), 0);
    }
    const read = await parsed(user, note.body.document.id, 30_000);
    assert.equal(read.status, 'SUCCEEDED');
    const chunks = await db.documentChunk.findMany({ where: { documentId: note.body.document.id } });
    assert.match(chunks.map((chunk) => chunk.content).join(' '), /Gia hạn bảo hiểm xe/);
    const original = await request(`/api/documents/${picture.body.document.id}/original`, { token: user.token });
    assert.equal(original.status, 200);
    assert.equal(original.headers.get('content-type'), 'image/png');
    assert.equal(sha256(original.raw), sha256(image));
    const markdown = await request(`/api/documents/${note.body.document.id}/original`, { token: user.token });
    assert.equal(markdown.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(markdown.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    const again = await upload(user, { name: 'ban-sao.png', data: image });
    assert.equal(again.body.duplicate, true, 'duplicate detection works for images too');
  });

  test('the type comes from the bytes; size, emptiness and the multipart shape are enforced', async (t) => {
    const before = await documentCount(users.b);
    const invalid = [
      ['PNG cut off after its header', { name: 'scan.png', data: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex') }, 415],
      ['SVG image', { name: 'logo.svg', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') }, 415],
      ['legacy-encoded text', { name: 'ghi-chu.txt', data: Buffer.from([0x48, 0xe4, 0x20, 0xf5, 0x6f, 0xff]) }, 415],
      ['UTF-8 text with another extension', { name: 'notes.rtf', data: text() }, 415],
      ['ZIP that is not a Word document', { name: 'fake.docx', data: zip([{ name: 'a.txt', data: Buffer.from('x') }]) }, 415],
      ['text with NUL bytes', { name: 'bin.txt', data: Buffer.from('abc\u0000def') }, 415],
      ['empty file', { name: 'empty.txt', data: Buffer.alloc(0) }, 400],
      ['50 MiB + 1 byte', { name: 'big.pdf', data: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(50 * MiB + 1 - 9)]) }, 413],
    ];
    for (const [label, file, status] of invalid) {
      await t.test(label, async () => {
        const result = await upload(users.b, file);
        assert.equal(result.status, status);
        assert.equal(typeof result.body.message, 'string');
        assert.doesNotMatch(result.body.message, /File too large|Unexpected|Multipart/);
      });
    }
    await t.test('two files', async () => {
      const result = await upload(users.b, [{ name: 'a.txt', data: text() }, { name: 'b.txt', data: text() }]);
      assert.equal(result.status, 400);
      assert.doesNotMatch(result.body.message, /Too many/);
    });
    await t.test('no file field', async () => {
      const form = new FormData();
      form.append('title', 'Không có tệp');
      const result = await request('/api/documents', { method: 'POST', token: users.b.token, form });
      assert.equal(result.status, 400);
      assert.equal(typeof result.body.fieldErrors.file, 'string');
    });
    assert.equal(await documentCount(users.b), before, 'rejected uploads create nothing');
    const word = await upload(users.b, { name: 'Hợp đồng.docx', data: docx() }, { title: '  Hợp đồng lao động  ' });
    assert.equal(word.status, 201);
    assert.equal(word.body.document.file.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(word.body.document.title, 'Hợp đồng lao động');
    const junkFirst = await upload(users.b, { name: 'no-extension', data: Buffer.concat([Buffer.from('junk\n'), pdf()]) });
    assert.equal(junkFirst.status, 201);
    assert.equal(junkFirst.body.document.file.name, 'no-extension.pdf');
  });

  test('the encrypted original can be downloaded only by its owner, byte for byte', async () => {
    const content = pdf(200 * 1024);
    const name = 'Hợp đồng (bản ký) 05/2026.pdf';
    const result = await upload(users.c, { name, data: content, type: 'application/pdf' });
    assert.equal(result.status, 201);
    const document = result.body.document;
    assert.equal(document.originalAvailable, true);
    assert.equal(document.file.name, '2026.pdf', 'only the last path segment of a client name is kept');
    const [copy, ...others] = await copiesOf(document.id);
    assert.equal(others.length, 0);
    assert.equal(copy.kind, 'ENCRYPTED_COPY');
    assert.equal(copy.expiresAt, null);
    assert.match(copy.storageKey, new RegExp(`^encrypted/${users.c.id}/`));
    const stored = await object(copy.storageKey);
    assert.notEqual(sha256(stored), sha256(content));
    assert.equal(stored.includes(content.subarray(100, 164)), false);
    const download = await request(`/api/documents/${document.id}/original`, { token: users.c.token });
    assert.equal(download.status, 200);
    assert.equal(sha256(download.raw), sha256(content));
    assert.equal(download.headers.get('content-type'), 'application/pdf');
    assert.equal(download.headers.get('content-length'), String(content.length));
    assert.match(download.headers.get('content-disposition'), /^attachment; filename="2026\.pdf"; filename\*=UTF-8''2026\.pdf$/);
    assert.match(download.headers.get('cache-control'), /no-store/);
    for (const path of [`/api/documents/${document.id}`, `/api/documents/${document.id}/original`]) {
      assert.equal((await request(path, { token: users.a.token })).status, 404, `${path} is hidden from other users`);
    }
    const list = await request('/api/documents', { token: users.a.token });
    assert.equal(list.body.items.some((item) => item.id === document.id), false);
    const unicode = await upload(users.c, { name: 'Biên bản bàn giao.txt', data: text() });
    const disposition = (await request(`/api/documents/${unicode.body.document.id}/original`, { token: users.c.token })).headers.get('content-disposition');
    assert.match(disposition, /filename="Bien ban ban giao\.txt"; filename\*=UTF-8''Bi%C3%AAn%20b%E1%BA%A3n%20b%C3%A0n%20giao\.txt/);
  });

  test('files up to 50 MiB are accepted and stored encrypted', async (t) => {
    await stopWorker();
    t.after(() => { if (!workerAlive()) startWorker(); });
    const user = await createUser('large');
    const content = pdf(50 * MiB - 64);
    const result = await upload(user, { name: 'lon.pdf', data: content, type: 'application/pdf' });
    assert.equal(result.status, 201);
    assert.equal(result.body.document.file.byteSize, content.length);
    const [copy] = await copiesOf(result.body.document.id);
    assert.equal(copy.state, 'AVAILABLE');
    const stored = await object(copy.storageKey);
    assert.ok(stored.length > content.length, 'ciphertext with header and tags');
    assert.equal(stored.includes(content.subarray(1_000_000, 1_000_064)), false);
    startWorker();
    const done = await parsed(user, result.body.document.id, 60_000);
    assert.equal(done.status, 'UNSUPPORTED');
    assert.equal(done.problem, 'FILE_DAMAGED');
    assert.equal((await copiesOf(result.body.document.id))[0].state, 'AVAILABLE', 'the original is kept even when it cannot be read');
  });

  test('tampered ciphertext and swapped key references never yield plaintext', async () => {
    const first = text();
    const second = text();
    const x = (await upload(users.c, { name: 'x.txt', data: first })).body.document;
    const y = (await upload(users.c, { name: 'y.txt', data: second })).body.document;
    const [copyX] = await copiesOf(x.id);
    const [copyY] = await copiesOf(y.id);
    const original = await object(copyX.storageKey);
    const tampered = Buffer.from(original);
    tampered[tampered.length - 20] ^= 0x01;
    await storage.send(new S3.PutObjectCommand({ Bucket: s3.bucket, Key: copyX.storageKey, Body: tampered }));
    let leaked = null;
    try {
      const response = await fetch(`${baseUrl}/api/documents/${x.id}/original`, { headers: { authorization: `Bearer ${users.c.token}` } });
      if (response.status === 200) leaked = Buffer.from(await response.arrayBuffer());
    } catch {}
    assert.ok(leaked === null || !leaked.equals(first), 'a tampered file is never delivered complete');
    await storage.send(new S3.PutObjectCommand({ Bucket: s3.bucket, Key: copyX.storageKey, Body: original }));
    assert.equal(sha256((await request(`/api/documents/${x.id}/original`, { token: users.c.token })).raw), sha256(first));
    await db.$transaction([
      db.fileCopy.update({ where: { id: copyX.id }, data: { encryptionKeyRef: copyY.encryptionKeyRef } }),
      db.fileCopy.update({ where: { id: copyY.id }, data: { encryptionKeyRef: copyX.encryptionKeyRef } }),
    ]);
    const swapped = await request(`/api/documents/${x.id}/original`, { token: users.c.token });
    assert.equal(swapped.status, 503);
    assert.equal(swapped.raw.includes(second), false);
    await db.$transaction([
      db.fileCopy.update({ where: { id: copyX.id }, data: { encryptionKeyRef: copyX.encryptionKeyRef } }),
      db.fileCopy.update({ where: { id: copyY.id }, data: { encryptionKeyRef: copyY.encryptionKeyRef } }),
    ]);
  });

  test('encrypted originals count against the quota, and usage is reported', async () => {
    const filled = 63 * MiB;
    const release = await ballast(users.d, filled);
    const accepted = await upload(users.d, { name: 'a.pdf', data: pdf(600 * 1024) });
    assert.equal(accepted.status, 201);
    const usage = await request('/api/documents/usage', { token: users.d.token });
    const [copy] = await copiesOf(accepted.body.document.id);
    assert.deepEqual(usage.body, { encryptedBytes: filled + Number(copy.byteSize), quotaBytes: 64 * MiB });
    const before = await documentCount(users.d);
    const refused = await upload(users.d, { name: 'b.pdf', data: pdf(600 * 1024) });
    assert.equal(refused.status, 413);
    assert.match(refused.body.fieldErrors.file, /hạn mức/);
    assert.match(refused.body.fieldErrors.file, /thùng rác/, 'the hint points at the trash, where deleted files still count');
    assert.equal((await request(`/api/documents/${accepted.body.document.id}`, { method: 'DELETE', token: users.d.token })).status, 204);
    assert.equal((await upload(users.d, { name: 'b.pdf', data: pdf(600 * 1024) })).status, 413, 'a file in the trash still uses its space');
    const binned = (await request('/api/trash', { token: users.d.token })).body.items.find((entry) => entry.documentId === accepted.body.document.id);
    assert.equal((await request(`/api/trash/${binned.id}/restore`, { method: 'POST', token: users.d.token })).status, 200);
    assert.equal(await documentCount(users.d), before);
    assert.equal((await upload(users.d, { name: 'small.txt', data: text() })).status, 201);
    await release();
    assert.equal((await upload(users.d, { name: 'b.pdf', data: pdf(600 * 1024) })).status, 201, 'room again once space is freed');
  });

  const trashOf = async (user) => (await request('/api/trash', { token: user.token })).body.items;
  const trashItem = async (user, kind, name) => {
    const item = (await trashOf(user)).find((entry) => entry.kind === kind && entry.name === name);
    assert.ok(item, `${kind} "${name}" should be in the trash`);
    return item;
  };
  const gone = (documentId) => async () => (await db.document.count({ where: { id: documentId } })) === 0;

  test('trash: a deleted document leaves every list but keeps everything, and restoring brings it back intact', async () => {
    const body = text();
    const doc = (await upload(users.c, { name: 'vao-thung-rac.txt', data: body })).body.document;
    assert.equal((await parsed(users.c, doc.id)).status, 'SUCCEEDED');
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc.id } });
    const [copy] = await copiesOf(doc.id);
    const chunks = await db.documentChunk.count({ where: { documentId: doc.id } });
    assert.ok(chunks > 0);
    const metadata = await db.extractedMetadata.create({ data: {
      userId: users.c.id, documentId: doc.id, versionId: version.id, modelId: 'test', promptVersion: 'p1', schemaVersion: 1,
      fields: { deposit: '16000000' }, evidence: { deposit: { quote: 'tiền cọc', charStart: 0, charEnd: 8 } },
    } });
    await eventually(async () => (await request(`/api/documents/${doc.id}/summary`, { token: users.c.token })).body.status === 'READY', 'the worker should summarise it');
    const obligation = await db.obligation.create({ data: {
      userId: users.c.id, documentId: doc.id, versionId: version.id, metadataId: metadata.id, sourceKey: 'rent.monthly', title: 'Tiền thuê nhà',
    } });
    const usage = (await request('/api/documents/usage', { token: users.c.token })).body.encryptedBytes;

    assert.equal((await request(`/api/documents/${doc.id}`, { method: 'DELETE', token: users.a.token })).status, 404, 'other users cannot delete it');
    assert.equal((await request(`/api/documents/${doc.id}`, { method: 'DELETE', token: users.c.token, requestOrigin: 'https://evil.example' })).status, 403);
    assert.equal((await request(`/api/documents/${doc.id}`, { method: 'DELETE', token: users.c.token })).status, 204);
    for (const [path, method, payload] of [['', 'GET'], ['/original', 'GET'], ['/preview', 'GET'], ['', 'DELETE'], ['', 'PATCH', { title: 'Sống lại' }]]) {
      assert.equal((await request(`/api/documents/${doc.id}${path}`, { method, token: users.c.token, body: payload })).status, 404, `${method} ${path || '/'} is locked`);
    }
    assert.equal((await request('/api/documents?limit=50', { token: users.c.token })).body.items.some((item) => item.id === doc.id), false);
    assert.equal((await request('/api/documents/usage', { token: users.c.token })).body.encryptedBytes, usage, 'the trash still counts against the quota');
    assert.equal((await db.fileCopy.findUniqueOrThrow({ where: { id: copy.id } })).state, 'AVAILABLE');
    assert.equal(await db.documentChunk.count({ where: { documentId: doc.id } }), chunks, 'text is kept for a restore');
    await assert.rejects(db.documentChunk.create({ data: {
      userId: users.c.id, documentId: doc.id, versionId: version.id, ordinal: 999, content: 'trong thùng rác', charStart: 0, charEnd: 15, chunkerVersion: 'c1',
    } }), /text cannot be stored/, 'nothing is processed while in the trash');

    const item = await trashItem(users.c, 'DOCUMENT', 'vao-thung-rac');
    assertPrivate(item);
    assert.equal(item.location, null);
    const days = (new Date(item.expiresAt) - new Date(item.deletedAt)) / 86_400_000;
    assert.ok(Math.abs(days - 30) < 0.01, `kept 30 days, got ${days}`);
    assert.equal((await trashOf(users.a)).some((entry) => entry.id === item.id), false, 'the trash is per user');
    assert.equal((await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: users.a.token })).status, 404);
    assert.equal((await request(`/api/trash/${item.id}`, { method: 'DELETE', token: users.a.token })).status, 404);
    assert.equal((await request('/api/trash')).status, 401);
    assert.equal((await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: users.c.token, requestOrigin: 'https://evil.example' })).status, 403);

    const again = await upload(users.c, { name: 'vao-thung-rac.txt', data: body });
    assert.equal(again.status, 201, 'the same file uploads as a new document while the old one is in the trash');
    assert.notEqual(again.body.document.id, doc.id);

    const restored = await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: users.c.token });
    assert.equal(restored.status, 200);
    assert.deepEqual([restored.body.kind, restored.body.name, restored.body.renamed, restored.body.moved], ['DOCUMENT', 'vao-thung-rac (2)', true, false], 'its old name was taken meanwhile');
    assert.equal((await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: users.c.token })).status, 404);
    assert.equal((await trashOf(users.c)).some((entry) => entry.id === item.id), false);
    const back = (await request(`/api/documents/${doc.id}`, { token: users.c.token })).body;
    assert.deepEqual([back.title, back.status, back.originalAvailable, back.summaryStatus], ['vao-thung-rac (2)', 'SUCCEEDED', true, 'READY']);
    assert.equal(sha256((await request(`/api/documents/${doc.id}/original`, { token: users.c.token })).raw), sha256(body));
    assert.equal(await db.documentChunk.count({ where: { documentId: doc.id } }), chunks);
    assert.deepEqual((await db.extractedMetadata.findUniqueOrThrow({ where: { id: metadata.id } })).fields, { deposit: '16000000' });
    assert.equal((await db.obligation.findUniqueOrThrow({ where: { id: obligation.id } })).status, 'ACTIVE');
  });

  test('trash: there is no separate "delete the original"; a document keeps its file until the whole document is deleted', async () => {
    const body = text();
    const doc = (await upload(users.c, { name: 'ban-goc.txt', data: body })).body.document;
    assert.equal((await parsed(users.c, doc.id, 30_000)).status, 'SUCCEEDED');
    assert.equal((await request(`/api/documents/${doc.id}/original`, { method: 'DELETE', token: users.c.token })).status, 404, 'the endpoint is gone');
    const after = (await request(`/api/documents/${doc.id}`, { token: users.c.token })).body;
    assert.deepEqual([after.originalAvailable, 'originalInTrash' in after], [true, false]);
    assert.equal(sha256((await request(`/api/documents/${doc.id}/original`, { token: users.c.token })).raw), sha256(body));
    assert.equal((await trashOf(users.c)).some((entry) => entry.documentId === doc.id), false);
  });

  test('C7 edits: an edit made while the AI job is still waiting cancels the job, and the edit is what stays', async (t) => {
    const owner = users.f;
    const doc = (await upload(owner, { name: 'sua-truoc.txt', data: text() })).body.document;
    assert.equal((await parsed(owner, doc.id)).status, 'SUCCEEDED');
    await eventually(async () => (await request(`/api/documents/${doc.id}/summary`, { token: owner.token })).body.status === 'READY', 'the first summary should be made');
    await stopWorker();
    t.after(() => { if (!workerAlive()) startWorker(); });
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc.id } });
    await db.$executeRaw`UPDATE "Summary" SET "status" = 'PENDING', "text" = NULL, "keyPoints" = '[]', "modelId" = NULL, "promptVersion" = NULL WHERE "versionId" = ${version.id}::uuid`;
    const job = await db.aIJob.create({ data: { userId: owner.id, kind: 'SUMMARIZE', documentId: doc.id, versionId: version.id, idempotencyKey: `summarize:${version.id}:it:${randomUUID()}`, priority: -1, maxAttempts: 3 } });
    const pending = (await request(`/api/documents/${doc.id}/summary`, { token: owner.token })).body;
    assert.equal(pending.status, 'PENDING');
    const edited = await request(`/api/documents/${doc.id}/summary`, { method: 'PUT', token: owner.token, body: { text: 'Sửa trước khi AI xong.', expectedUpdatedAt: pending.updatedAt } });
    assert.deepEqual([edited.status, edited.body.status, edited.body.text], [200, 'READY', 'Sửa trước khi AI xong.']);
    assert.equal((await db.aIJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'CANCELLED', 'the waiting AI job is cancelled');
    startWorker();
    await delay(1_500);
    const after = (await request(`/api/documents/${doc.id}/summary`, { token: owner.token })).body;
    assert.deepEqual([after.status, after.text], ['READY', 'Sửa trước khi AI xong.'], 'the worker never replaces an edit');
    assert.equal(await db.aIJob.count({ where: { documentId: doc.id, kind: 'SUMMARIZE', status: { in: ['QUEUED', 'RUNNING', 'FAILED'] } } }), 0);
  });

  test('C7: a document with text is summarised and an ordinary photo described by the worker, for the owner only; a failure can be retried; permanent delete removes it', async () => {
    const owner = users.f;
    const body = text();
    const doc = (await upload(owner, { name: 'tom-tat.txt', data: body })).body.document;
    assert.equal((await parsed(owner, doc.id)).status, 'SUCCEEDED');
    let summary;
    await eventually(async () => {
      summary = (await request(`/api/documents/${doc.id}/summary`, { token: owner.token })).body;
      return summary.status === 'READY';
    }, 'the worker should summarise the document');
    assert.deepEqual([summary.text, summary.keyPoints, summary.partial, summary.canRequest], ['Tóm tắt giả của tài liệu.', ['Ý chính thứ nhất'], false, false]);
    assertPrivate(summary);
    const sent = aiRequests.find((item) => JSON.stringify(item.messages ?? []).includes(body.toString('utf8').trim()));
    assert.ok(sent, 'the stored text was sent to the AI server');
    assert.match(sent.messages.at(-1).content, /^<document>\n/);
    assert.equal((await request(`/api/documents/${doc.id}`, { token: owner.token })).body.summaryStatus, 'READY');
    const row = await db.summary.findFirstOrThrow({ where: { documentId: doc.id } });
    assert.deepEqual([row.modelId, row.promptVersion], ['fake-ai', 's1']);
    assert.equal(await db.aIJob.count({ where: { documentId: doc.id, kind: 'SUMMARIZE', status: 'SUCCEEDED' } }), 1);

    assert.equal((await request(`/api/documents/${doc.id}/summary`, { token: users.a.token })).status, 404, 'other users never see it');
    assert.equal((await request(`/api/documents/${doc.id}/summary`, { method: 'POST', token: users.a.token })).status, 404);
    assert.equal((await request(`/api/documents/${doc.id}/summary`, { method: 'POST', token: owner.token, requestOrigin: 'https://evil.example' })).status, 403);
    const again = await request(`/api/documents/${doc.id}/summary`, { method: 'POST', token: owner.token });
    assert.deepEqual([again.status, again.body.status], [202, 'READY'], 'a ready summary is not redone');
    assert.equal(await db.aIJob.count({ where: { documentId: doc.id, kind: 'SUMMARIZE' } }), 1);

    await db.summary.update({ where: { id: row.id }, data: { status: 'FAILED', text: null, keyPoints: [], errorCode: 'AI_UNAVAILABLE', modelId: null, promptVersion: null } });
    const failed = (await request(`/api/documents/${doc.id}/summary`, { token: owner.token })).body;
    assert.deepEqual([failed.status, failed.problem, failed.canRequest], ['FAILED', 'AI_UNAVAILABLE', true]);
    const retry = await request(`/api/documents/${doc.id}/summary`, { method: 'POST', token: owner.token });
    assert.deepEqual([retry.status, retry.body.status], [202, 'PENDING']);
    await eventually(async () => (await request(`/api/documents/${doc.id}/summary`, { token: owner.token })).body.status === 'READY', 'the retry should succeed');

    const image = (await upload(owner, { name: 'anh.png', data: Buffer.concat([png(), randomBytes(16)]) })).body.document;
    assert.equal((await parsed(owner, image.id)).problem, 'IMAGE_NO_TEXT');
    let described;
    await eventually(async () => {
      described = (await request(`/api/documents/${image.id}/summary`, { token: owner.token })).body;
      return described.status === 'READY';
    }, 'an ordinary photo should be described');
    assert.deepEqual([described.text, described.details.setting, described.details.peopleCount, described.keyPoints], ['Ảnh giả: hai người trên bãi biển.', 'outdoor', 2, []]);
    const sentImage = aiRequests.find((item) => JSON.stringify(item.messages ?? []).includes('data:image/png;base64,'));
    assert.ok(sentImage, 'the decrypted photo is sent to the AI server as an image');
    assert.equal((await db.summary.findFirstOrThrow({ where: { documentId: image.id } })).promptVersion, 'i2');
    const photoTemplate = { ...described.details, place: 'công viên', mainObjects: ['ghế đá'], tags: ['dạo chơi'] };
    const editedPhoto = await request(`/api/documents/${image.id}/summary`, { method: 'PUT', token: owner.token, body: { text: 'Ảnh tôi tự mô tả.', details: photoTemplate, expectedUpdatedAt: described.updatedAt } });
    assert.deepEqual([editedPhoto.status, editedPhoto.body.details.place, editedPhoto.body.details.tags], [200, 'công viên', ['dạo chơi']]);
    const brokenPhoto = await request(`/api/documents/${image.id}/summary`, { method: 'PUT', token: owner.token, body: { text: 'x', details: { ...photoTemplate, weather: 'mưa phùn' }, expectedUpdatedAt: editedPhoto.body.updatedAt } });
    assert.deepEqual([brokenPhoto.status, Boolean(brokenPhoto.body.fieldErrors?.details)], [400, true]);

    const current = (await request(`/api/documents/${doc.id}/summary`, { token: owner.token })).body;
    const put = (body, token = owner.token, requestOrigin) => request(`/api/documents/${doc.id}/summary`, { method: 'PUT', token, body, requestOrigin });
    const edited = await put({ text: '  Bản tóm tắt tôi tự sửa.  ', keyPoints: ['Ý của tôi'], expectedUpdatedAt: current.updatedAt });
    assert.equal(edited.status, 200);
    assert.deepEqual([edited.body.status, edited.body.text, edited.body.keyPoints, edited.body.canRequest], ['READY', 'Bản tóm tắt tôi tự sửa.', ['Ý của tôi'], false]);
    assert.ok(edited.body.editedAt);
    assert.equal((await put({ text: 'Ghi đè bản cũ', expectedUpdatedAt: current.updatedAt })).status, 409, 'a stale copy never overwrites');
    assert.equal((await put({ text: 'x', expectedUpdatedAt: edited.body.updatedAt }, users.a.token)).status, 404);
    assert.equal((await put({ text: 'x', expectedUpdatedAt: edited.body.updatedAt }, owner.token, 'https://evil.example')).status, 403);
    const invalid = await put({ text: '', keyPoints: Array(11).fill('ý'), expectedUpdatedAt: edited.body.updatedAt, model: 'x' });
    assert.equal(invalid.status, 400);
    const blank = await put({ text: '   ', expectedUpdatedAt: edited.body.updatedAt });
    assert.deepEqual([blank.status, Boolean(blank.body.fieldErrors?.text)], [400, true]);
    assert.equal((await put({ text: 'x', details: { setting: 'indoor' }, expectedUpdatedAt: edited.body.updatedAt })).status, 400, 'a text document has no photo template');
    assert.equal((await request(`/api/documents/${doc.id}/summary`, { method: 'POST', token: owner.token })).body.text, 'Bản tóm tắt tôi tự sửa.', 'asking again keeps the edit');

    assert.equal((await request(`/api/documents/${doc.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal((await request(`/api/documents/${doc.id}/summary`, { token: owner.token })).status, 404, 'a document in the trash shows no summary');
    const item = await trashItem(owner, 'DOCUMENT', 'tom-tat');
    assert.equal((await request(`/api/trash/${item.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal(await db.summary.count({ where: { documentId: doc.id } }), 0, 'permanent delete removes the summary at once');
  });

  test('C2: a document with text gets its business type from the worker; an unsure answer is OTHER; a photo is not asked; lists filter by type for the owner only', async () => {
    const owner = users.e;
    const typeOf = async (id) => (await request(`/api/documents/${id}`, { token: owner.token })).body.typeCode;
    const bill = (await upload(owner, { name: 'hoa_don_dien_c2.txt', data: text(`HÓA ĐƠN TIỀN ĐIỆN C2 tháng 10/2026. Tổng tiền 523.000 VNĐ. ${randomUUID()}\n`) })).body.document;
    const unsure = (await upload(owner, { name: 'giay-to-c2.txt', data: text(`Giấy tờ C2-CHUA-CHAC giữa hai bên. ${randomUUID()}\n`) })).body.document;
    const photo = (await upload(owner, { name: 'anh-c2.png', data: Buffer.concat([png(), randomBytes(16)]) })).body.document;
    await eventually(async () => await typeOf(bill.id) === 'UTILITY_BILL' && await typeOf(unsure.id) === 'OTHER', 'the worker should classify both documents', 20_000);
    assert.equal((await parsed(owner, photo.id)).problem, 'IMAGE_NO_TEXT');
    assert.equal(await typeOf(photo.id), null, 'a photo without text is never classified');
    assert.equal(await db.aIJob.count({ where: { documentId: photo.id, kind: 'CLASSIFY' } }), 0);
    const job = await db.aIJob.findFirstOrThrow({ where: { documentId: bill.id, kind: 'CLASSIFY' } });
    assert.deepEqual([job.status, job.priority, job.idempotencyKey], ['SUCCEEDED', 0, `classify:${job.versionId}:c1`]);
    const sent = aiRequests.find((item) => (item.messages?.[0]?.content ?? '').includes('Xác định loại nghiệp vụ') && JSON.stringify(item.messages).includes('HÓA ĐƠN TIỀN ĐIỆN C2'));
    assert.match(sent.messages.at(-1).content, /^<document>\nTên tệp: hoa don dien c2\n/);
    assert.deepEqual(sent.response_format?.json_schema?.schema?.properties?.typeCode?.enum, ['UTILITY_BILL', 'RENTAL_CONTRACT', 'WARRANTY_PURCHASE', 'OTHER']);

    const types = await request('/api/document-types', { token: owner.token });
    assert.equal(types.status, 200);
    assert.equal(types.headers.get('cache-control'), 'no-store');
    assert.deepEqual(types.body.map((type) => type.code), ['UTILITY_BILL', 'RENTAL_CONTRACT', 'WARRANTY_PURCHASE', 'OTHER']);
    assert.ok(types.body[0].fields.some((field) => field.key === 'dueDate' && field.kind === 'date'));
    assert.equal((await request('/api/document-types')).status, 401);

    const ids = async (query, user = owner) => (await request(`/api/documents?limit=50&${query}`, { token: user.token })).body.items.map((item) => item.id);
    assert.deepEqual(await ids('docType=UTILITY_BILL'), [bill.id]);
    assert.ok((await ids('docType=OTHER')).includes(unsure.id));
    assert.ok(!(await ids('docType=OTHER')).includes(bill.id));
    assert.ok((await ids('docType=UNCLASSIFIED')).includes(photo.id));
    assert.deepEqual(await ids('docType=UTILITY_BILL', users.a), [], 'other users never see it');
    const bad = await request('/api/documents?docType=hoa-don', { token: owner.token });
    assert.deepEqual([bad.status, Boolean(bad.body.fieldErrors?.docType)], [400, true]);

    await eventually(async () => await db.extractedMetadata.count({ where: { documentId: bill.id } }) > 0, 'a typed bill is extracted next', 20_000);
    await db.$transaction([
      db.aIJob.deleteMany({ where: { documentId: bill.id, kind: { in: ['CLASSIFY', 'EXTRACT'] } } }),
      db.extractedMetadata.deleteMany({ where: { documentId: bill.id } }),
      db.document.update({ where: { id: bill.id }, data: { typeCode: null } }),
    ]);
    await eventually(async () => await typeOf(bill.id) === 'UTILITY_BILL', 'housekeeping should classify a document left without a type', 20_000);
    assert.equal((await db.aIJob.findFirstOrThrow({ where: { documentId: bill.id, kind: 'CLASSIFY' } })).idempotencyKey, `classify:${job.versionId}:c1:r0`);
    for (const id of [bill.id, unsure.id, photo.id]) {
      assert.equal((await request(`/api/documents/${id}`, { method: 'DELETE', token: owner.token })).status, 204);
    }
  });

  test('C3: a confident type is extracted into a pending result whose quotes point at the real text; OTHER is not; housekeeping catches up', async () => {
    const owner = users.e;
    const content = `HÓA ĐƠN TIỀN ĐIỆN C3 tháng 10/2026.\nTổng tiền thanh toán:   523.000 VNĐ.\nHạn thanh toán: 15/11/2026. ${randomUUID()}\n`;
    const bill = (await upload(owner, { name: 'hoa_don_c3.txt', data: text(content) })).body.document;
    const other = (await upload(owner, { name: 'ghi-chu-c3.txt', data: text(`Ghi chú đi chợ C3. ${randomUUID()}\n`) })).body.document;
    const pending = async () => db.extractedMetadata.findFirst({ where: { documentId: bill.id, status: 'PENDING' } });
    await eventually(async () => Boolean(await pending()), 'the worker should extract the bill', 20_000);
    const row = await pending();
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: bill.id } });
    assert.deepEqual([row.versionId, row.typeCode, row.promptVersion, row.schemaVersion, row.modelId], [version.id, 'UTILITY_BILL', 'e1', 1, 'fake-ai']);
    assert.deepEqual(row.fields, {
      utilityKind: 'ELECTRICITY', providerName: 'EVN Hà Nội', customerCode: null, billingPeriod: '10/2026', issueDate: null,
      dueDate: '2026-11-15', totalAmount: 523000, currency: 'VND', paymentStatus: null,
    });
    const chunks = await db.documentChunk.findMany({ where: { versionId: version.id }, orderBy: { ordinal: 'asc' } });
    const amount = row.evidence.totalAmount;
    assert.equal(amount.grounded, true);
    assert.equal(amount.quote, 'Tổng tiền thanh toán:   523.000 VNĐ', 'the stored quote is the real text, not what the model typed');
    const chunk = chunks.find((item) => item.id === amount.chunkId);
    assert.ok(chunk, 'the evidence points at a chunk of this version');
    assert.equal(chunk.content.slice(amount.charStart - chunk.charStart, amount.charEnd - chunk.charStart), amount.quote);
    assert.equal(row.evidence.dueDate.grounded, true);
    assert.equal(row.evidence.providerName.grounded, false, 'a value that is not in the text is kept but flagged');
    assert.equal(row.evidence.currency.derived, true);
    assert.equal(Number(row.confidence), 0.66, 'an unfound value lowers the confidence');

    const job = await db.aIJob.findFirstOrThrow({ where: { documentId: bill.id, kind: 'EXTRACT' } });
    assert.deepEqual([job.status, job.priority, job.idempotencyKey, job.payload], ['SUCCEEDED', -1, `extract:${version.id}:UTILITY_BILL:e1`, { typeCode: 'UTILITY_BILL' }]);
    const sent = aiRequests.find((item) => (item.messages?.[0]?.content ?? '').includes('Trích các trường sau') && JSON.stringify(item.messages).includes('C3 tháng 10/2026'));
    assert.match(sent.messages.at(-1).content, /^<document>\nTên tệp: hoa don c3\n/);
    assert.deepEqual(Object.keys(sent.response_format.json_schema.schema.properties.fields.properties).sort(), Object.keys(row.fields).sort());
    assert.ok(!sent.messages[0].content.includes('Tổng tiền thanh toán'), 'the document never reaches the instructions');

    await eventually(async () => (await request(`/api/documents/${other.id}`, { token: owner.token })).body.typeCode === 'OTHER', 'the note should be OTHER', 20_000);
    assert.equal(await db.aIJob.count({ where: { documentId: other.id, kind: 'EXTRACT' } }), 0, 'OTHER is never extracted');
    assert.equal(await db.extractedMetadata.count({ where: { documentId: other.id } }), 0);
    assertPrivate((await request(`/api/documents/${bill.id}`, { token: owner.token })).body);

    await db.$transaction([
      db.extractedMetadata.deleteMany({ where: { documentId: bill.id } }),
      db.aIJob.deleteMany({ where: { documentId: bill.id, kind: 'EXTRACT' } }),
    ]);
    await eventually(async () => Boolean(await pending()), 'housekeeping should extract a typed document left without a result', 20_000);
    assert.equal((await db.aIJob.findFirstOrThrow({ where: { documentId: bill.id, kind: 'EXTRACT' } })).idempotencyKey, `extract:${version.id}:UTILITY_BILL:e1:r0`);
    assert.equal(await db.extractedMetadata.count({ where: { documentId: bill.id } }), 1);
    for (const id of [bill.id, other.id]) {
      assert.equal((await request(`/api/documents/${id}`, { method: 'DELETE', token: owner.token })).status, 204);
    }
  });

  test('C5: the review queue confirms, edits and rejects in one transaction with obligations, events, reminders and an outbox row; revision guards races; other users get 404', async () => {
    const owner = users.e;
    const stranger = users.a;
    const schedule = await compiled('obligations/schedule.js');
    const channel = await db.integration.upsert({
      where: { userId_kind: { userId: owner.id, kind: 'TELEGRAM' } }, update: { enabled: true, verifiedAt: new Date() },
      create: { userId: owner.id, kind: 'TELEGRAM', target: '987654321', enabled: true, verifiedAt: new Date() },
    });
    const content = `HÓA ĐƠN TIỀN ĐIỆN C5 tháng 10/2026.\nTổng tiền thanh toán:   523.000 VNĐ.\nHạn thanh toán: 15/11/2026. ${randomUUID()}\n`;
    const bill = (await upload(owner, { name: 'hoa_don_c5.txt', data: text(content) })).body.document;
    const pendingOf = (documentId) => db.extractedMetadata.findFirst({ where: { documentId, status: 'PENDING' } });
    await eventually(async () => Boolean(await pendingOf(bill.id)), 'the bill should wait for review', 20_000);
    const pending = await pendingOf(bill.id);

    const queue = await request('/api/review?limit=50', { token: owner.token });
    assert.equal(queue.status, 200);
    assert.equal(queue.headers.get('cache-control'), 'no-store');
    const item = queue.body.items.find((entry) => entry.documentId === bill.id);
    assert.deepEqual([item.metadataId, item.typeCode, item.headline, item.filled, item.total, item.ungrounded], [pending.id, 'UTILITY_BILL', '523.000 ₫ · Hạn 15/11/2026', 6, 9, 1]);
    assert.ok(queue.body.pendingCount >= 1);
    assert.equal((await request('/api/review/count', { token: owner.token })).body.pendingCount, queue.body.pendingCount);
    assert.equal((await request('/api/review/count', { token: stranger.token })).body.pendingCount, 0);
    assert.equal((await request('/api/review')).status, 401);
    const listed = (await request('/api/documents?limit=50&review=pending', { token: owner.token })).body.items;
    assert.ok(listed.some((entry) => entry.id === bill.id && entry.extractionStatus === 'PENDING' && entry.extractedHeadline === '523.000 ₫ · Hạn 15/11/2026'));

    const detail = await request(`/api/documents/${bill.id}/extraction`, { token: owner.token });
    assert.equal(detail.status, 200);
    assert.deepEqual([detail.body.pending.id, detail.body.pending.revision, detail.body.confirmed, detail.body.obligations], [pending.id, '1', null, []]);
    assert.ok(detail.body.chunks.some((chunk) => chunk.id === detail.body.pending.evidence.totalAmount.chunkId));
    assertPrivate(detail.body);
    for (const [path, method, body] of [
      [`/api/documents/${bill.id}/extraction`, 'GET'],
      [`/api/documents/${bill.id}/extraction/confirm`, 'POST', { metadataId: pending.id, expectedRevision: '1', typeCode: 'UTILITY_BILL', fields: {} }],
      [`/api/documents/${bill.id}/extraction/reject`, 'POST', { metadataId: pending.id, expectedRevision: '1' }],
      [`/api/documents/${bill.id}/extraction/run`, 'POST', {}],
      [`/api/documents/${bill.id}/extraction/preview-obligations`, 'POST', { typeCode: 'UTILITY_BILL', fields: {} }],
    ]) assert.equal((await request(path, { method, body, token: stranger.token })).status, 404, `${method} ${path} for another user`);

    const fields = { ...pending.fields, dueDate: '2027-03-15', totalAmount: 600000 };
    const preview = await request(`/api/documents/${bill.id}/extraction/preview-obligations`, { method: 'POST', token: owner.token, body: { typeCode: 'UTILITY_BILL', fields } });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.map((draft) => [draft.sourceKey, draft.title, draft.actions[0].amount, draft.actions[0].nextDates]), [['bill.payment', 'Thanh toán tiền điện (EVN Hà Nội)', 600000, ['2027-03-15']]]);
    assert.equal(await db.obligation.count({ where: { documentId: bill.id } }), 0, 'a preview stores nothing');

    const bad = await request(`/api/documents/${bill.id}/extraction/confirm`, { method: 'POST', token: owner.token, body: { metadataId: pending.id, expectedRevision: '1', typeCode: 'UTILITY_BILL', fields: { ...fields, dueDate: '2027-02-30', totalAmount: -1 } } });
    assert.deepEqual([bad.status, Object.keys(bad.body.fieldErrors).sort()], [400, ['dueDate', 'totalAmount']]);
    const other = await request(`/api/documents/${bill.id}/extraction/confirm`, { method: 'POST', token: owner.token, body: { metadataId: pending.id, expectedRevision: '1', typeCode: 'OTHER', fields } });
    assert.deepEqual([other.status, Boolean(other.body.fieldErrors?.typeCode)], [400, true]);

    const confirm = (body) => request(`/api/documents/${bill.id}/extraction/confirm`, { method: 'POST', token: owner.token, body });
    const raced = await Promise.all([1, 2].map(() => confirm({ metadataId: pending.id, expectedRevision: '1', typeCode: 'UTILITY_BILL', fields })));
    assert.deepEqual(raced.map((response) => response.status).sort(), [200, 409], 'exactly one of two tabs wins');
    const saved = raced.find((response) => response.status === 200).body;
    assert.deepEqual([saved.pending, saved.confirmed.id, saved.confirmed.status, saved.confirmed.confirmedFields.totalAmount], [null, pending.id, 'CONFIRMED', 600000]);
    assert.deepEqual(saved.obligations.map((row) => [row.sourceKey, row.actions[0].kind, row.actions[0].amount, row.actions[0].currency, row.actions[0].nextDue]), [['bill.payment', 'PAYMENT', 600000, 'VND', '2027-03-15']]);
    assert.equal((await confirm({ metadataId: pending.id, expectedRevision: '1', typeCode: 'UTILITY_BILL', fields })).status, 409, 'a stale revision is refused');

    const obligation = await db.obligation.findFirstOrThrow({ where: { documentId: bill.id }, include: { actions: { include: { events: { include: { reminders: true } } } } } });
    assert.deepEqual([obligation.status, obligation.metadataId, obligation.versionId, obligation.endDate.toISOString().slice(0, 10)], ['ACTIVE', pending.id, pending.versionId, '2027-03-15']);
    const [action] = obligation.actions;
    assert.deepEqual([action.kind, action.amount.toString(), action.currency, action.recurrence, action.timezone, action.leadMinutes], ['PAYMENT', '600000', 'VND', null, 'Asia/Ho_Chi_Minh', [10080, 4320, 0]]);
    assert.deepEqual(action.events.map((event) => [event.occurrenceKey, event.status]), [['2027-03-15', 'UPCOMING']]);
    assert.deepEqual(action.events[0].reminders.map((row) => [row.integrationId, row.leadMinutes, row.scheduledAt.toISOString(), row.status]).sort((x, y) => x[1] - y[1]), [
      [channel.id, 0, '2027-03-15T02:00:00.000Z', 'PENDING'], [channel.id, 4320, '2027-03-12T02:00:00.000Z', 'PENDING'], [channel.id, 10080, '2027-03-08T02:00:00.000Z', 'PENDING'],
    ]);
    const outbox = await db.outboxEvent.findMany({ where: { aggregateId: bill.id, eventType: 'document.extraction_confirmed' } });
    assert.equal(outbox.length, 1, 'the losing tab wrote nothing');
    assert.deepEqual(outbox[0].payload, { metadataId: pending.id, versionId: pending.versionId, typeCode: 'UTILITY_BILL', obligationCount: 1 });
    assert.equal((await db.document.findUniqueOrThrow({ where: { id: bill.id } })).typeCode, 'UTILITY_BILL');
    assert.ok(!(await request('/api/review?limit=50', { token: owner.token })).body.items.some((entry) => entry.documentId === bill.id));
    assert.equal((await request(`/api/documents/${bill.id}`, { token: owner.token })).body.extractionStatus, 'CONFIRMED');

    await db.event.update({ where: { id: action.events[0].id }, data: { status: 'DONE', completedAt: new Date() } });
    await db.reminder.updateMany({ where: { eventId: action.events[0].id }, data: { status: 'CANCELLED' } });
    const edited = await confirm({ metadataId: pending.id, expectedRevision: saved.confirmed.revision, typeCode: 'UTILITY_BILL', fields: { ...fields, dueDate: '2027-04-10' } });
    assert.equal(edited.status, 200);
    const again = await db.obligation.findMany({ where: { documentId: bill.id }, include: { actions: { include: { events: { orderBy: { occurrenceKey: 'asc' }, include: { reminders: true } } } } } });
    assert.deepEqual(again.map((row) => [row.id, row.status]), [[obligation.id, 'ACTIVE']], 're-confirming updates the obligation in place');
    assert.deepEqual(again[0].actions.map((row) => row.id), [action.id]);
    assert.deepEqual(again[0].actions[0].events.map((event) => [event.occurrenceKey, event.status, event.reminders.filter((row) => row.status === 'PENDING').length]), [['2027-03-15', 'DONE', 0], ['2027-04-10', 'UPCOMING', 3]], 'a finished occurrence is kept');
    assert.equal(await db.extractedMetadata.count({ where: { documentId: bill.id, status: 'CONFIRMED' } }), 1);

    const paid = await confirm({ metadataId: pending.id, expectedRevision: edited.body.confirmed.revision, typeCode: 'UTILITY_BILL', fields: { ...fields, dueDate: '2027-04-10', paymentStatus: 'PAID' } });
    assert.deepEqual([paid.status, paid.body.obligations], [200, []]);
    const cancelled = await db.obligation.findFirstOrThrow({ where: { id: obligation.id }, include: { actions: { include: { events: { include: { reminders: true } } } } } });
    assert.deepEqual([cancelled.status, cancelled.actions[0].status], ['CANCELLED', 'CANCELLED']);
    const upcoming = cancelled.actions[0].events.find((event) => event.occurrenceKey === '2027-04-10');
    assert.deepEqual([upcoming.status, upcoming.reminders.map((row) => row.status)], ['CANCELLED', ['CANCELLED', 'CANCELLED', 'CANCELLED']]);
    assert.equal((await request(`/api/documents/${bill.id}/extraction/run`, { method: 'POST', token: owner.token, body: {} })).status, 409, 'a confirmed document is edited, not re-run');

    const lease = `HỢP ĐỒNG THUÊ NHÀ C5. Bên cho thuê: Bà Lan. Giá thuê: 8.000.000 đồng/tháng, trả ngày 5 hằng tháng.\nThời hạn từ 15/01/2026 đến 14/01/2027, báo trước 30 ngày. ${randomUUID()}\n`;
    const rental = (await upload(owner, { name: 'hop-dong-c5.txt', data: text(lease) })).body.document;
    await eventually(async () => Boolean(await pendingOf(rental.id)), 'the lease should wait for review', 20_000);
    const proposal = await pendingOf(rental.id);
    assert.equal(proposal.typeCode, 'RENTAL_CONTRACT');
    const reject = (body) => request(`/api/documents/${rental.id}/extraction/reject`, { method: 'POST', token: owner.token, body });
    assert.equal((await reject({ metadataId: proposal.id, expectedRevision: '2' })).status, 409);
    const rejected = await reject({ metadataId: proposal.id, expectedRevision: '1' });
    assert.deepEqual([rejected.status, rejected.body.pending, rejected.body.document.typeCode], [200, null, 'OTHER']);
    assert.equal((await db.extractedMetadata.findUniqueOrThrow({ where: { id: proposal.id } })).status, 'REJECTED');
    assert.equal((await reject({ metadataId: proposal.id, expectedRevision: '2' })).status, 409, 'a handled suggestion cannot be rejected twice');

    const manualFields = { landlordName: 'Bà Lan', startDate: '2026-01-15', endDate: '2027-12-31', monthlyRent: 8000000, paymentDayOfMonth: 31, noticePeriodDays: 30 };
    const manual = (expectedRevision) => request(`/api/documents/${rental.id}/extraction/confirm`, { method: 'POST', token: owner.token, body: { metadataId: null, expectedRevision, typeCode: 'RENTAL_CONTRACT', fields: manualFields } });
    assert.equal((await manual('1')).status, 409, 'manual entry checks the document revision');
    const typed = await manual(rejected.body.document.revision);
    assert.equal(typed.status, 200);
    assert.deepEqual([typed.body.confirmed.modelId, typed.body.document.typeCode, typed.body.obligations.map((row) => row.sourceKey)], ['manual', 'RENTAL_CONTRACT', ['rent.contract_end', 'rent.periodic_payment']]);
    const today = schedule.todayIn('Asia/Ho_Chi_Minh', new Date());
    const expected = schedule.occurrences({ recurrence: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31', anchorDate: '2026-01-15', untilDate: '2027-12-31' }, today, schedule.addDays(today, 90));
    const rent = await db.action.findFirstOrThrow({ where: { obligation: { documentId: rental.id, sourceKey: 'rent.periodic_payment' } }, include: { events: { orderBy: { occurrenceKey: 'asc' }, include: { reminders: true } } } });
    assert.equal(rent.recurrence, 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31');
    assert.deepEqual(rent.events.map((event) => event.occurrenceKey), expected);
    assert.ok(expected.length >= 2 && expected.every((day) => day.endsWith('-31') || day.endsWith('-28') || day.endsWith('-29') || day.endsWith('-30')));
    const now = Date.now();
    const wanted = expected.flatMap((day) => [10080, 4320, 0].filter((lead) => schedule.reminderAt(day, lead, 'Asia/Ho_Chi_Minh').getTime() > now)).length;
    assert.equal(rent.events.flatMap((event) => event.reminders).length, wanted);
    assert.equal(rent.materializedUntil.toISOString().slice(0, 10), schedule.addDays(today, 90));
    const ending = await db.action.findMany({ where: { obligation: { documentId: rental.id, sourceKey: 'rent.contract_end' } }, orderBy: { anchorDate: 'asc' } });
    assert.deepEqual(ending.map((row) => [row.kind, row.anchorDate.toISOString().slice(0, 10)]), [['RENEWAL', '2027-12-01'], ['EXPIRY', '2027-12-31']]);

    const note = (await upload(owner, { name: 'ghi-chu-c5.txt', data: text(`Ghi chú đi chợ C5. ${randomUUID()}\n`) })).body.document;
    await eventually(async () => (await request(`/api/documents/${note.id}`, { token: owner.token })).body.typeCode === 'OTHER', 'the note should be OTHER', 20_000);
    const badRun = await request(`/api/documents/${note.id}/extraction/run`, { method: 'POST', token: owner.token, body: { typeCode: 'OTHER' } });
    assert.deepEqual([badRun.status, Boolean(badRun.body.fieldErrors?.typeCode)], [400, true]);
    const run = await request(`/api/documents/${note.id}/extraction/run`, { method: 'POST', token: owner.token, body: { typeCode: 'UTILITY_BILL' } });
    assert.deepEqual([run.status, run.body], [202, { queued: 'EXTRACT' }]);
    await eventually(async () => Boolean(await pendingOf(note.id)), 'a requested extraction should land in the queue', 20_000);
    assert.equal((await pendingOf(note.id)).typeCode, 'UTILITY_BILL');

    const inQueue = async () => (await request('/api/review?limit=50', { token: owner.token })).body.items.some((entry) => entry.documentId === note.id);
    assert.ok(await inQueue());
    assert.equal((await request(`/api/documents/${note.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.ok(!await inQueue(), 'a document in the trash leaves the queue');
    assert.equal((await request(`/api/documents/${note.id}/extraction`, { token: owner.token })).status, 404);
    const trashed = (await request('/api/trash', { token: owner.token })).body.items.find((entry) => entry.documentId === note.id);
    assert.equal((await request(`/api/trash/${trashed.id}/restore`, { method: 'POST', token: owner.token })).status, 200);
    assert.ok(await inQueue(), 'restoring brings the suggestion back');

    assert.equal((await request(`/api/documents/${rental.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    const binned = (await request('/api/trash', { token: owner.token })).body.items.find((entry) => entry.documentId === rental.id);
    assert.equal((await request(`/api/trash/${binned.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal(await db.reminder.count({ where: { event: { action: { obligation: { documentId: rental.id } } }, status: 'PENDING' } }), 0, 'purging cancels pending reminders at once');
    assert.equal(await db.event.count({ where: { action: { obligation: { documentId: rental.id } }, status: 'UPCOMING' } }), 0);
    for (const id of [bill.id, note.id]) {
      assert.equal((await request(`/api/documents/${id}`, { method: 'DELETE', token: owner.token })).status, 204);
    }
    await db.integration.update({ where: { id: channel.id }, data: { enabled: false } });
  });

  test('trash: a folder goes in as one item and comes back with exactly what went in with it; earlier deletes stay in the trash, like Windows', async () => {
    const user = await createUser('trash-folders');
    const folder = async (name, parentId = null) => (await request('/api/folders', { method: 'POST', token: user.token, body: { name, parentId } })).body.folder.id;
    const put = async (folderId, name) => {
      const form = new FormData();
      form.append('file', new Blob([text()], { type: 'text/plain' }), name);
      if (folderId) form.append('folderId', folderId);
      const response = await request('/api/documents', { method: 'POST', token: user.token, form });
      assert.equal(response.status, 201, name);
      return response.body.document.id;
    };
    const home = await folder('Nhà');
    const bills = await folder('Hóa đơn', home);
    const y2026 = await folder('2026', bills);
    const old = await folder('Cũ', home);
    const docs = { contract: await put(home, 'Hợp đồng.txt'), power: await put(bills, 'Điện.txt'), water: await put(y2026, 'Nước.txt'), junk: await put(bills, 'Nháp.txt'), loose: await put(null, 'Ngoài.txt') };
    for (const id of Object.values(docs)) await parsed(user, id, 30_000);

    assert.equal((await request(`/api/documents/${docs.junk}`, { method: 'DELETE', token: user.token })).status, 204);
    assert.deepEqual((await request(`/api/folders/${old}`, { method: 'DELETE', token: user.token })).body, { documentCount: 0, folderCount: 0 });
    assert.equal((await trashItem(user, 'DOCUMENT', 'Nháp')).location, 'Nhà › Hóa đơn');

    assert.equal((await request(`/api/folders/${home}`, { method: 'DELETE', token: users.a.token })).status, 404, 'other users cannot delete it');
    assert.equal((await request(`/api/folders/${home}`, { method: 'DELETE', token: user.token, requestOrigin: 'https://evil.example' })).status, 403);
    const removed = await request(`/api/folders/${home}`, { method: 'DELETE', token: user.token });
    assert.deepEqual([removed.status, removed.body], [200, { documentCount: 3, folderCount: 2 }], 'counts what was still live inside');
    assert.equal((await request(`/api/folders/${home}`, { method: 'DELETE', token: user.token })).status, 404);
    const item = await trashItem(user, 'FOLDER', 'Nhà');
    assert.deepEqual([item.documentCount, item.folderCount, item.location], [3, 2, null]);

    const tree = (await request('/api/folders', { token: user.token })).body;
    assert.deepEqual([tree.folders.length, tree.totalCount, tree.unfiledCount], [0, 1, 1]);
    assert.deepEqual((await request('/api/documents?limit=50', { token: user.token })).body.items.map((entry) => entry.id), [docs.loose]);
    assert.equal((await request(`/api/documents/${docs.contract}`, { token: user.token })).status, 404);
    for (const [path, method, payload] of [[`/api/folders/${bills}`, 'PATCH', { name: 'Đổi' }], ['/api/folders', 'POST', { name: 'Con', parentId: home }], [`/api/documents/${docs.loose}`, 'PATCH', { folderId: bills }]]) {
      assert.equal((await request(path, { method, token: user.token, body: payload })).status, 404, `${method} ${path} must not reach into the trash`);
    }
    const form = new FormData();
    form.append('file', new Blob([text()], { type: 'text/plain' }), 'vao-thu-muc-da-xoa.txt');
    form.append('folderId', home);
    assert.equal((await request('/api/documents', { method: 'POST', token: user.token, form })).status, 404);
    await assert.rejects(db.document.update({ where: { id: docs.loose }, data: { folderId: home } }), /deleted folder/);

    const twin = await folder('nhà');
    assert.equal((await request('/api/folders', { token: user.token })).body.folders[0].name, 'nhà', 'the name of a deleted folder is free');

    const child = await trashItem(user, 'DOCUMENT', 'Nháp');
    const lifted = await request(`/api/trash/${child.id}/restore`, { method: 'POST', token: user.token });
    assert.deepEqual([lifted.status, lifted.body.moved, lifted.body.folderId, lifted.body.location], [200, true, null, null], 'its folder is in the trash, so it lands outside');
    assert.equal((await request(`/api/documents/${docs.junk}`, { token: user.token })).body.folderId, null);

    const restored = await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: user.token });
    assert.deepEqual([restored.status, restored.body.kind, restored.body.name, restored.body.renamed, restored.body.moved], [200, 'FOLDER', 'Nhà (2)', true, false]);
    const after = (await request('/api/folders', { token: user.token })).body;
    const byId = Object.fromEntries(after.folders.map((entry) => [entry.id, entry]));
    assert.deepEqual([byId[home].name, byId[home].parentId, byId[bills].parentId, byId[y2026].parentId], ['Nhà (2)', null, home, bills], 'the tree deleted with the folder is back');
    assert.equal(byId[old], undefined, 'a subfolder deleted before the folder stays in the trash');
    assert.deepEqual([byId[home].documentCount, byId[bills].documentCount, byId[y2026].documentCount, byId[twin].documentCount], [1, 1, 1, 0]);
    const power = (await request(`/api/documents/${docs.power}`, { token: user.token })).body;
    assert.deepEqual([power.folderId, power.originalAvailable], [bills, true]);
    assert.deepEqual((await trashOf(user)).map((entry) => `${entry.kind}:${entry.name}`), ['FOLDER:Cũ'], 'an earlier delete keeps its own trash item');
    assert.equal((await request(`/api/documents/${docs.water}/original`, { token: user.token })).status, 200);

    const subfolder = await request(`/api/trash/${(await trashItem(user, 'FOLDER', 'Cũ')).id}/restore`, { method: 'POST', token: user.token });
    assert.deepEqual([subfolder.status, subfolder.body.moved, subfolder.body.folderId, subfolder.body.location], [200, false, old, 'Nhà (2)'], 'restored on its own, it goes back into its folder');
    assert.deepEqual(await trashOf(user), []);

    const box = await folder('Tạm');
    const note = await put(box, 'Ghi chú.txt');
    const memo = await put(box, 'Bản nháp.txt');
    for (const id of [note, memo]) await parsed(user, id, 30_000);
    assert.equal((await request(`/api/documents/${note}`, { method: 'DELETE', token: user.token })).status, 204);
    assert.deepEqual((await request(`/api/folders/${box}`, { method: 'DELETE', token: user.token })).body, { documentCount: 1, folderCount: 0 });
    const undo = await request(`/api/trash/${(await trashItem(user, 'FOLDER', 'Tạm')).id}/restore`, { method: 'POST', token: user.token });
    assert.equal(undo.status, 200, 'undo is a restore of the item just created');
    assert.equal((await request(`/api/documents/${memo}`, { token: user.token })).body.folderId, box);
    assert.equal((await request(`/api/documents/${note}`, { token: user.token })).status, 404, 'undoing the folder delete does not bring back the note deleted before');
    assert.deepEqual((await trashOf(user)).map((entry) => `${entry.kind}:${entry.name}`), ['DOCUMENT:Ghi chú']);

    assert.equal((await request(`/api/folders/${box}`, { method: 'DELETE', token: user.token })).status, 200);
    assert.equal((await request(`/api/trash/${(await trashItem(user, 'FOLDER', 'Tạm')).id}`, { method: 'DELETE', token: user.token })).status, 204);
    await eventually(gone(memo), 'purging the folder removes what went in with it');
    const orphan = await request(`/api/trash/${(await trashItem(user, 'DOCUMENT', 'Ghi chú')).id}/restore`, { method: 'POST', token: user.token });
    assert.deepEqual([orphan.status, orphan.body.moved, orphan.body.folderId], [200, true, null], 'a document deleted before survives the purge of its folder and lands at the nearest live level');
    assert.equal((await request(`/api/documents/${note}`, { token: user.token })).body.folderId, null);
    await eventually(async () => (await db.folder.count({ where: { id: box } })) === 0, 'the purged folder row goes once nothing points into it');
  });

  test('trash: permanent delete removes every row and stored file; expired items and "empty trash" go the same way', async () => {
    const user = await createUser('trash-purge');
    const body = text();
    const first = (await upload(user, { name: 'xoa-han.txt', data: body })).body.document;
    assert.equal((await parsed(user, first.id)).status, 'SUCCEEDED');
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: first.id } });
    const [copy] = await copiesOf(first.id);
    const metadata = await db.extractedMetadata.create({ data: {
      userId: user.id, documentId: first.id, versionId: version.id, modelId: 'test', promptVersion: 'p1', schemaVersion: 1,
      status: 'CONFIRMED', summary: 'Tóm tắt.', fields: { rent: '8000000' }, confirmedFields: { rent: '8000000' }, confirmedAt: new Date(),
    } });
    const obligation = await db.obligation.create({ data: {
      userId: user.id, documentId: first.id, versionId: version.id, metadataId: metadata.id, sourceKey: 'rent.monthly', title: 'Tiền thuê nhà',
    } });
    assert.equal((await request(`/api/documents/${first.id}`, { method: 'DELETE', token: user.token })).status, 204);
    const item = await trashItem(user, 'DOCUMENT', 'xoa-han');
    assert.equal((await request(`/api/trash/${item.id}`, { method: 'DELETE', token: user.token, requestOrigin: 'https://evil.example' })).status, 403);
    assert.equal((await request(`/api/trash/${item.id}`, { method: 'DELETE', token: user.token })).status, 204);
    assert.equal((await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: user.token })).status, 404, 'permanent means permanent');
    assert.equal((await request('/api/documents/usage', { token: user.token })).body.encryptedBytes, 0, 'quota is freed at once');
    assert.equal(await db.documentChunk.count({ where: { documentId: first.id } }), 0);
    await db.document.update({ where: { id: first.id }, data: { deletedAt: null } }).then(() => assert.fail('a purged document must not be restorable'), (error) => assert.match(String(error), /permanently deleted|P2025|not found/i));
    await eventually(gone(first.id), 'the document row should be deleted once its file is gone');
    assert.equal(await objectExists(copy.storageKey), false);
    assert.deepEqual([
      await db.fileCopy.count({ where: { id: copy.id } }), await db.documentVersion.count({ where: { sha256: sha256(body), userId: user.id } }),
      await db.extractedMetadata.count({ where: { id: metadata.id } }), await db.obligation.count({ where: { id: obligation.id } }),
      await db.aIJob.count({ where: { documentId: first.id } }),
    ], [0, 0, 0, 0, 0], 'no copy, hash, extracted data, obligation or job is left');
    const again = await upload(user, { name: 'xoa-han.txt', data: body });
    assert.deepEqual([again.status, again.body.duplicate, again.body.document.title], [201, false, 'xoa-han'], 'the file is unknown again');

    assert.equal((await request(`/api/documents/${again.body.document.id}`, { method: 'DELETE', token: user.token })).status, 204);
    const expiring = await trashItem(user, 'DOCUMENT', 'xoa-han');
    await db.trashItem.update({ where: { id: expiring.id }, data: { deletedAt: new Date(Date.now() - 31 * 86_400_000), expiresAt: new Date(Date.now() - 86_400_000) } });
    await eventually(gone(again.body.document.id), 'the worker should purge an item older than 30 days');
    assert.deepEqual(await trashOf(user), []);

    const box = (await request('/api/folders', { method: 'POST', token: user.token, body: { name: 'Hộp' } })).body.folder.id;
    const inner = (await request('/api/folders', { method: 'POST', token: user.token, body: { name: 'Trong', parentId: box } })).body.folder.id;
    const form = new FormData();
    form.append('file', new Blob([text()], { type: 'text/plain' }), 'trong-hop.txt');
    form.append('folderId', inner);
    const inside = (await request('/api/documents', { method: 'POST', token: user.token, form })).body.document.id;
    const outside = (await upload(user, { name: 'ngoai-hop.txt', data: text() })).body.document.id;
    const kept = (await upload(user, { name: 'giu-lai.txt', data: text() })).body.document.id;
    for (const id of [inside, outside, kept]) await parsed(user, id);
    assert.equal((await request(`/api/documents/${inside}`, { method: 'DELETE', token: user.token })).status, 204);
    assert.equal((await request(`/api/folders/${box}`, { method: 'DELETE', token: user.token })).status, 200);
    assert.equal((await request(`/api/documents/${outside}`, { method: 'DELETE', token: user.token })).status, 204);
    assert.equal((await trashOf(user)).length, 3);
    assert.equal((await request('/api/trash', { method: 'DELETE', token: users.a.token })).body.purged, 0, 'emptying is per user');
    const emptied = await request('/api/trash', { method: 'DELETE', token: user.token });
    assert.equal(emptied.status, 200);
    assert.ok(emptied.body.purged >= 3, `purged ${emptied.body.purged}`);
    assert.deepEqual(await trashOf(user), []);
    await eventually(async () => (await db.folder.count({ where: { userId: user.id } })) === 0 && (await db.document.count({ where: { userId: user.id } })) === 1,
      'folders, the documents inside and the deleted document should all be removed');
    const survivor = (await request(`/api/documents/${kept}`, { token: user.token })).body;
    assert.equal(survivor.originalAvailable, true, 'a document outside the trash keeps its file');
    await eventually(async () => (await db.fileCopy.count({ where: { userId: user.id, state: { not: 'DELETED' } } })) === 1, 'only the kept file should remain');
    const keptCopy = await db.fileCopy.findFirstOrThrow({ where: { userId: user.id, documentId: kept, state: 'AVAILABLE' } });
    assert.equal((await request('/api/documents/usage', { token: user.token })).body.encryptedBytes, Number(keptCopy.byteSize));
  });

  test('trash: a job cancelled just after the worker checked its lease never leaves the document "being read"', async () => {
    const { JobQueue } = await compiled('jobs/job-queue.service.js');
    const { ParseService } = await compiled('parsing/parse.service.js');
    const { RetentionService } = await compiled('retention/retention.service.js');
    await stopWorker();
    try {
      const doc = (await upload(users.c, { name: 'xoa-luc-bat-dau-doc.txt', data: text() })).body.document;
      const queue = new JobQueue(db);
      const claimed = await queue.claim(['PARSE'], 50);
      const job = claimed.find((entry) => entry.documentId === doc.id);
      assert.ok(job, 'the parse job is claimed');
      await db.aIJob.updateMany({
        where: { id: { in: claimed.filter((entry) => entry !== job).map((entry) => entry.id) } },
        data: { status: 'QUEUED', leaseOwner: null, leaseUntil: null, attempts: { decrement: 1 } },
      });
      const jobs = {
        extend: async (...args) => {
          const held = await queue.extend(...args);
          assert.equal((await request(`/api/documents/${doc.id}`, { method: 'DELETE', token: users.c.token })).status, 204);
          return held;
        },
        holds: (...args) => queue.holds(...args),
      };
      const parser = new ParseService(db, null, null, new RetentionService(db, null), jobs, { enabled: false });
      await assert.rejects(parser.handle(job), /LEASE_LOST/);
      const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc.id } });
      assert.equal(version.parseState, 'PENDING', 'the cancelled job must not mark the version as being read');
      assert.equal((await db.aIJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'CANCELLED');
      users.c.waiting = doc.id;
    } finally {
      startWorker();
    }
  });

  test('trash: a document deleted before it was read is not read in the trash, and is read once restored', async () => {
    const id = users.c.waiting;
    await delay(1_200);
    assert.equal(await db.documentChunk.count({ where: { documentId: id } }), 0, 'nothing is read while in the trash');
    assert.equal((await db.documentVersion.findFirstOrThrow({ where: { documentId: id } })).parseState, 'PENDING');
    const item = await trashItem(users.c, 'DOCUMENT', 'xoa-luc-bat-dau-doc');
    assert.equal((await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: users.c.token })).status, 200);
    assert.equal((await parsed(users.c, id, 30_000)).status, 'SUCCEEDED', 'reading resumes after the restore');
    assert.ok(await db.documentChunk.count({ where: { documentId: id } }) > 0);
  });

  test('duplicates: the server is asked first by hash, and an upload carries the choice: new or nothing', async () => {
    const user = await createUser('duplicates');
    users.dup = user;
    const folder = async (name) => (await request('/api/folders', { method: 'POST', token: user.token, body: { name } })).body.folder.id;
    const here = await folder('Hợp đồng');
    const there = await folder('Khác');
    const body = text();
    const hash = sha256(body);
    const check = async (folderId, token = user.token, extra = {}) => request('/api/documents/check', { method: 'POST', token, body: { sha256: hash, size: body.length, folderId, ...extra } });
    const put = async (folderId, fields = {}, name = 'thue-nha.txt') => {
      const form = new FormData();
      form.append('file', new Blob([body], { type: 'text/plain' }), name);
      if (folderId) form.append('folderId', folderId);
      for (const [key, value] of Object.entries(fields)) form.append(key, value);
      return request('/api/documents', { method: 'POST', token: user.token, form });
    };
    const count = () => db.document.count({ where: { userId: user.id } });
    assert.equal((await request('/api/documents/check', { method: 'POST', body: { sha256: hash, size: 1 } })).status, 401);
    for (const [bad, field] of [[{ sha256: 'xyz' }, 'sha256'], [{ sha256: hash.toUpperCase() }, 'sha256'], [{ size: 0 }, 'size'], [{ size: 51 * MiB }, 'size'], [{ folderId: 'root' }, 'folderId']]) {
      const response = await check(null, user.token, bad);
      assert.equal(response.status, 400, JSON.stringify(bad));
      assert.ok(response.body.fieldErrors?.[field], JSON.stringify(bad));
    }
    assert.deepEqual((await check(here)).body, { situation: 'new', primary: null, matches: [], options: [] });

    const first = await put(here);
    assert.deepEqual([first.status, first.body.duplicate, 'supplemented' in first.body, first.body.document.title], [201, false, false, 'thue-nha']);
    const doc = first.body.document.id;
    assert.equal((await parsed(user, doc)).status, 'SUCCEEDED');
    const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc } });
    await db.extractedMetadata.create({ data: {
      userId: user.id, documentId: doc, versionId: version.id, modelId: 'test', promptVersion: 'p1', schemaVersion: 1, fields: { rent: '8000000' },
    } });
    await eventually(async () => (await request(`/api/documents/${doc}/summary`, { token: user.token })).body.status === 'READY', 'the worker should summarise it');

    const same = (await check(here)).body;
    assertPrivate(same);
    assert.deepEqual([same.situation, same.options, same.matches.length], ['ask', ['new', 'skip'], 1]);
    assert.deepEqual(same.primary, { documentId: doc, title: 'thue-nha', folderId: here, location: 'Hợp đồng', state: 'full', sameFolder: true, trashId: null, trashFolder: null });
    const elsewhere = (await check(there)).body;
    assert.deepEqual([elsewhere.situation, elsewhere.primary.sameFolder, elsewhere.primary.location, elsewhere.options], ['ask', false, 'Hợp đồng', ['new', 'skip']]);
    assert.equal((await check(null, users.a.token)).body.situation, 'new', 'another user never learns the file exists');
    assert.equal((await check(here, user.token, { size: body.length + 1 })).body.situation, 'new', 'the size must match too');

    const before = await count();
    const blind = await put(there);
    assert.deepEqual([blind.status, blind.body.duplicate, blind.body.document.id, blind.body.conflict.situation, blind.body.conflict.options], [200, true, doc, 'ask', ['new', 'skip']],
      'an upload without a choice stores nothing and says what it found');
    assert.equal(await count(), before);

    const copy = await put(here, { onDuplicate: 'new' });
    assert.deepEqual([copy.status, copy.body.duplicate, copy.body.document.title, copy.body.renamed], [201, false, 'thue-nha (2)', true], '"upload as new" saves a second document with a suffix');
    const twin = copy.body.document.id;
    assert.notEqual(twin, doc);
    assert.equal((await check(here)).body.matches.length, 2, 'every place that has the file is listed');
    for (const fields of [{ onDuplicate: 'replace' }, { onDuplicate: 'supplement' }]) {
      const response = await put(here, fields);
      assert.equal(response.status, 400, JSON.stringify(fields));
      assert.ok(response.body.fieldErrors?.onDuplicate, JSON.stringify(fields));
    }
    assert.equal(await count(), before + 1, 'a rejected choice stores nothing');

    assert.equal((await request(`/api/documents/${twin}`, { method: 'DELETE', token: user.token })).status, 204);
    assert.equal((await request(`/api/documents/${doc}`, { method: 'DELETE', token: user.token })).status, 204);
    const binned = (await check(here)).body;
    assert.deepEqual([binned.situation, binned.options, binned.matches.map((match) => match.state)], ['ask', ['restore', 'new', 'skip'], ['trashed', 'trashed']]);
    assert.ok(binned.primary.trashId);
    const fresh = await put(here);
    assert.deepEqual([fresh.status, fresh.body.duplicate, fresh.body.document.title], [201, false, 'thue-nha'], 'the trash never blocks an upload; restoring is only offered before sending');
    assert.equal((await request(`/api/trash/${binned.primary.trashId}/restore`, { method: 'POST', token: user.token })).status, 200);
  });

  test('review: a file that went into the trash with its folder is still recognised, and the offer is to restore that folder', async () => {
    const user = users.dup;
    const data = Buffer.from(`Biên bản bàn giao nhà ${randomUUID()}`);
    const ask = (folderId) => request('/api/documents/check', { method: 'POST', token: user.token, body: { sha256: createHash('sha256').update(data).digest('hex'), size: data.length, folderId } });
    const box = (await request('/api/folders', { method: 'POST', token: user.token, body: { name: 'Nhà cũ', parentId: null } })).body.folder.id;
    const doc = (await upload(user, { name: 'ban-giao.txt', data })).body.document.id;
    assert.equal((await request(`/api/documents/${doc}`, { method: 'PATCH', token: user.token, body: { folderId: box } })).status, 200);
    await parsed(user, doc, 30_000);
    assert.equal((await request(`/api/folders/${box}`, { method: 'DELETE', token: user.token })).status, 200);
    const item = await trashItem(user, 'FOLDER', 'Nhà cũ');
    const found = (await ask(null)).body;
    assert.deepEqual([found.situation, found.options, found.primary.state, found.primary.trashId, found.primary.trashFolder],
      ['ask', ['restore', 'new', 'skip'], 'trashed', item.id, 'Nhà cũ']);
    assert.equal((await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: user.token })).status, 200);
    const back = (await ask(box)).body;
    assert.deepEqual([back.primary.documentId, back.primary.state, back.primary.sameFolder, back.primary.trashFolder], [doc, 'full', true, null]);
  });

  test('review: a document deleted and restored twice before it was read is still read', async () => {
    const { MaintenanceService } = await compiled('retention/maintenance.service.js');
    const maintenance = Object.assign(Object.create(MaintenanceService.prototype), { prisma: db, config: { ocr: {} } });
    await stopWorker();
    try {
      const doc = (await upload(users.c, { name: 'xoa-hai-lan.txt', data: text() })).body.document;
      const version = await db.documentVersion.findFirstOrThrow({ where: { documentId: doc.id } });
      const waiting = () => db.aIJob.count({ where: { versionId: version.id, kind: 'PARSE', status: 'QUEUED' } });
      for (const round of [1, 2, 3]) {
        assert.equal((await request(`/api/documents/${doc.id}`, { method: 'DELETE', token: users.c.token })).status, 204);
        assert.equal(await waiting(), 0, 'the job is cancelled while the document is in the trash');
        const item = await trashItem(users.c, 'DOCUMENT', 'xoa-hai-lan');
        assert.equal((await request(`/api/trash/${item.id}/restore`, { method: 'POST', token: users.c.token })).status, 200);
        await maintenance.resumeParsing();
        assert.equal(await waiting(), 1, `restore ${round} queues the read again`);
        await maintenance.resumeParsing();
        assert.equal(await waiting(), 1, 'and never twice');
      }
      users.c.twice = doc.id;
    } finally {
      startWorker();
    }
    assert.equal((await parsed(users.c, users.c.twice, 30_000)).status, 'SUCCEEDED');
  });

  test('review: rows of permanently deleted documents go even when the purge job itself never finished', async () => {
    const user = users.c;
    const doc = (await upload(user, { name: 'xoa-han-khi-job-chet.txt', data: text() })).body.document;
    await parsed(user, doc.id, 30_000);
    await stopWorker();
    try {
      assert.equal((await request(`/api/documents/${doc.id}`, { method: 'DELETE', token: user.token })).status, 204);
      const item = await trashItem(user, 'DOCUMENT', 'xoa-han-khi-job-chet');
      assert.equal((await request(`/api/trash/${item.id}`, { method: 'DELETE', token: user.token })).status, 204);
      const dead = await db.aIJob.updateMany({ where: { userId: user.id, kind: 'PURGE', status: 'QUEUED' }, data: { status: 'DEAD', finishedAt: new Date(), lastErrorCode: 'BLOB_DELETE_FAILED' } });
      assert.ok(dead.count > 0, 'the purge job is given up on');
    } finally {
      startWorker();
    }
    await eventually(gone(doc.id), 'housekeeping removes the rows once the stored files are gone', 15_000);
  });

  test('review: moving a folder counts subfolders still in the trash, and says so instead of failing', async () => {
    const user = users.dup;
    const make = async (name, parentId = null) => (await request('/api/folders', { method: 'POST', token: user.token, body: { name, parentId } })).body.folder.id;
    const tall = await make('Cao');
    const a = await make('a', tall);
    const b = await make('b', a);
    await make('c', b);
    const deep = await make('Q', await make('P'));
    assert.equal((await request(`/api/folders/${a}`, { method: 'DELETE', token: user.token })).status, 200);
    const move = () => request(`/api/folders/${tall}`, { method: 'PATCH', token: user.token, body: { parentId: deep } });
    const refused = await move();
    assert.equal(refused.status, 400, 'not a server error');
    assert.match(refused.body.fieldErrors.parentId, /thùng rác/);
    const item = await trashItem(user, 'FOLDER', 'a');
    assert.equal((await request(`/api/trash/${item.id}`, { method: 'DELETE', token: user.token })).status, 204);
    await eventually(async () => (await db.folder.count({ where: { id: a } })) === 0, 'the purged subfolders are removed');
    const moved = await move();
    assert.deepEqual([moved.status, moved.body.folder.parentId], [200, deep]);
  });

  test('DOCX preview: owners get escaped HTML under a sandbox policy; other files and users get 404', async () => {
    const docx = (await upload(users.c, { name: 'xem-truoc.docx', data: docxWith(['Hợp đồng thuê nhà', '&lt;script&gt;alert(1)&lt;/script&gt;', randomUUID()]) })).body.document;
    const preview = await request(`/api/documents/${docx.id}/preview`, { token: users.c.token });
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get('content-type'), /^text\/html; charset=utf-8/);
    assert.match(preview.headers.get('content-security-policy'), /default-src 'none'.*sandbox/);
    assert.equal(preview.headers.get('cache-control'), 'private, no-store');
    const html = preview.raw.toString('utf8');
    assert.ok(html.includes('<p>Hợp đồng thuê nhà</p>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.doesNotMatch(html, /<script/);
    assert.equal((await request(`/api/documents/${docx.id}/preview`, { token: users.a.token })).status, 404, 'other users');
    const txt = (await upload(users.c, { name: 'khong-phai-docx.txt', data: text() })).body.document;
    assert.equal((await request(`/api/documents/${txt.id}/preview`, { token: users.c.token })).status, 404, 'only DOCX');
    const broken = (await upload(users.c, { name: 'hong.docx', data: brokenDocx() })).body.document;
    assert.equal((await request(`/api/documents/${broken.id}/preview`, { token: users.c.token })).status, 422);
  });

  test('housekeeping: abandoned uploads are cleaned up', async () => {
    const user = await createUser('housekeeping');
    const abandoned = await db.document.create({ data: { userId: user.id, title: 'Bỏ dở', source: 'WEB_UPLOAD' } });
    const version = await db.documentVersion.create({ data: { userId: user.id, documentId: abandoned.id, number: 1, sha256: sha256('x'), byteSize: 1n, mimeType: 'text/plain', originalFilename: 'bo-do.txt', source: 'WEB_UPLOAD' } });
    const key = `encrypted/${user.id}/${randomUUID()}`;
    await storage.send(new S3.PutObjectCommand({ Bucket: s3.bucket, Key: key, Body: Buffer.from('partial') }));
    await db.fileCopy.create({ data: { userId: user.id, documentId: abandoned.id, versionId: version.id, kind: 'ENCRYPTED_COPY', state: 'UPLOADING', storageKey: key, contentType: 'application/octet-stream', byteSize: 7n, encryptionKeyRef: 'w1.it.x', createdAt: new Date(Date.now() - 2 * 3_600_000) } });
    await eventually(async () => (await db.document.count({ where: { id: abandoned.id } })) === 0, 'abandoned upload should be swept');
    assert.equal(await objectExists(key), false);
  });

  test('jobs: concurrent claims never share a job; retries back off; expired leases are fenced', async (t) => {
    await stopWorker();
    t.after(() => { if (!workerAlive()) startWorker(); });
    const { JobQueue } = await compiled('jobs/job-queue.service.js');
    const user = users.b;
    const ids = [];
    for (let index = 0; index < 8; index++) {
      ids.push((await db.aIJob.create({ data: { userId: user.id, kind: 'EXTRACT', idempotencyKey: `extract-test:${user.id}:${index}`, priority: 100, maxAttempts: 2 } })).id);
    }
    const one = new JobQueue(db);
    const two = new JobQueue(db);
    const [first, second] = await Promise.all([one.claim(['EXTRACT'], 4), two.claim(['EXTRACT'], 4)]);
    const claimed = [...first, ...second].map((job) => job.id).filter((id) => ids.includes(id));
    assert.equal(claimed.length, 8);
    assert.equal(new Set(claimed).size, 8, 'no job is claimed twice');
    const job = [...first, ...second].find((entry) => entry.id === ids[0]);
    const holder = first.includes(job) ? one : two;
    assert.equal(await holder.fail(job, 'TEST_FAILURE'), 'retry');
    const retried = await db.aIJob.findUniqueOrThrow({ where: { id: job.id } });
    assert.equal(retried.status, 'FAILED');
    assert.ok(retried.availableAt > new Date(), 'a failed job waits before retrying');
    await db.aIJob.update({ where: { id: job.id }, data: { availableAt: new Date() } });
    const [again] = await one.claim(['EXTRACT'], 1);
    assert.equal(again.id, job.id);
    assert.equal(again.attempts, 2);
    assert.equal(await one.fail(again, 'TEST_FAILURE'), 'dead', 'the last attempt goes to DEAD');
    const leased = [...first, ...second].find((entry) => entry.id === ids[1]);
    const owner = first.includes(leased) ? one : two;
    await db.aIJob.update({ where: { id: leased.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
    const thief = new JobQueue(db);
    const [taken] = await thief.claim(['EXTRACT'], 1);
    assert.equal(taken.id, leased.id, 'an expired lease is claimed again');
    assert.equal(await owner.complete(leased), false, 'the old owner can no longer complete it');
    assert.equal(await thief.complete(taken), true);
    await db.aIJob.deleteMany({ where: { userId: user.id } });
    startWorker();
  });

  test('key rotation: the worker re-wraps data keys under the new KEK and originals still download', async () => {
    const content = text();
    const doc = (await upload(users.c, { name: 'xoay-khoa.txt', data: content })).body.document;
    const [copy] = await copiesOf(doc.id);
    assert.match(copy.encryptionKeyRef, /^w1\.it\./);
    await stopWorker();
    await stopApi();
    fileKeks = `it2:${keks.it2},${kekId}:${keks[kekId]}`;
    await startApi();
    startWorker();
    users.c.token = (await request('/api/auth/login', { method: 'POST', body: { email: users.c.email, password } })).body.accessToken;
    await eventually(async () => (await db.fileCopy.findUniqueOrThrow({ where: { id: copy.id } })).encryptionKeyRef.startsWith('w1.it2.'), 'keys should be re-wrapped');
    const rewrapped = await db.fileCopy.findUniqueOrThrow({ where: { id: copy.id } });
    assert.equal(rewrapped.sha256, copy.sha256, 'the stored file itself is untouched');
    const download = await request(`/api/documents/${doc.id}/original`, { token: users.c.token });
    assert.equal(sha256(download.raw), sha256(content));
  });

  test('B5 filters: by file type, paginated and only for the owner; there is no status filter', async () => {
    const user = await createUser('filters');
    const ids = {};
    for (const [key, file] of [
      ['pdf', { name: 'doc.pdf', data: textPdf([[`Hop dong ${randomUUID()}`]]) }],
      ['docx', { name: 'doc.docx', data: docxWith([`Hợp đồng ${randomUUID()}`]) }],
      ['txt', { name: 'doc.txt', data: text() }],
      ['md', { name: 'doc.md', data: Buffer.from(`# Ghi chú ${randomUUID()}`) }],
      ['png', { name: 'anh.png', data: png() }],
      ['broken', { name: 'hong.pdf', data: pdf(4096) }],
    ]) {
      ids[key] = (await upload(user, file)).body.document.id;
      await delay(5);
    }
    for (const id of Object.values(ids)) await parsed(user, id, 30_000);
    const list = async (query) => {
      const response = await request(`/api/documents?${query}`, { token: user.token });
      assert.equal(response.status, 200, query);
      return response.body.items.map((item) => item.id);
    };
    assert.deepEqual(await list('type=pdf'), [ids.broken, ids.pdf]);
    assert.deepEqual(await list('type=docx'), [ids.docx]);
    assert.deepEqual(await list('type=txt'), [ids.txt]);
    assert.deepEqual(await list('type=md'), [ids.md]);
    assert.deepEqual(await list('type=image'), [ids.png]);
    const first = await request('/api/documents?type=pdf&limit=1', { token: user.token });
    assert.deepEqual(first.body.items.map((item) => item.id), [ids.broken]);
    assert.equal(typeof first.body.nextCursor, 'string');
    assert.deepEqual(await list(`type=pdf&limit=1&cursor=${first.body.nextCursor}`), [ids.pdf], 'the cursor keeps the filter');
    for (const query of ['type=png', 'type=jpg', 'status=read', 'type=PDF']) {
      const response = await request(`/api/documents?${query}`, { token: user.token });
      assert.equal(response.status, 400, query);
      assert.ok(response.body.fieldErrors?.[query.split('=')[0]], query);
    }
    assert.equal((await request(`/api/documents/${ids.pdf}`, { method: 'DELETE', token: user.token })).status, 204);
    assert.deepEqual(await list('type=pdf'), [ids.broken], 'a deleted document leaves every filtered list');
    const others = await request('/api/documents?type=pdf&limit=50', { token: users.b.token });
    assert.equal(others.body.items.some((item) => Object.values(ids).includes(item.id)), false);
  });

  test('folders: create, rename and move keep sibling names unique, the tree within 5 levels, and stay per user', async () => {
    const user = await createUser('folders');
    users.f = user;
    const api = (path, method, body, token = user.token) => request(`/api/folders${path}`, { method, token, body });
    assert.equal((await request('/api/folders')).status, 401);
    assert.equal((await request('/api/folders', { method: 'POST', token: user.token, body: { name: 'Sai nguồn' }, requestOrigin: 'https://evil.example' })).status, 403);

    const home = await api('', 'POST', { name: '  Nhà Cầu Giấy ', purpose: ' Giấy tờ căn nhà ở Cầu Giấy ' });
    assert.equal(home.status, 201);
    assert.deepEqual([home.body.folder.name, home.body.folder.purpose, home.body.folder.parentId, home.body.renamed], ['Nhà Cầu Giấy', 'Giấy tờ căn nhà ở Cầu Giấy', null, false]);
    assertPrivate(home.body);
    const twin = await api('', 'POST', { name: 'NHÀ CẦU GIẤY' });
    assert.deepEqual([twin.body.folder.name, twin.body.renamed], ['NHÀ CẦU GIẤY (2)', true], 'a sibling with the same name gets a suffix');
    const third = await api('', 'POST', { name: 'nhà cầu giấy' });
    assert.equal(third.body.folder.name, 'nhà cầu giấy (3)');
    const bills = await api('', 'POST', { name: 'Hóa đơn', parentId: home.body.folder.id });
    assert.deepEqual([bills.body.folder.name, bills.body.folder.parentId], ['Hóa đơn', home.body.folder.id]);
    assert.equal((await api('', 'POST', { name: 'hoá đơn', parentId: home.body.folder.id })).body.folder.name, 'hoá đơn (2)', 'the tone position does not make a new name');
    assert.equal((await api('', 'POST', { name: 'Hóa đơn' })).body.renamed, false, 'the same name is free one level up');

    for (const name of ['', '   ', 'a/b', 'a\\b', 'x'.repeat(101), 42]) {
      const bad = await api('', 'POST', { name });
      assert.equal(bad.status, 400, String(name));
      assert.ok(bad.body.fieldErrors?.name, String(name));
    }
    assert.ok((await api('', 'POST', { name: 'Dài', purpose: 'x'.repeat(501) })).body.fieldErrors?.purpose);
    assert.equal((await api('', 'POST', { name: 'Thừa trường', color: 'red' })).status, 400);
    assert.equal((await api('', 'POST', { name: 'Cha sai', parentId: 'not-a-uuid' })).status, 400);
    const foreign = await api('', 'POST', { name: 'Trong thư mục người khác', parentId: home.body.folder.id }, users.b.token);
    assert.equal(foreign.status, 404);
    assert.ok(foreign.body.fieldErrors?.parentId);

    const chain = [home.body.folder.id, bills.body.folder.id];
    for (let level = 3; level <= 5; level++) {
      const next = await api('', 'POST', { name: `Cấp ${level}`, parentId: chain.at(-1) });
      assert.equal(next.status, 201, `level ${level}`);
      chain.push(next.body.folder.id);
    }
    const sixth = await api('', 'POST', { name: 'Cấp 6', parentId: chain[4] });
    assert.equal(sixth.status, 400);
    assert.match(sixth.body.fieldErrors.parentId, /5 cấp/);

    const renamed = await api(`/${twin.body.folder.id}`, 'PATCH', { name: 'Xe máy', purpose: 'Đăng ký, bảo hiểm xe' });
    assert.deepEqual([renamed.status, renamed.body.folder.name, renamed.body.folder.purpose, renamed.body.renamed], [200, 'Xe máy', 'Đăng ký, bảo hiểm xe', false]);
    assert.equal((await api(`/${twin.body.folder.id}`, 'PATCH', { name: 'xe máy' })).body.folder.name, 'xe máy', 'changing only the case of its own name needs no suffix');
    assert.equal((await api(`/${twin.body.folder.id}`, 'PATCH', { purpose: null })).body.folder.purpose, null);
    assert.equal((await api(`/${twin.body.folder.id}`, 'PATCH', { purpose: '' })).body.folder.name, 'xe máy');
    const clash = await api(`/${third.body.folder.id}`, 'PATCH', { name: 'Xe Máy' });
    assert.deepEqual([clash.body.folder.name, clash.body.renamed], ['Xe Máy (2)', true]);
    assert.equal((await api(`/${twin.body.folder.id}`, 'PATCH', {})).status, 400);
    assert.equal((await api(`/${twin.body.folder.id}`, 'PATCH', { name: 'a/b' })).status, 400);
    assert.equal((await api(`/${twin.body.folder.id}`, 'PATCH', { name: 'Của tôi' }, users.b.token)).status, 404, 'other users cannot rename it');
    assert.equal((await api(`/${randomUUID()}`, 'PATCH', { name: 'Không có' })).status, 404);

    for (const target of [home.body.folder.id, chain[4]]) {
      const loop = await api(`/${home.body.folder.id}`, 'PATCH', { parentId: target });
      assert.equal(loop.status, 400);
      assert.match(loop.body.fieldErrors.parentId, /chính nó/);
    }
    const tooDeep = await api(`/${home.body.folder.id}`, 'PATCH', { parentId: twin.body.folder.id });
    assert.equal(tooDeep.status, 400, 'a 5-level subtree cannot go under another folder');
    assert.match(tooDeep.body.fieldErrors.parentId, /5 cấp/);
    assert.equal((await api(`/${twin.body.folder.id}`, 'PATCH', { parentId: chain[4] })).status, 400);
    assert.equal((await api(`/${twin.body.folder.id}`, 'PATCH', { parentId: randomUUID() })).status, 404);
    const moved = await api(`/${twin.body.folder.id}`, 'PATCH', { parentId: chain[3] });
    assert.deepEqual([moved.status, moved.body.folder.parentId], [200, chain[3]]);
    const lifted = await api(`/${chain[4]}`, 'PATCH', { parentId: null });
    assert.deepEqual([lifted.status, lifted.body.folder.parentId, lifted.body.folder.name], [200, null, 'Cấp 5']);
    const sameName = await api('', 'POST', { name: 'Cấp 5', parentId: home.body.folder.id });
    const collided = await api(`/${sameName.body.folder.id}`, 'PATCH', { parentId: null });
    assert.deepEqual([collided.body.folder.name, collided.body.renamed], ['Cấp 5 (2)', true], 'moving next to a folder with the same name adds a suffix');

    const tree = await api('', 'GET');
    assert.equal(tree.status, 200);
    assert.equal(tree.body.folders.length, 10);
    assert.ok(tree.body.folders.every((folder) => folder.documentCount === 0));
    assert.deepEqual([tree.body.unfiledCount, tree.body.totalCount], [0, 0]);
    assert.equal((await api('', 'GET', undefined, users.b.token)).body.folders.some((folder) => tree.body.folders.some((mine) => mine.id === folder.id)), false);
    users.f.folders = { home: home.body.folder.id, bills: bills.body.folder.id };
  });

  test('folders: documents upload into, move between and are listed by folder; names stay unique inside each folder', async () => {
    const user = users.f;
    const { home, bills } = user.folders;
    const patch = (id, body, token = user.token) => request(`/api/documents/${id}`, { method: 'PATCH', token, body });
    const uploadTo = (folderId, name, token = user) => {
      const form = new FormData();
      form.append('file', new Blob([text()], { type: 'text/plain' }), name);
      if (folderId) form.append('folderId', folderId);
      return request('/api/documents', { method: 'POST', token: token.token, form });
    };

    const first = await uploadTo(bills, 'Tiền điện.txt');
    assert.deepEqual([first.status, first.body.document.title, first.body.document.folderId, first.body.renamed], [201, 'Tiền điện', bills, false]);
    const second = await uploadTo(bills, 'tiền điện.txt');
    assert.deepEqual([second.status, second.body.document.title, second.body.renamed], [201, 'tiền điện (2)', true], 'same name, different content: saved with a suffix');
    const elsewhere = await uploadTo(home, 'Tiền điện.txt');
    assert.deepEqual([elsewhere.body.document.title, elsewhere.body.renamed], ['Tiền điện', false], 'the name is free in another folder');
    const loose = await uploadTo(null, 'Tiền điện.txt');
    assert.deepEqual([loose.body.document.title, loose.body.document.folderId], ['Tiền điện', null]);

    const before = await documentCount(user);
    const stolen = await uploadTo(bills, 'cua-nguoi-khac.txt', users.b);
    assert.equal(stolen.status, 404, 'uploading into another user\'s folder');
    assert.ok(stolen.body.fieldErrors?.folderId);
    assert.equal((await uploadTo(randomUUID(), 'khong-co-thu-muc.txt')).status, 404);
    assert.equal((await uploadTo('not-a-uuid', 'sai.txt')).status, 400);
    assert.equal(await documentCount(user), before);
    assert.equal(await db.fileCopy.count({ where: { userId: users.b.id, state: 'UPLOADING' } }), 0);

    const same = await Promise.all(Array.from({ length: 4 }, () => uploadTo(home, 'Biên bản.txt')));
    assert.deepEqual(same.map((result) => result.status), [201, 201, 201, 201]);
    assert.deepEqual(same.map((result) => result.body.document.title).sort(), ['Biên bản', 'Biên bản (2)', 'Biên bản (3)', 'Biên bản (4)'], 'concurrent uploads never share a name');

    const ids = async (query) => {
      const response = await request(`/api/documents?limit=50&${query}`, { token: user.token });
      assert.equal(response.status, 200, query);
      return response.body.items.map((item) => item.id).sort();
    };
    assert.deepEqual(await ids(`folder=${bills}`), [first.body.document.id, second.body.document.id].sort());
    assert.deepEqual(await ids('folder=none'), [loose.body.document.id]);
    assert.deepEqual(await ids(`folder=${bills}&type=pdf`), []);
    assert.deepEqual(await ids(`folder=${bills.toUpperCase()}&type=txt`), [first.body.document.id, second.body.document.id].sort());
    assert.equal((await ids('type=txt')).length, 8, 'without a folder every document is listed');
    assert.deepEqual(await ids(`folder=${randomUUID()}`), []);
    const badFolder = await request('/api/documents?folder=root', { token: user.token });
    assert.equal(badFolder.status, 400);
    assert.ok(badFolder.body.fieldErrors?.folder);
    assert.equal((await request(`/api/documents?folder=${bills}`, { token: users.b.token })).body.items.length, 0, 'another user sees nothing in it');

    const renamed = await patch(first.body.document.id, { title: '  Hóa đơn điện tháng 10  ' });
    assert.deepEqual([renamed.status, renamed.body.document.title, renamed.body.renamed], [200, 'Hóa đơn điện tháng 10', false]);
    assert.equal(renamed.body.document.file.name, 'Tiền điện.txt', 'the uploaded file name is kept');
    assert.ok(new Date(renamed.body.document.updatedAt) > new Date(first.body.document.updatedAt));
    assertPrivate(renamed.body);
    const clash = await patch(second.body.document.id, { title: 'HOÁ ĐƠN ĐIỆN THÁNG 10' });
    assert.deepEqual([clash.body.document.title, clash.body.renamed], ['HOÁ ĐƠN ĐIỆN THÁNG 10 (2)', true]);
    assert.equal((await patch(first.body.document.id, { title: 'hóa đơn điện tháng 10' })).body.renamed, false, 'its own name in another case is not a clash');
    for (const body of [{ title: '   ' }, { title: 'x'.repeat(256) }, { title: 5 }, {}, { folderId: 'none' }, { privacyLevel: 'ENCRYPTED_COPY' }]) {
      assert.equal((await patch(first.body.document.id, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await patch(first.body.document.id, { title: 'Của tôi' }, users.b.token)).status, 404, 'other users cannot rename it');
    assert.equal((await patch(first.body.document.id, { folderId: randomUUID() })).status, 404);
    const otherFolder = (await request('/api/folders', { method: 'POST', token: users.b.token, body: { name: 'Của B' } })).body.folder.id;
    assert.equal((await patch(first.body.document.id, { folderId: otherFolder })).status, 404, 'a document cannot move into another user\'s folder');

    const download = await request(`/api/documents/${first.body.document.id}/original`, { token: user.token });
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), new RegExp(encodeURIComponent('hóa đơn điện tháng 10.txt')), 'the download is named after the display name');

    const moved = await patch(elsewhere.body.document.id, { folderId: null });
    assert.deepEqual([moved.status, moved.body.document.folderId, moved.body.document.title, moved.body.renamed], [200, null, 'Tiền điện (2)', true], 'moving next to a document with the same name adds a suffix');
    const back = await patch(elsewhere.body.document.id, { folderId: bills, title: 'Tiền nước' });
    assert.deepEqual([back.body.document.folderId, back.body.document.title, back.body.renamed], [bills, 'Tiền nước', false]);

    const tree = (await request('/api/folders', { token: user.token })).body;
    const count = (id) => tree.folders.find((folder) => folder.id === id).documentCount;
    assert.deepEqual([count(bills), count(home), tree.unfiledCount, tree.totalCount], [3, 4, 1, 8]);
    assert.equal((await request(`/api/documents/${second.body.document.id}`, { method: 'DELETE', token: user.token })).status, 204);
    const after = (await request('/api/folders', { token: user.token })).body;
    assert.equal(after.folders.find((folder) => folder.id === bills).documentCount, 2, 'deleted documents are not counted');
    const reuse = await patch(first.body.document.id, { title: 'HOÁ ĐƠN ĐIỆN THÁNG 10 (2)' });
    assert.equal(reuse.body.renamed, false, 'the name of a deleted document is free again');
  });

  test('sorting: by upload time, update time or name, each with its own cursor pagination', async () => {
    const user = users.f;
    const folder = (await request('/api/folders', { method: 'POST', token: user.token, body: { name: 'Sắp xếp' } })).body.folder.id;
    const ids = {};
    for (const name of ['Chuối', 'an', 'Bưởi', 'Ăn', 'cam']) {
      const form = new FormData();
      form.append('file', new Blob([text()], { type: 'text/plain' }), `${name}.txt`);
      form.append('folderId', folder);
      ids[name] = (await request('/api/documents', { method: 'POST', token: user.token, form })).body.document.id;
      await delay(5);
    }
    for (const id of Object.values(ids)) await parsed(user, id);
    await delay(20);
    assert.equal((await request(`/api/documents/${ids.an}`, { method: 'PATCH', token: user.token, body: { title: 'An' } })).status, 200);
    const names = Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, name]));
    const pages = async (sort, limit = 2) => {
      const seen = [];
      let cursor = null;
      do {
        const response = await request(`/api/documents?folder=${folder}&limit=${limit}${sort ? `&sort=${sort}` : ''}${cursor ? `&cursor=${cursor}` : ''}`, { token: user.token });
        assert.equal(response.status, 200, `${sort} ${cursor}`);
        assert.ok(response.body.items.length <= limit);
        seen.push(...response.body.items.map((item) => names[item.id]));
        cursor = response.body.nextCursor;
      } while (cursor);
      return seen;
    };
    assert.deepEqual(await pages(undefined), ['cam', 'Ăn', 'Bưởi', 'an', 'Chuối']);
    assert.deepEqual(await pages('created'), ['cam', 'Ăn', 'Bưởi', 'an', 'Chuối']);
    assert.equal((await pages('updated'))[0], 'an', 'the renamed document was updated last');
    assert.equal((await pages('updated')).length, 5);
    const byName = await pages('name');
    assert.deepEqual([...byName].sort(), ['an', 'Bưởi', 'Chuối', 'cam', 'Ăn'].sort(), 'every document appears exactly once across pages');
    assert.equal(byName.length, 5);
    assert.ok(byName.indexOf('Bưởi') < byName.indexOf('cam') && byName.indexOf('cam') < byName.indexOf('Chuối'), byName.join(','));
    assert.deepEqual(await pages('name-desc'), [...byName].reverse());
    assert.deepEqual(await pages('name', 1), byName, 'one per page gives the same order');
    const first = await request(`/api/documents?folder=${folder}&limit=2&sort=name`, { token: user.token });
    for (const query of ['sort=size', `sort=created&cursor=${first.body.nextCursor}`, `sort=name&cursor=${Buffer.from(`!!|${randomUUID()}`).toString('base64url')}`]) {
      const bad = await request(`/api/documents?folder=${folder}&${query}`, { token: user.token });
      assert.equal(bad.status, 400, query);
      assert.ok(bad.body.fieldErrors?.sort || bad.body.fieldErrors?.cursor, query);
    }
  });

  test('organize: auto-organized uploads go into a matching folder, unsure ones wait for review, related loose ones become a new folder; accept, reject and undo are for the owner only', async () => {
    const owner = users.g;
    const auto = { fields: { autoOrganize: 'true' } };
    const doc = async (id) => (await request(`/api/documents/${id}`, { token: owner.token })).body;
    const view = async () => (await request('/api/organize', { token: owner.token })).body;
    const folder = (await request('/api/folders', { method: 'POST', token: owner.token, body: { name: 'Giải tích 2' } })).body.folder;
    const other = (await request('/api/folders', { method: 'POST', token: owner.token, body: { name: 'Khác' } })).body.folder;

    const refused = await upload(owner, { name: 'giai-tich-x.txt', data: text() }, { fields: { autoOrganize: 'true', folderId: folder.id } });
    assert.equal(refused.status, 400);
    assert.ok(refused.body.fieldErrors.autoOrganize);

    const bt1 = (await upload(owner, { name: 'giai-tich-bt1.txt', data: text() }, auto)).body.document;
    const plain = (await upload(owner, { name: 'giai-tich-plain.txt', data: text() })).body.document;
    assert.deepEqual([bt1.organizing, plain.organizing], [true, false]);
    await eventually(async () => (await doc(bt1.id)).folderId === folder.id, 'a sure match should be moved without asking', 30_000);
    assert.equal((await doc(bt1.id)).organizing, false);
    let state = await view();
    assertPrivate(state);
    const moved = state.recent.find((item) => item.documentId === bt1.id);
    assert.deepEqual([moved.folderId, moved.folderPath, moved.reason, moved.title], [folder.id, 'Giải tích 2', 'Cùng môn Giải tích 2.', 'giai-tich-bt1']);

    const unsure = [];
    for (const name of ['giai-tich-chua-chac-1.txt', 'giai-tich-chua-chac-2.txt']) unsure.push((await upload(owner, { name, data: text() }, auto)).body.document.id);
    const lake = [];
    for (const name of ['da-lat-1.txt', 'da-lat-2.txt']) lake.push((await upload(owner, { name, data: text() }, auto)).body.document.id);
    await eventually(async () => {
      state = await view();
      return state.waiting === 0 && state.review.length === 2 && state.review.every((group) => group.items.length === 2);
    }, 'unsure matches and the new-folder group should wait for review', 30_000);
    const existing = state.review.find((group) => group.kind === 'EXISTING');
    const fresh = state.review.find((group) => group.kind === 'NEW');
    assert.deepEqual([existing.folderId, existing.folderPath, existing.items.map((item) => item.documentId).sort()], [folder.id, 'Giải tích 2', [...unsure].sort()]);
    assert.deepEqual([fresh.name, fresh.parentId, typeof fresh.groupKey, fresh.items.map((item) => item.documentId).sort()], ['Chuyến đi Đà Lạt', null, 'string', [...lake].sort()]);
    assert.equal(existing.groupKey, null);
    assert.equal((await doc(plain.id)).folderId, null, 'uploads without the option are never touched');
    assert.equal((await doc(unsure[0])).folderId, null, 'unsure matches stay where they are');

    const first = existing.items.find((item) => item.documentId === unsure[0]).suggestionId;
    const second = existing.items.find((item) => item.documentId === unsure[1]).suggestionId;
    const [lakeKeep, lakeOther] = fresh.items;
    const confirm = (items, extra = {}, token = owner.token, requestOrigin = undefined) =>
      request('/api/organize/confirm', { method: 'POST', token, body: { items, ...extra }, ...(requestOrigin ? { requestOrigin } : {}) });
    const stranger = users.a;
    assert.equal((await confirm([{ suggestionId: first, action: 'suggested' }], {}, stranger.token)).status, 404);
    assert.equal((await request('/api/organize/undo', { method: 'POST', token: stranger.token, body: { suggestionIds: [first] } })).status, 404);
    assert.deepEqual((await request('/api/organize', { token: stranger.token })).body, { waiting: 0, review: [], recent: [] });
    assert.equal((await confirm([{ suggestionId: first, action: 'suggested' }], {}, owner.token, 'https://evil.example')).status, 403);
    assert.equal((await confirm([{ suggestionId: first, action: 'folder' }])).status, 400, 'choosing a folder needs its id');
    const badName = await confirm([{ suggestionId: lakeKeep.suggestionId, action: 'suggested' }], { newFolders: [{ groupKey: fresh.groupKey, name: 'a/b' }] });
    assert.deepEqual([badName.status, Boolean(badName.body.fieldErrors?.name)], [400, true]);

    const race = await Promise.all([1, 2].map(() => confirm([{ suggestionId: first, action: 'suggested' }])));
    assert.deepEqual(race.map((response) => response.status).sort(), [200, 409], 'two tabs confirming the same file: one wins');
    assert.equal((await doc(unsure[0])).folderId, folder.id);

    const confirmed = await confirm([
      { suggestionId: second, action: 'skip' },
      { suggestionId: lakeKeep.suggestionId, action: 'suggested' },
      { suggestionId: lakeOther.suggestionId, action: 'folder', folderId: other.id },
    ], { newFolders: [{ groupKey: fresh.groupKey, name: '  Đà Lạt 2026 ', parentId: null }] });
    assert.deepEqual([confirmed.status, confirmed.body], [200, { moved: 2, skipped: 1 }]);
    assert.equal((await doc(unsure[1])).folderId, null, 'a skipped file stays where it is');
    const created = await db.folder.findFirstOrThrow({ where: { userId: owner.id, name: 'Đà Lạt 2026', deletedAt: null } });
    assert.equal(created.parentId, null);
    assert.deepEqual([(await doc(lakeKeep.documentId)).folderId, (await doc(lakeOther.documentId)).folderId], [created.id, other.id], 'each file goes where the user chose');
    const statuses = await db.folderSuggestion.findMany({ where: { id: { in: [second, lakeKeep.suggestionId, lakeOther.suggestionId] } }, select: { id: true, status: true } });
    const statusOf = (id) => statuses.find((row) => row.id === id).status;
    assert.deepEqual([statusOf(second), statusOf(lakeKeep.suggestionId), statusOf(lakeOther.suggestionId)], ['REJECTED', 'ACCEPTED', 'REJECTED']);
    assert.deepEqual((await view()).review, [], 'nothing left to review');

    assert.equal((await request(`/api/documents/${bt1.id}`, { method: 'PATCH', token: owner.token, body: { folderId: other.id } })).status, 200);
    const late = await request('/api/organize/undo', { method: 'POST', token: owner.token, body: { suggestionIds: [moved.suggestionId] } });
    assert.deepEqual([late.status, late.body], [200, { undone: 0, skipped: 1 }], 'a file the user moved since is left alone');
    assert.equal((await doc(bt1.id)).folderId, other.id);
    assert.equal((await request(`/api/documents/${bt1.id}`, { method: 'PATCH', token: owner.token, body: { folderId: folder.id } })).status, 200);

    const bt2 = (await upload(owner, { name: 'giai-tich-bt2.txt', data: text() }, auto)).body.document;
    await eventually(async () => (await doc(bt2.id)).folderId === folder.id, 'the second exercise should be moved too', 30_000);
    const again = (await view()).recent.find((item) => item.documentId === bt2.id);
    const undone = await request('/api/organize/undo', { method: 'POST', token: owner.token, body: { suggestionIds: [again.suggestionId] } });
    assert.deepEqual(undone.body, { undone: 1, skipped: 0 });
    assert.equal((await doc(bt2.id)).folderId, null);
    assert.equal((await db.folderSuggestion.findUniqueOrThrow({ where: { id: again.suggestionId } })).status, 'UNDONE');
    assert.equal((await view()).recent.some((item) => item.documentId === bt2.id), false, 'an undone move is no longer listed');
    assert.ok(await db.documentEmbedding.count({ where: { documentId: bt2.id } }), 'documents carry a vector');

    assert.equal((await request('/api/organize/run', { method: 'POST', token: stranger.token, body: { documentIds: [plain.id] } })).status, 404);
    assert.deepEqual(
      (await request('/api/organize/run', { method: 'POST', token: owner.token, body: { documentIds: [bt1.id] } })).body,
      { queued: 0, skipped: 1 },
      'already filed documents are skipped',
    );
    const triggered = await request('/api/organize/run', { method: 'POST', token: owner.token, body: { documentIds: [plain.id] } });
    assert.deepEqual([triggered.status, triggered.body], [200, { queued: 1, skipped: 0 }]);
    await eventually(async () => (await doc(plain.id)).folderId === folder.id, 'on-demand organize moves an existing unfiled document', 30_000);

    const trashedPending = (await upload(owner, { name: 'giai-tich-chua-chac-xoa.txt', data: text() }, auto)).body.document.id;
    await eventually(async () => (await view()).review.some((group) => group.items.some((item) => item.documentId === trashedPending)),
      'pending suggestion created before trashing', 30_000);
    assert.equal((await request(`/api/documents/${trashedPending}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal(await db.folderSuggestion.count({ where: { documentId: trashedPending, status: 'PENDING' } }), 0, 'trashing closes pending suggestions');
  });

  test('F1/F2 search: accent-insensitive keywords over title, confirmed fields and text; filters, folders, paging; per user and trash-aware', async () => {
    const owner = await createUser('search-owner');
    const stranger = await createUser('search-other');
    const marker = `zq${randomUUID().slice(0, 8)}`;
    const search = (params, user = owner) => request(`/api/search?${new URLSearchParams({ mode: 'keyword', ...params })}`, { token: user.token });
    const ids = (response) => response.body.items.map((item) => item.document.id);
    const bill = (await upload(owner, { name: 'tien-dien.txt', data: text(`HÓA ĐƠN TIỀN ĐIỆN C-SEARCH tháng 10/2026.\nTổng tiền thanh toán: 523.000 VNĐ. ${marker}\n`) })).body.document;
    const note = (await upload(owner, { name: 'ghi-chu.txt', data: text(`Biên bản đặt cọc căn hộ số 12, mã khách hàng PD0123456. Tiền cọc hoàn trả trong 15 ngày. ${marker}\n`) })).body.document;
    const foreign = (await upload(stranger, { name: 'nguoi-khac.txt', data: text(`Biên bản đặt cọc của người khác, mã PD0123999. ${marker}\n`) })).body.document;
    for (const [user, doc] of [[owner, bill], [owner, note], [stranger, foreign]]) assert.equal((await parsed(user, doc.id, 30_000)).status, 'SUCCEEDED');

    const pendingOf = () => db.extractedMetadata.findFirst({ where: { documentId: bill.id, status: 'PENDING' } });
    await eventually(async () => Boolean(await pendingOf()), 'the bill should wait for review', 20_000);
    const pending = await pendingOf();
    const confirmed = await request(`/api/documents/${bill.id}/extraction/confirm`, {
      method: 'POST', token: owner.token,
      body: { metadataId: pending.id, expectedRevision: pending.revision.toString(), typeCode: 'UTILITY_BILL',
        fields: { ...pending.fields, providerName: 'Điện lực Hoàn Kiếm', dueDate: '2027-02-10', totalAmount: 750000 } },
    });
    assert.equal(confirmed.status, 200);
    const [row] = await db.$queryRaw`SELECT "counterparty", "minAmount"::float8 AS "minAmount", "currency" FROM "DocumentSearch" WHERE "documentId" = ${bill.id}::uuid`;
    assert.equal(row.counterparty, 'Điện lực Hoàn Kiếm');
    assert.equal(Number(row.minAmount), 750000);
    assert.equal(row.currency, 'VND');

    const plain = await search({ q: 'dat coc' });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get('cache-control'), 'no-store');
    assert.deepEqual(ids(plain), [note.id]);
    const hit = plain.body.items[0];
    assert.equal(hit.match.source, 'chunk');
    assert.ok(hit.match.chunkId);
    assert.deepEqual(hit.match.highlights.map(([a, b]) => hit.match.snippet.slice(a, b)), ['đặt', 'cọc', 'cọc']);
    assert.deepEqual(hit.matchedBy, ['keyword']);
    assertPrivate(plain.body);
    assert.deepEqual(ids(await search({ q: 'ĐẶT CỌC' })), [note.id]);
    assert.deepEqual(ids(await search({ q: 'đặt cọc' }, stranger)), [foreign.id], 'each user only sees their own documents');
    assert.deepEqual(ids(await search({ q: 'pd0123' })), [note.id], 'the last word matches as a prefix');
    const party = await search({ q: 'dien luc hoan kiem' });
    assert.deepEqual(ids(party), [bill.id]);
    assert.equal(party.body.items[0].match.source, 'fields');
    assert.ok(party.body.items[0].match.snippet.includes('Điện lực Hoàn Kiếm'));
    const titled = await search({ q: 'tien dien' });
    assert.equal(ids(titled)[0], bill.id, 'a title match ranks first');
    assert.equal(titled.body.items[0].titleHighlights.length, 2);
    assert.equal((await request('/api/search?q=x')).status, 401);

    const only = async (params, expected, message) => assert.deepEqual(ids(await search({ q: marker, ...params })).sort(), [...expected].sort(), message);
    await only({}, [bill.id, note.id]);
    await only({ docType: 'UTILITY_BILL' }, [bill.id]);
    await only({ amountMin: '700000' }, [bill.id]);
    await only({ amountMin: '800000' }, []);
    await only({ amountMax: '700000' }, []);
    await only({ currency: 'USD' }, []);
    await only({ dateFrom: '2027-02-01', dateTo: '2027-02-28' }, [bill.id], 'business dates are the confirmed due/start/end dates');
    await only({ dateFrom: '2027-03-01' }, []);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
    await only({ dateFrom: today, dateTo: today, dateScope: 'uploaded' }, [bill.id, note.id]);
    await only({ counterparty: 'HOAN KIEM' }, [bill.id]);
    await only({ fileType: 'pdf' }, []);
    await only({ fileType: 'txt' }, [bill.id, note.id]);
    const unfiltered = await search({ docType: 'UTILITY_BILL' });
    assert.deepEqual(ids(unfiltered), [bill.id], 'filters work without a keyword');

    const folder = async (name, parentId = null) => (await request('/api/folders', { method: 'POST', token: owner.token, body: { name, parentId } })).body.folder.id;
    const parent = await folder(`Nhà ${marker}`);
    const child = await folder('Đặt cọc', parent);
    assert.equal((await request(`/api/documents/${note.id}`, { method: 'PATCH', token: owner.token, body: { folderId: child } })).status, 200);
    await only({ folderId: parent }, [note.id], 'a folder includes its subfolders');
    await only({ folderId: 'none' }, [bill.id]);
    const otherFolder = (await request('/api/folders', { method: 'POST', token: stranger.token, body: { name: 'Riêng' } })).body.folder.id;
    await only({ folderId: otherFolder }, [], 'another user folder finds nothing');

    for (const [params, field] of [
      [{ dateFrom: '2027-02-10', dateTo: '2027-02-01' }, 'dateTo'], [{ amountMin: '10', amountMax: '5' }, 'amountMax'], [{ amountMin: '-1' }, 'amountMin'],
      [{ q: 'x'.repeat(301) }, 'q'], [{ cursor: 'bm90LWEtY3Vyc29y' }, 'cursor'], [{ fileType: 'exe' }, 'fileType'], [{ folderId: 'abc' }, 'folderId'],
    ]) {
      const bad = await search(params);
      assert.equal(bad.status, 400, JSON.stringify(params));
      assert.ok(bad.body.fieldErrors?.[field], `${field} error for ${JSON.stringify(params)}`);
    }

    const first = await search({ q: marker, limit: '1' });
    assert.equal(first.body.totalHint, 2);
    assert.ok(first.body.nextCursor);
    const second = await search({ q: marker, limit: '1', cursor: first.body.nextCursor });
    assert.equal(second.body.nextCursor, null);
    assert.deepEqual([...ids(first), ...ids(second)].sort(), [bill.id, note.id].sort());
    assert.equal((await search({ q: 'khac', limit: '1', cursor: first.body.nextCursor })).status, 400, 'a cursor belongs to its own query');
    const newest = await search({ limit: '1' });
    assert.equal(ids(newest)[0], note.id);
    assert.ok(ids(await search({ limit: '1', cursor: newest.body.nextCursor })).includes(bill.id));

    assert.deepEqual(ids(await search({ q: 'pd0123' })), [note.id]);

    assert.equal((await request(`/api/documents/${bill.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.deepEqual(ids(await search({ q: 'hoan kiem' })), [], 'documents in the trash are not searched');
    const binned = (await request('/api/trash', { token: owner.token })).body.items.find((entry) => entry.documentId === bill.id);
    assert.equal((await request(`/api/trash/${binned.id}/restore`, { method: 'POST', token: owner.token })).status, 200);
    assert.deepEqual(ids(await search({ q: 'hoan kiem' })), [bill.id]);

    assert.equal((await request(`/api/documents/${note.id}`, { method: 'PATCH', token: owner.token, body: { title: 'Hợp đồng gửi xe' } })).status, 200);
    assert.deepEqual(ids(await search({ q: 'gui xe' })), [note.id], 'renaming updates the index at once');
    await db.$executeRaw`DELETE FROM "DocumentSearch" WHERE "documentId" = ${note.id}::uuid`;
    await eventually(async () => (await db.$queryRaw`SELECT 1 FROM "DocumentSearch" WHERE "documentId" = ${note.id}::uuid`).length === 1, 'maintenance rebuilds a missing index row');
  });

  test('search improvements: typo tolerance from the user own words, sort with paging, folder path in the index', async () => {
    const owner = await createUser('search-plus');
    const stranger = await createUser('search-plus-other');
    const marker = `zp${randomUUID().slice(0, 8)}`;
    const search = (params, user = owner) => request(`/api/search?${new URLSearchParams({ mode: 'keyword', ...params })}`, { token: user.token });
    const ids = (response) => response.body.items.map((item) => item.document.id);
    const contract = (await upload(owner, { name: 'hop-dong-thue-nha.txt', data: text(`Hợp đồng thuê nhà ${marker}. Bên A cho thuê căn hộ tầng 3.\n`) })).body.document;
    const warranty = (await upload(owner, { name: 'phieu-bao-hanh.txt', data: text(`Phiếu bảo hành laptop Dell ${marker}, 24 tháng.\n`) })).body.document;
    const chapter = (await upload(owner, { name: 'chapter1.txt', data: text(`Gradient descent and loss functions ${marker}.\n`) })).body.document;
    const foreign = (await upload(stranger, { name: 'rieng.txt', data: text(`Ghi chép riêng về máy ảnh ${randomUUID()}.\n`) })).body.document;
    const mine = [contract, warranty, chapter];
    for (const [user, doc] of [...mine.map((doc) => [owner, doc]), [stranger, foreign]]) assert.equal((await parsed(user, doc.id, 30_000)).status, 'SUCCEEDED');
    await eventually(async () => (await db.aIJob.count({ where: { documentId: { in: mine.map((doc) => doc.id) }, status: { in: ['QUEUED', 'RUNNING'] } } })) === 0,
      'background jobs settle', 40_000);

    const typo = await search({ q: 'hop dogn thue' });
    assert.equal(typo.status, 200);
    assert.deepEqual(ids(typo), [contract.id], 'a swapped letter still finds the contract');
    assert.deepEqual(typo.body.corrections, [{ from: 'dogn', to: 'dong' }]);
    assert.deepEqual(ids(await search({ q: 'bao hanh laptpo' })), [warranty.id]);
    assert.deepEqual(ids(await search({ q: 'laptpo' })), [warranty.id], 'the last word is fixed too when no word starts with it');
    const exact = await search({ q: 'hop dong thue' });
    assert.deepEqual(exact.body.corrections, [], 'words that exist are never corrected');
    assert.ok(exact.body.items[0].score > typo.body.items[0].score, 'an exact match scores above a corrected one');
    const theirs = await search({ q: 'laptpo' }, stranger);
    assert.deepEqual(ids(theirs), [], 'another user never gets corrections from my words');
    assert.deepEqual(theirs.body.corrections, []);

    await db.$executeRaw`UPDATE "DocumentSearch" SET "minAmount" = 5000000, "maxAmount" = 5000000, "currency" = 'VND', "updatedAt" = now() + interval '1 hour' WHERE "documentId" = ${contract.id}::uuid`;
    await db.$executeRaw`UPDATE "DocumentSearch" SET "minAmount" = 300000, "maxAmount" = 300000, "currency" = 'VND', "updatedAt" = now() + interval '1 hour' WHERE "documentId" = ${warranty.id}::uuid`;
    const walk = async (params) => {
      const seen = [];
      let cursor;
      for (let page = 0; page < 5; page++) {
        const response = await search({ ...params, limit: '1', ...(cursor ? { cursor } : {}) });
        assert.equal(response.status, 200, JSON.stringify(params));
        seen.push(...ids(response));
        cursor = response.body.nextCursor;
        if (!cursor) break;
      }
      return seen;
    };
    const [c, w, h] = [contract.id, warranty.id, chapter.id];
    assert.deepEqual(await walk({ q: marker, sort: 'oldest' }), [c, w, h]);
    assert.deepEqual(await walk({ q: marker, sort: 'newest' }), [h, w, c]);
    assert.deepEqual(await walk({ q: marker, sort: 'amountDesc' }), [c, w, h], 'documents without an amount come last');
    assert.deepEqual(await walk({ q: marker, sort: 'amountAsc' }), [w, c, h]);
    assert.deepEqual(await walk({ sort: 'oldest' }), [c, w, h], 'sorting works without a keyword');
    assert.deepEqual(await walk({ sort: 'amountDesc' }), [c, w, h]);
    assert.deepEqual(await walk({ q: marker, sort: 'amountDesc', mode: 'hybrid' }), [c, w, h], 'hybrid results are sorted too');
    const sorted = await search({ q: marker, sort: 'oldest', limit: '1' });
    assert.equal((await search({ q: marker, sort: 'newest', limit: '1', cursor: sorted.body.nextCursor })).status, 400, 'a cursor belongs to its sort');
    assert.equal((await search({ sort: 'price' })).body.fieldErrors?.sort !== undefined, true);

    const folder = async (name, parentId = null) => (await request('/api/folders', { method: 'POST', token: owner.token, body: { name, parentId } })).body.folder.id;
    const study = await folder(`Học tập ${marker}`);
    const ml = await folder('Học sâu', study);
    assert.deepEqual(ids(await search({ q: 'hoc sau' })), []);
    assert.equal((await request(`/api/documents/${chapter.id}`, { method: 'PATCH', token: owner.token, body: { folderId: ml } })).status, 200);
    assert.deepEqual(ids(await search({ q: 'hoc sau' })), [h], 'moving a document indexes its folder path');
    assert.deepEqual(ids(await search({ q: `hoc tap ${marker}` })), [h], 'parent folder names count too');
    assert.equal((await request(`/api/folders/${ml}`, { method: 'PATCH', token: owner.token, body: { name: 'Thị giác máy tính' } })).status, 200);
    assert.deepEqual(ids(await search({ q: 'thi giac may tinh' })), [h], 'renaming a folder reindexes its documents');
    assert.deepEqual(ids(await search({ q: 'hoc sau' })), [], 'the old folder name is gone');
    const archive = await folder('Lưu trữ cũ');
    assert.equal((await request(`/api/folders/${study}`, { method: 'PATCH', token: owner.token, body: { parentId: archive } })).status, 200);
    assert.deepEqual(ids(await search({ q: 'luu tru cu' })), [h], 'moving a parent folder reindexes documents in its subfolders');
    assert.deepEqual(ids(await search({ q: 'luu tru cu' }, stranger)), []);
  });

  test('F3 hybrid search: chunk vectors find a reworded query, per user, trash-aware, rebuilt by maintenance', async () => {
    const owner = await createUser('hybrid-owner');
    const stranger = await createUser('hybrid-other');
    const search = (params, user = owner) => request(`/api/search?${new URLSearchParams(params)}`, { token: user.token });
    const ids = (response) => response.body.items.map((item) => item.document.id);
    const body = `Phụ lục hợp đồng: khoản ký quỹ 20.000.000 VNĐ được hoàn lại khi trả mặt bằng. ${randomUUID()}\n`;
    const deposit = (await upload(owner, { name: 'phu-luc.txt', data: text(body) })).body.document;
    const other = (await upload(owner, { name: 'lich-hoc.txt', data: text(`Lịch học tiếng Anh thứ Ba. ${randomUUID()}\n`) })).body.document;
    const foreign = (await upload(stranger, { name: 'cua-nguoi-khac.txt', data: text(body) })).body.document;
    for (const [user, doc] of [[owner, deposit], [owner, other], [stranger, foreign]]) assert.equal((await parsed(user, doc.id, 30_000)).status, 'SUCCEEDED');
    const vectors = (documentId) => db.$queryRaw`SELECT "chunkId", "model", "versionId" FROM "ChunkEmbedding" WHERE "documentId" = ${documentId}::uuid`;
    await eventually(async () => (await vectors(deposit.id)).length > 0 && (await vectors(foreign.id)).length > 0, 'chunks get vectors', 30_000);
    const [vector] = await vectors(deposit.id);
    assert.equal(vector.model, 'fake-embed');
    const chunk = await db.documentChunk.findUnique({ where: { id: vector.chunkId } });
    assert.equal(chunk.versionId, vector.versionId);

    assert.deepEqual(ids(await search({ q: 'bảo chứng', mode: 'keyword' })), [], 'the words never appear in the text');
    const found = await search({ q: 'bảo chứng' });
    assert.equal(found.status, 200);
    assert.equal(found.body.mode, 'hybrid');
    assert.equal(found.body.semanticDegraded, false);
    assert.deepEqual(ids(found), [deposit.id], 'meaning finds the deposit note, never the other user copy or an unrelated note');
    assert.deepEqual(found.body.items[0].matchedBy, ['semantic']);
    assert.equal(found.body.items[0].match.source, 'chunk');
    assert.equal(found.body.items[0].match.chunkId, vector.chunkId);
    assert.ok(found.body.items[0].match.snippet.includes('ký quỹ'));
    assertPrivate(found.body);
    assert.deepEqual(ids(await search({ q: 'bảo chứng' }, stranger)), [foreign.id]);
    const both = await search({ q: 'ký quỹ' });
    assert.equal(ids(both)[0], deposit.id);
    assert.deepEqual(both.body.items[0].matchedBy, ['keyword', 'semantic'], 'found by both branches');
    assert.deepEqual(ids(await search({ q: 'bảo chứng', docType: 'UTILITY_BILL' })), [], 'filters apply to the meaning branch too');
    const paged = await search({ q: 'ký quỹ', limit: '1' });
    if (paged.body.nextCursor) assert.equal((await search({ q: 'ký quỹ', limit: '1', cursor: paged.body.nextCursor, mode: 'keyword' })).status, 400);

    await db.$executeRaw`DELETE FROM "ChunkEmbedding" WHERE "documentId" = ${deposit.id}::uuid`;
    await eventually(async () => (await vectors(deposit.id)).length > 0, 'maintenance embeds the missing chunks again', 30_000);
    assert.deepEqual(ids(await search({ q: 'bảo chứng' })), [deposit.id]);

    assert.equal((await request(`/api/documents/${deposit.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    const binned = (await request('/api/trash', { token: owner.token })).body.items.find((entry) => entry.documentId === deposit.id);
    assert.equal((await request(`/api/trash/${binned.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal((await vectors(deposit.id)).length, 0, 'deleting for good removes the chunk vectors');
  });

  test('Q&A: answers cite the owner chunks, follow-ups are rewritten, strangers get 404, trash and purge are respected, and the hourly limit applies', async () => {
    const owner = await createUser('qa-owner');
    const stranger = await createUser('qa-other');
    const body = `Phụ lục hợp đồng: khoản ký quỹ 20.000.000 VNĐ được hoàn lại khi trả mặt bằng. ${randomUUID()}\n`;
    const deposit = (await upload(owner, { name: 'phu-luc-qa.txt', data: text(body) })).body.document;
    const other = (await upload(owner, { name: 'lich-hoc-qa.txt', data: text(`Lịch học tiếng Anh thứ Ba. ${randomUUID()}\n`) })).body.document;
    const foreign = (await upload(stranger, { name: 'phu-luc-khac.txt', data: text(body) })).body.document;
    for (const [user, doc] of [[owner, deposit], [owner, other], [stranger, foreign]]) assert.equal((await parsed(user, doc.id, 30_000)).status, 'SUCCEEDED');
    const vectors = (documentId) => db.$queryRaw`SELECT "chunkId" FROM "ChunkEmbedding" WHERE "documentId" = ${documentId}::uuid`;
    await eventually(async () => (await vectors(deposit.id)).length > 0 && (await vectors(other.id)).length > 0 && (await vectors(foreign.id)).length > 0, 'chunks get vectors', 30_000);
    const answered = async (user, turn) => {
      let current = turn;
      await eventually(async () => {
        current = (await request(`/api/questions/${turn.id}`, { token: user.token })).body.turn;
        return current.status !== 'PENDING';
      }, 'the worker should answer', 30_000);
      return current;
    };

    const created = await request('/api/conversations', { method: 'POST', token: owner.token, body: { question: 'Khoản bảo chứng là bao nhiêu?' } });
    assert.equal(created.status, 202);
    assert.equal(created.headers.get('cache-control'), 'no-store');
    assert.equal(created.body.turn.status, 'PENDING');
    assert.equal(created.body.conversation.title, 'Khoản bảo chứng là bao nhiêu?');
    assert.equal(created.body.conversation.scope.scope, 'ALL');
    const conversationId = created.body.conversation.id;
    const first = await answered(owner, created.body.turn);
    assert.equal(first.status, 'ANSWERED');
    assert.equal(first.answer, 'Khoản ký quỹ là 20.000.000 VNĐ [1].');
    assert.equal(first.citations.length, 1);
    assert.equal(first.citations[0].documentId, deposit.id, 'never the other user copy');
    assert.equal(first.citations[0].source, 'chunk');
    assert.equal(first.citations[0].quote, 'khoản ký quỹ 20.000.000 VNĐ');
    const cited = await db.documentChunk.findUnique({ where: { id: first.citations[0].chunkId } });
    assert.equal(cited.userId, owner.id);
    assertPrivate(first);

    const follow = await request(`/api/conversations/${conversationId}/messages`, { method: 'POST', token: owner.token, body: { question: 'Khi nào được hoàn lại?' } });
    assert.equal(follow.status, 202);
    assert.equal(follow.body.turn.turnNumber, 2);
    const second = await answered(owner, follow.body.turn);
    assert.equal(second.status, 'ANSWERED');
    assert.equal(second.citations[0].quote, 'được hoàn lại khi trả mặt bằng');
    const stored = await db.question.findUnique({ where: { id: second.id } });
    assert.equal(stored.rewrittenQuery, 'Khoản ký quỹ trong phụ lục hợp đồng được hoàn lại khi nào?');
    assert.deepEqual(stored.citedDocumentIds, [deposit.id]);
    const rewriteRequest = aiRequests.find((sent) => String(sent.messages?.[0]?.content ?? '').includes('viết lại câu hỏi cuối cùng'));
    assert.ok(String(rewriteRequest.messages[1].content).includes('Khoản bảo chứng là bao nhiêu?'), 'the rewrite sees the previous turn');

    const detail = await request(`/api/conversations/${conversationId}`, { token: owner.token });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.turns.map((turn) => turn.turnNumber), [1, 2]);
    for (const path of [`/api/conversations/${conversationId}`, `/api/questions/${first.id}`]) {
      assert.equal((await request(path, { token: stranger.token })).status, 404);
    }
    assert.equal((await request(`/api/conversations/${conversationId}/messages`, { method: 'POST', token: stranger.token, body: { question: 'Tiền cọc?' } })).status, 404);
    assert.equal((await request(`/api/questions/${first.id}/retry`, { method: 'POST', token: stranger.token })).status, 404);
    assert.equal((await request(`/api/conversations/${conversationId}`, { method: 'PATCH', token: stranger.token, body: { title: 'x' } })).status, 404);
    assert.equal((await request(`/api/conversations/${conversationId}`, { method: 'DELETE', token: stranger.token })).status, 404);
    assert.equal((await request('/api/conversations', { method: 'POST', token: stranger.token, body: { question: 'Tiền cọc?', scope: 'DOCUMENT', documentId: deposit.id } })).status, 404);
    assert.deepEqual((await request('/api/conversations', { token: stranger.token })).body.items, []);
    const list = await request('/api/conversations', { token: owner.token });
    assert.deepEqual(list.body.items.map((item) => item.id), [conversationId]);
    assert.equal(list.body.quota.limit, 40);
    assert.equal(list.body.quota.used, 2);

    const outside = await request('/api/conversations', { method: 'POST', token: owner.token, body: { question: 'Thủ đô của Pháp là gì?' } });
    const refused = await answered(owner, outside.body.turn);
    assert.equal(refused.status, 'NOT_FOUND');
    assert.deepEqual(refused.citations, []);

    const scoped = await request('/api/conversations', { method: 'POST', token: owner.token, body: { question: 'Khoản ký quỹ bao nhiêu?', scope: 'DOCUMENT', documentId: deposit.id } });
    assert.equal(scoped.status, 202);
    assert.equal(scoped.body.conversation.scope.label, deposit.title);
    assert.equal((await answered(owner, scoped.body.turn)).status, 'ANSWERED');
    const renamed = await request(`/api/conversations/${scoped.body.conversation.id}`, { method: 'PATCH', token: owner.token, body: { title: '  Ký quỹ  ' } });
    assert.equal(renamed.body.title, 'Ký quỹ');

    assert.equal((await request(`/api/documents/${deposit.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal((await request(`/api/conversations/${scoped.body.conversation.id}/messages`, { method: 'POST', token: owner.token, body: { question: 'Còn gì nữa?' } })).status, 409);
    const afterTrash = await request('/api/conversations', { method: 'POST', token: owner.token, body: { question: 'Khoản bảo chứng là bao nhiêu?' } });
    assert.equal((await answered(owner, afterTrash.body.turn)).status, 'NOT_FOUND', 'a document in the trash is never used');
    assert.equal((await request(`/api/conversations/${conversationId}`, { token: owner.token })).status, 200, 'history stays while the document can still be restored');

    const binned = (await request('/api/trash', { token: owner.token })).body.items.find((entry) => entry.documentId === deposit.id);
    assert.equal((await request(`/api/trash/${binned.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal((await request(`/api/conversations/${conversationId}`, { token: owner.token })).status, 404, 'a conversation whose answers cited the purged document is gone');
    assert.equal((await request(`/api/conversations/${scoped.body.conversation.id}`, { token: owner.token })).status, 404);
    assert.equal(await db.question.count({ where: { citedDocumentIds: { has: deposit.id } } }), 0);
    assert.equal((await request(`/api/conversations/${outside.body.conversation.id}`, { token: owner.token })).status, 200, 'unrelated history is kept');
    assert.equal((await request(`/api/conversations/${outside.body.conversation.id}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal(await db.question.count({ where: { id: refused.id } }), 0);

    await db.aIJob.createMany({
      data: Array.from({ length: 40 }, (_, index) => ({ userId: stranger.id, kind: 'ANSWER', status: 'SUCCEEDED', finishedAt: new Date(), idempotencyKey: `answer:limit:${stranger.id}:${index}`, payload: {} })),
    });
    const orphanConversation = await db.conversation.create({ data: { userId: owner.id, title: 'Treo' } });
    const orphan = await db.question.create({ data: { userId: owner.id, conversationId: orphanConversation.id, turnNumber: 1, question: 'Câu hỏi mất job?' } });
    await db.$executeRaw`UPDATE "Question" SET "updatedAt" = now() - interval '10 minutes' WHERE "id" = ${orphan.id}::uuid`;
    await eventually(async () => (await db.question.findUnique({ where: { id: orphan.id } })).status === 'FAILED', 'maintenance fails a question whose job is gone', 15_000);
    const failedTurn = (await request(`/api/questions/${orphan.id}`, { token: owner.token })).body.turn;
    assert.equal(failedTurn.errorCode, 'AI_UNAVAILABLE');
    const retried = await request(`/api/questions/${orphan.id}/retry`, { method: 'POST', token: owner.token });
    assert.equal(retried.status, 202);
    assert.equal(retried.body.turn.status, 'PENDING');
    assert.equal((await request(`/api/questions/${orphan.id}/retry`, { method: 'POST', token: owner.token })).status, 409, 'only a failed turn can be retried');
    await answered(owner, retried.body.turn);

    const limited = await request('/api/conversations', { method: 'POST', token: stranger.token, body: { question: 'Khoản ký quỹ bao nhiêu?' } });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal(await db.conversation.count({ where: { userId: stranger.id } }), 0);
  });

  test('E1/E4/E5 tasks: confirmed obligations show up as tasks; complete, reopen, skip, snooze and edits are revision-guarded, per user, trash-aware; time zone and the 90-day window move reminders', async () => {
    const owner = await createUser('tasks');
    const stranger = users.a;
    const schedule = await compiled('obligations/schedule.js');
    const zone = 'Asia/Ho_Chi_Minh';
    const today = schedule.todayIn(zone, new Date());
    const day = (offset) => schedule.addDays(today, offset);
    const pendingOf = (documentId) => db.extractedMetadata.findFirst({ where: { documentId, status: 'PENDING' } });
    const api = (path, method = 'GET', body, token = owner.token) => request(path, { method, body, token });

    const bill = (await upload(owner, { name: 'hoa-don-tasks.txt', data: text(`HÓA ĐƠN TIỀN ĐIỆN CT tháng 11/2026.\nTổng tiền thanh toán: 734.500 VNĐ.\nHạn thanh toán: 15/11/2026. ${randomUUID()}\n`) })).body.document;
    const lease = (await upload(owner, { name: 'hop-dong-tasks.txt', data: text(`HỢP ĐỒNG THUÊ NHÀ C5 (việc cần làm). Bên cho thuê: Bà Lan. Giá thuê: 8.000.000 đồng/tháng, trả ngày 5 hằng tháng.\nThời hạn từ 15/01/2026 đến 14/01/2028, báo trước 30 ngày. ${randomUUID()}\n`) })).body.document;
    await eventually(async () => Boolean(await pendingOf(bill.id)) && Boolean(await pendingOf(lease.id)), 'both documents should wait for review', 30_000);
    const billPending = await pendingOf(bill.id);
    const leasePending = await pendingOf(lease.id);
    const confirm = (document, metadata, typeCode, fields) => api(`/api/documents/${document.id}/extraction/confirm`, 'POST', { metadataId: metadata.id, expectedRevision: metadata.revision.toString(), typeCode, fields });
    assert.equal((await confirm(bill, billPending, 'UTILITY_BILL', { ...billPending.fields, dueDate: day(3), totalAmount: 734500, paymentStatus: 'UNPAID' })).status, 200);
    assert.equal((await confirm(lease, leasePending, 'RENTAL_CONTRACT', {
      landlordName: 'Bà Lan', startDate: '2026-01-15', endDate: '2028-01-14', monthlyRent: 8000000, paymentDayOfMonth: 5, noticePeriodDays: 30,
    })).status, 200);

    const listed = await api(`/api/events?from=${today}&to=${day(90)}&limit=100`);
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assertPrivate(listed.body);
    const billTask = listed.body.items.find((item) => item.obligation.documentId === bill.id);
    assert.deepEqual([billTask.dueDate, billTask.status, billTask.action.kind, billTask.action.amount, billTask.action.currency, billTask.obligation.docType, billTask.obligation.documentTitle],
      [day(3), 'UPCOMING', 'PAYMENT', 734500, 'VND', 'UTILITY_BILL', bill.title]);
    const rentTasks = listed.body.items.filter((item) => item.obligation.documentId === lease.id && item.action.kind === 'PAYMENT');
    assert.ok(rentTasks.length >= 2 && rentTasks.every((item) => item.dueDate.endsWith('-05') && item.action.recurrence === 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=5'));
    assert.deepEqual(listed.body.items.map((item) => item.dueDate), [...listed.body.items.map((item) => item.dueDate)].sort(), 'sorted by due date');
    assert.equal(listed.body.summary.hasChannel, false);
    assert.ok(listed.body.summary.dueThisWeek >= 1);
    assert.ok(listed.body.summary.totalsByCurrency.some((row) => row.currency === 'VND' && row.amount >= 734500));
    const count = (await api('/api/events/count')).body;
    assert.deepEqual(count, { overdue: listed.body.summary.overdue, dueThisWeek: listed.body.summary.dueThisWeek });

    const firstPage = await api(`/api/events?from=${today}&to=${day(90)}&limit=1`);
    const secondPage = await api(`/api/events?from=${today}&to=${day(90)}&limit=1&cursor=${firstPage.body.nextCursor}`);
    assert.notEqual(firstPage.body.items[0].id, secondPage.body.items[0].id, 'cursor pages do not repeat');
    assert.equal((await api('/api/events?status=CANCELLED')).status, 400);
    assert.ok((await api('/api/events?limit=100')).body.items.length > listed.body.items.length, 'without dates later deadlines (renewal, expiry) are listed too');
    assert.deepEqual((await api('/api/events?kind=EXPIRY')).body.items.map((item) => item.action.kind), ['EXPIRY']);

    assert.deepEqual((await api('/api/events', 'GET', undefined, stranger.token)).body.items.filter((item) => [bill.id, lease.id].includes(item.obligation.documentId)), []);
    for (const [path, method, body] of [
      [`/api/events/${billTask.id}/complete`, 'POST', { expectedRevision: billTask.revision }],
      [`/api/events/${billTask.id}/reopen`, 'POST', { expectedRevision: billTask.revision }],
      [`/api/events/${billTask.id}/skip`, 'POST', { expectedRevision: billTask.revision }],
      [`/api/events/${billTask.id}/snooze`, 'POST', { expectedRevision: billTask.revision, preset: '1h' }],
      [`/api/actions/${billTask.action.id}`, 'PATCH', { expectedRevision: billTask.action.revision, title: 'x' }],
    ]) assert.equal((await api(path, method, body, stranger.token)).status, 404, `${method} ${path} for another user`);
    assert.equal((await api(`/api/events/${billTask.id}/complete`, 'POST', { expectedRevision: billTask.revision }, null)).status, 401);

    const raced = await Promise.all([1, 2].map(() => api(`/api/events/${billTask.id}/skip`, 'POST', { expectedRevision: billTask.revision })));
    assert.deepEqual(raced.map((response) => [response.status, response.body.status]), [[200, 'SKIPPED'], [200, 'SKIPPED']], 'skipping twice is idempotent');
    const skipped = raced[0].body;
    assert.equal((await api(`/api/events/${billTask.id}/complete`, 'POST', { expectedRevision: billTask.revision })).status, 409, 'a stale revision is refused');
    const reopened = await api(`/api/events/${billTask.id}/reopen`, 'POST', { expectedRevision: skipped.revision });
    assert.deepEqual([reopened.status, reopened.body.status], [200, 'UPCOMING']);
    const done = await api(`/api/events/${billTask.id}/complete`, 'POST', { expectedRevision: reopened.body.revision });
    assert.deepEqual([done.status, done.body.status, Boolean(done.body.completedAt)], [200, 'DONE', true]);
    assert.ok(!(await api(`/api/events?from=${today}&to=${day(90)}&limit=100`)).body.items.some((item) => item.id === billTask.id), 'a done task leaves the upcoming list');
    const history = (await api('/api/events?status=DONE,SKIPPED&limit=100')).body.items;
    assert.ok(history.some((item) => item.id === billTask.id && item.status === 'DONE'));
    const undone = await api(`/api/events/${billTask.id}/reopen`, 'POST', { expectedRevision: done.body.revision });
    assert.deepEqual([undone.body.status, undone.body.completedAt], ['UPCOMING', null]);

    const noChannel = await api(`/api/events/${billTask.id}/snooze`, 'POST', { expectedRevision: undone.body.revision, preset: '1h' });
    assert.equal(noChannel.status, 409, 'snooze needs a reminder channel');
    const tooFar = await api(`/api/events/${billTask.id}/snooze`, 'POST', { expectedRevision: undone.body.revision, until: new Date(Date.now() + 100 * 86_400_000).toISOString() });
    assert.deepEqual([tooFar.status, Boolean(tooFar.body.fieldErrors?.until)], [400, true]);
    const chat = String(100000000 + Math.floor(Math.random() * 800000000));
    const channel = await db.integration.create({ data: { userId: owner.id, kind: 'TELEGRAM', target: chat, enabled: true, verifiedAt: new Date() } });
    const snoozed = await api(`/api/events/${billTask.id}/snooze`, 'POST', { expectedRevision: undone.body.revision, preset: '1h' });
    assert.equal(snoozed.status, 200);
    const target = new Date(snoozed.body.snoozedUntil).getTime();
    assert.ok(Math.abs(target - (Date.now() + 3_600_000)) < 60_000);
    assert.equal(snoozed.body.nextReminderAt, snoozed.body.snoozedUntil);
    const created = await db.reminder.findMany({ where: { eventId: billTask.id, integrationId: channel.id } });
    assert.deepEqual(created.map((row) => [row.leadMinutes, row.status, row.snoozedUntil?.getTime()]), [[0, 'PENDING', target]], 'the channel gets a reminder at the snooze time');
    await db.reminder.update({ where: { id: created[0].id }, data: { status: 'SENT', sentAt: new Date(), snoozedUntil: null } });
    const later = await api(`/api/events/${billTask.id}/snooze`, 'POST', { expectedRevision: snoozed.body.revision, preset: 'tomorrow' });
    assert.equal(later.status, 200);
    const resent = await db.reminder.findUniqueOrThrow({ where: { id: created[0].id } });
    assert.deepEqual([resent.status, resent.deliveryGeneration, resent.sentAt], ['PENDING', 2, null], 'snoozing after sending re-opens the reminder as a new delivery');
    assert.equal(resent.snoozedUntil.toISOString(), schedule.zonedTime(day(1), 9, 0, zone).toISOString());

    const rentAction = rentTasks[0].action;
    const badEdit = await api(`/api/actions/${rentAction.id}`, 'PATCH', { expectedRevision: rentAction.revision, leadMinutes: [0, 0], anchorTime: '25:00' });
    assert.deepEqual([badEdit.status, Object.keys(badEdit.body.fieldErrors).sort()], [400, ['anchorTime', 'leadMinutes']]);
    const money = await api(`/api/actions/${rentAction.id}`, 'PATCH', { expectedRevision: rentAction.revision, currency: null });
    assert.deepEqual([money.status, Boolean(money.body.fieldErrors?.currency)], [400, true]);
    const edited = await api(`/api/actions/${rentAction.id}`, 'PATCH', { expectedRevision: rentAction.revision, leadMinutes: [0, 1440], anchorTime: '20:30', title: 'Chuyển tiền nhà cho Bà Lan' });
    assert.equal(edited.status, 200);
    assert.deepEqual([edited.body.leadMinutes, edited.body.anchorTime, edited.body.title], [[1440, 0], '20:30', 'Chuyển tiền nhà cho Bà Lan']);
    assert.equal((await api(`/api/actions/${rentAction.id}`, 'PATCH', { expectedRevision: rentAction.revision, title: 'cũ' })).status, 409);
    const rentEvents = await db.event.findMany({ where: { actionId: rentAction.id, status: 'UPCOMING' }, include: { reminders: { where: { status: 'PENDING' } } }, orderBy: { occurrenceKey: 'asc' } });
    const future = rentEvents.find((event) => event.occurrenceKey > day(2));
    const expectedTimes = [1440, 0].map((lead) => schedule.reminderAt(future.occurrenceKey, lead, zone, 20, 30).toISOString());
    assert.deepEqual(future.reminders.map((row) => row.scheduledAt.toISOString()).sort(), [...expectedTimes].sort(), 'reminders follow the new leads and the 20:30 reminder time');

    const paused = await api(`/api/actions/${rentAction.id}`, 'PATCH', { expectedRevision: edited.body.revision, status: 'PAUSED' });
    assert.equal(paused.body.status, 'PAUSED');
    assert.ok((await api('/api/events?limit=100')).body.items.some((item) => item.action.id === rentAction.id && item.action.status === 'PAUSED'), 'paused tasks stay visible');
    const resumed = await api(`/api/actions/${rentAction.id}`, 'PATCH', { expectedRevision: paused.body.revision, status: 'ACTIVE', kind: 'CANCELLATION' });
    assert.deepEqual([resumed.body.status, resumed.body.kind], ['ACTIVE', 'CANCELLATION']);

    const moved = await api('/api/account', 'PATCH', { timezone: 'Europe/Paris' });
    assert.deepEqual([moved.status, moved.body.timezone, moved.body.notificationDetail], [200, 'Europe/Paris', 'MINIMAL']);
    const paris = await db.reminder.findFirstOrThrow({ where: { eventId: future.id, integrationId: channel.id, leadMinutes: 0, status: 'PENDING' } });
    assert.equal(paris.scheduledAt.toISOString(), schedule.reminderAt(future.occurrenceKey, 0, 'Europe/Paris', 20, 30).toISOString(), 'the same 20:30 now in Paris');
    assert.equal((await db.action.findUniqueOrThrow({ where: { id: rentAction.id } })).timezone, 'Europe/Paris');
    assert.equal((await api('/api/account', 'PATCH', { timezone: zone, notificationDetail: 'DETAILED' })).body.notificationDetail, 'DETAILED');
    assert.equal((await api('/api/account', 'PATCH', { notificationDetail: 'LOUD' })).status, 400);

    const horizon = (await db.action.findUniqueOrThrow({ where: { id: rentAction.id } })).materializedUntil.toISOString().slice(0, 10);
    assert.equal(horizon, day(90));
    const cut = day(35);
    await db.event.deleteMany({ where: { actionId: rentAction.id, occurrenceKey: { gt: cut } } });
    await db.action.update({ where: { id: rentAction.id }, data: { materializedUntil: new Date(`${cut}T00:00:00Z`) } });
    const { MaintenanceService } = await compiled('retention/maintenance.service.js');
    const maintenance = Object.assign(Object.create(MaintenanceService.prototype), { prisma: db, config: { ocr: {} }, logger: { warn() {}, log() {} } });
    await maintenance.materializeActions(500);
    const refilled = await db.event.findMany({ where: { actionId: rentAction.id, occurrenceKey: { gt: cut } }, orderBy: { occurrenceKey: 'asc' } });
    const wanted = schedule.occurrences({ recurrence: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=5', anchorDate: '2026-01-15', untilDate: '2028-01-14' }, today, day(90)).filter((date) => date > cut);
    assert.deepEqual(refilled.map((event) => event.occurrenceKey), wanted, 'maintenance rolls the 90-day window forward');
    assert.equal((await db.action.findUniqueOrThrow({ where: { id: rentAction.id } })).materializedUntil.toISOString().slice(0, 10), day(90));

    assert.equal((await api(`/api/documents/${bill.id}`, 'DELETE')).status, 204);
    assert.ok(!(await api('/api/events?limit=100')).body.items.some((item) => item.obligation.documentId === bill.id), 'a trashed document hides its tasks');
    assert.equal((await api(`/api/events/${billTask.id}/complete`, 'POST', { expectedRevision: later.body.revision })).status, 404);
    assert.ok(!(await api('/api/obligations')).body.items.some((item) => item.documentId === bill.id));
    const item = (await api('/api/trash')).body.items.find((entry) => entry.documentId === bill.id);
    assert.equal((await api(`/api/trash/${item.id}/restore`, 'POST')).status, 200);
    assert.ok((await api('/api/events?limit=100')).body.items.some((entry) => entry.id === billTask.id), 'restoring brings the tasks back');
    const obligations = (await api(`/api/obligations?documentId=${lease.id}`)).body.items;
    assert.deepEqual(obligations.map((row) => row.documentId), [lease.id, lease.id]);
    assert.ok(obligations.flatMap((row) => row.actions).some((action) => action.id === rentAction.id && action.nextDueDate));
    assertPrivate(obligations);
  });

  test('E3/E6 Telegram: deep link via polling backfills reminders; two dispatchers send once; snooze after send is a new delivery; timeout is UNKNOWN and never resent; trash and unlink stop sending', async (t) => {
    const owner = await createUser('telegram');
    const api = (path, method = 'GET', body, token = owner.token) => request(path, { method, body, token });
    const schedule = await compiled('obligations/schedule.js');
    const today = schedule.todayIn('Asia/Ho_Chi_Minh', new Date());
    const chat = String(700000000 + Math.floor(Math.random() * 200000000));

    const before = (await api('/api/integrations')).body;
    assert.deepEqual([before.telegram.configured, before.telegram.linked, before.telegram.botUsername, before.notificationDetail], [true, false, 'docflow_it_bot', 'MINIMAL']);
    const bill = (await upload(owner, { name: 'hoa-don-telegram.txt', data: text(`HÓA ĐƠN TIỀN ĐIỆN CT tháng 12/2026.\nTổng tiền thanh toán: 523.000 VNĐ. ${randomUUID()}\n`) })).body.document;
    await eventually(async () => Boolean(await db.extractedMetadata.findFirst({ where: { documentId: bill.id, status: 'PENDING' } })), 'the bill waits for review', 30_000);
    const pending = await db.extractedMetadata.findFirstOrThrow({ where: { documentId: bill.id, status: 'PENDING' } });
    const confirmed = await api(`/api/documents/${bill.id}/extraction/confirm`, 'POST', {
      metadataId: pending.id, expectedRevision: pending.revision.toString(), typeCode: 'UTILITY_BILL',
      fields: { ...pending.fields, dueDate: schedule.addDays(today, 10), totalAmount: 523000, paymentStatus: 'UNPAID', providerName: 'EVN Hà Nội' },
    });
    assert.equal(confirmed.status, 200);
    const event = await db.event.findFirstOrThrow({ where: { userId: owner.id, status: 'UPCOMING', action: { obligation: { documentId: bill.id } } } });
    assert.equal(await db.reminder.count({ where: { eventId: event.id } }), 0, 'no channel yet, no reminders');

    const link = await api('/api/integrations/telegram/link', 'POST');
    assert.equal(link.status, 200);
    const token = new URL(link.body.deepLink).searchParams.get('start');
    assert.match(link.body.deepLink, /^https:\/\/t\.me\/docflow_it_bot\?start=[A-Za-z0-9_-]{32}$/);
    const stored = await db.integration.findFirstOrThrow({ where: { userId: owner.id } });
    assert.equal(stored.verificationCodeHash, createHash('sha256').update(token).digest('hex'));
    assert.equal((await api('/api/integrations')).body.telegram.pendingExpiresAt, link.body.expiresAt);
    assert.equal((await api('/api/integrations/telegram/link', 'POST', undefined, null)).status, 401);

    telegram.updates.push({ update_id: ++telegram.seen, message: { text: `/start ${token}`, chat: { id: -1000 - telegram.seen, type: 'group' } } });
    telegram.updates.push({ update_id: ++telegram.seen, message: { text: `/start ${token}`, chat: { id: Number(chat), type: 'private' } } });
    await eventually(async () => Boolean((await db.integration.findFirstOrThrow({ where: { userId: owner.id } })).verifiedAt), 'the worker polls /start and links the chat', 20_000);
    const status = (await api('/api/integrations')).body.telegram;
    assert.deepEqual([status.linked, status.enabled, status.targetMasked.endsWith(chat.slice(-3)), status.pendingExpiresAt], [true, true, true, null]);
    assertPrivate(status);
    assert.ok(!JSON.stringify(status).includes(chat), 'the chat id is never returned in full');
    await eventually(() => telegram.sent.some((message) => message.chatId === chat && message.text.startsWith('Đã liên kết DocFlow')), 'the bot confirms the link');
    assert.ok(telegram.sent.some((message) => message.text.startsWith('DocFlow chỉ gửi nhắc hạn trong cuộc trò chuyện riêng')), 'a group chat is refused');
    const backfilled = await db.reminder.findMany({ where: { eventId: event.id, status: 'PENDING' }, orderBy: { leadMinutes: 'desc' } });
    assert.ok(backfilled.length >= 1, 'linking backfills reminders for upcoming events');
    assert.ok(backfilled.every((row) => row.scheduledAt > new Date()));

    await stopWorker();
    t.after(() => { if (!workerAlive()) startWorker(); });
    const [{ ReminderDispatcherService }, { TelegramClient }] = await Promise.all([compiled('reminders/reminder-dispatcher.service.js'), compiled('integrations/telegram.client.js')]);
    const config = (timeoutMs = 2000) => ({ webOrigin: origin, telegram: { mode: 'polling', botToken: TELEGRAM_TOKEN, botUsername: 'docflow_it_bot', apiBaseUrl: telegramUrl, timeoutMs } });
    const dispatcher = (timeoutMs) => new ReminderDispatcherService(db, new TelegramClient(config(timeoutMs)), config(timeoutMs));
    const toChat = () => telegram.sent.filter((message) => message.chatId === chat && message.text.startsWith('Nhắc hạn DocFlow'));
    const [first, ...others] = backfilled;
    if (others.length) await db.reminder.deleteMany({ where: { id: { in: others.map((row) => row.id) } } });
    await db.reminder.update({ where: { id: first.id }, data: { scheduledAt: new Date(Date.now() - 60_000) } });

    const ticks = await Promise.all([dispatcher().tick('it-worker-a'), dispatcher().tick('it-worker-b')]);
    assert.equal(ticks.reduce((total, tick) => total + tick.sent, 0), 1);
    assert.equal(toChat().length, 1, 'two dispatchers racing send exactly one message');
    assert.match(toChat()[0].text, /Thanh toán: .*\nHạn: \d{2}\/\d{2}\/\d{4}\nXem và đánh dấu hoàn thành: http:\/\/localhost:5173\/tasks$/);
    assert.doesNotMatch(toChat()[0].text, /523|Số tiền|Bên liên quan/, 'MINIMAL by default');
    const sentRow = await db.reminder.findUniqueOrThrow({ where: { id: first.id } });
    assert.deepEqual([sentRow.status, Boolean(sentRow.sentAt), sentRow.leaseOwner], ['SENT', true, null]);
    const firstNote = await db.notification.findFirstOrThrow({ where: { reminderId: first.id } });
    assert.deepEqual([firstNote.status, firstNote.idempotencyKey, firstNote.deliveryGeneration], ['SENT', `rem:${first.id}:g1`, 1]);
    await dispatcher().tick('it-worker-a');
    assert.equal(toChat().length, 1, 'a sent reminder is not sent again');

    const due = async () => db.reminder.update({ where: { id: first.id }, data: { snoozedUntil: new Date(Date.now() - 1000) } });
    const task = async () => (await api('/api/events?limit=100')).body.items.find((item) => item.id === event.id);
    assert.equal((await api(`/api/integrations/notification-detail`, 'PATCH', { notificationDetail: 'DETAILED' })).body.notificationDetail, 'DETAILED');
    assert.equal((await api(`/api/events/${event.id}/snooze`, 'POST', { expectedRevision: (await task()).revision, preset: '1h' })).status, 200);
    const reopened = await db.reminder.findUniqueOrThrow({ where: { id: first.id } });
    assert.deepEqual([reopened.status, reopened.deliveryGeneration], ['PENDING', 2], 'snoozing after sending re-opens it as generation 2');
    await due();
    await dispatcher().tick('it-worker-a');
    assert.equal(toChat().length, 2);
    assert.match(toChat()[1].text, /Số tiền: 523\.000 ₫\nBên liên quan: EVN Hà Nội/, 'DETAILED adds the amount and counterparty');
    assert.deepEqual((await db.notification.findMany({ where: { reminderId: first.id }, orderBy: { deliveryGeneration: 'asc' } })).map((row) => [row.deliveryGeneration, row.status, row.idempotencyKey]),
      [[1, 'SENT', `rem:${first.id}:g1`], [2, 'SENT', `rem:${first.id}:g2`]], 'both deliveries keep their own history row');

    telegram.hang.add(chat);
    assert.equal((await api(`/api/events/${event.id}/snooze`, 'POST', { expectedRevision: (await task()).revision, preset: '1h' })).status, 200);
    await due();
    const timedOut = await dispatcher(1000).tick('it-worker-a');
    assert.equal(timedOut.unknown, 1);
    const unknownNote = await db.notification.findFirstOrThrow({ where: { reminderId: first.id, deliveryGeneration: 3 } });
    assert.deepEqual([unknownNote.status, unknownNote.lastErrorCode], ['UNKNOWN', 'DELIVERY_TIMEOUT']);
    assert.equal((await db.reminder.findUniqueOrThrow({ where: { id: first.id } })).status, 'FAILED');
    const sentBefore = toChat().length;
    await dispatcher(1000).tick('it-worker-b');
    assert.equal(toChat().length, sentBefore, 'an UNKNOWN delivery is never sent twice');
    telegram.hang.delete(chat);

    assert.equal((await api(`/api/events/${event.id}/snooze`, 'POST', { expectedRevision: (await task()).revision, preset: '1h' })).status, 200);
    await due();
    assert.equal((await api(`/api/documents/${bill.id}`, 'DELETE')).status, 204);
    await dispatcher().tick('it-worker-a');
    assert.equal(toChat().length, sentBefore, 'a trashed document sends nothing');
    assert.equal((await db.reminder.findUniqueOrThrow({ where: { id: first.id } })).status, 'PENDING', 'it waits in case the document is restored');

    assert.equal((await request('/api/integrations/telegram/webhook', { method: 'POST', body: { update_id: 1 } })).status, 404, 'no webhook in polling mode');
    const unlinked = await api('/api/integrations/telegram', 'DELETE');
    assert.deepEqual([unlinked.status, unlinked.body.telegram.linked, unlinked.body.telegram.enabled], [200, false, false]);
    assert.equal((await db.reminder.findUniqueOrThrow({ where: { id: first.id } })).status, 'CANCELLED');
    assert.equal(await db.notification.count({ where: { reminderId: first.id } }), 3, 'unlinking keeps delivery history');
    assert.equal((await api('/api/integrations/telegram/test', 'POST')).status, 409);
    const strangerView = (await api('/api/integrations', 'GET', undefined, users.a.token)).body.telegram;
    assert.equal(strangerView.linked, false);
  });

  test('listing is per user, newest first, with cursor pagination', async () => {
    const ids = [];
    for (let index = 0; index < 3; index++) {
      ids.push((await upload(users.e, { name: `note-${index}.txt`, data: text() })).body.document.id);
      await delay(5);
    }
    const first = await request('/api/documents?limit=2', { token: users.e.token });
    assert.equal(first.status, 200);
    assertPrivate(first.body);
    assert.deepEqual(first.body.items.map((item) => item.id), [ids[2], ids[1]]);
    assert.equal(typeof first.body.nextCursor, 'string');
    const second = await request(`/api/documents?limit=2&cursor=${first.body.nextCursor}`, { token: users.e.token });
    assert.deepEqual(second.body.items.map((item) => item.id), [ids[0]]);
    assert.equal(second.body.nextCursor, null);
    assert.equal((await request('/api/documents?cursor=not*valid', { token: users.e.token })).status, 400);
    assert.equal((await request('/api/documents?limit=0', { token: users.e.token })).status, 400);
    assert.equal((await request(`/api/documents?cursor=${Buffer.from('x|y').toString('base64url')}`, { token: users.e.token })).status, 400);
    for (const raw of [`2026-11-04T00:00:00.000Z|${'-'.repeat(36)}`, `2026-11-04T00:00:00.000Z|${'g'.repeat(36)}`, `2026-11-31T00:00:00.000Z|${randomUUID()}`, `2026-11-04|${randomUUID()}`]) {
      const response = await request(`/api/documents?cursor=${Buffer.from(raw).toString('base64url')}`, { token: users.e.token });
      assert.equal(response.status, 400, raw);
      assert.ok(response.body.fieldErrors?.cursor, raw);
    }
    const others = await request('/api/documents?limit=50', { token: users.b.token });
    assert.equal(others.body.items.some((item) => ids.includes(item.id)), false);
  });
});
