// Schema tests for the cloud database. Runs every Prisma migration, in order, on an in-process
// PostgreSQL 17 (PGlite) and checks keys, foreign keys, unique constraints and delete semantics.
// Hand-written invariants (CHECK, partial index, trigger) are added per module, each with a violating case.
// Run: npm.cmd run db:test
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

const MIGRATIONS = new URL('../apps/api/prisma/migrations/', import.meta.url);
const hex = (c) => c.repeat(64);

/** @type {PGlite} */
let db;

before(async () => {
  db = new PGlite({ extensions: { vector, pg_trgm } });
  const dirs = (await readdir(MIGRATIONS, { withFileTypes: true }))
    .filter((d) => d.isDirectory()).map((d) => d.name).sort();
  assert.equal(dirs.length, 25);
  for (const dir of dirs) await db.exec(await readFile(new URL(`${dir}/migration.sql`, MIGRATIONS), 'utf8'));
  await db.exec(`INSERT INTO "DocumentType" ("code","name","pathTemplate","fieldSchema")
                 VALUES ('RENTAL_CONTRACT','Hợp đồng thuê nhà','Hợp đồng/Thuê nhà/{year}','{"type":"object"}')`);
});
after(async () => db?.close());

// Every test runs in a transaction that is rolled back, so tests are independent.
beforeEach(async () => db.exec('BEGIN'));
afterEach(async () => db.exec('ROLLBACK'));

const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const id = async (sql, params = []) => (await one(`${sql} RETURNING "id"`, params)).id;

/** Expects the statement to fail; `match` is the violated constraint name or a message regex. */
async function rejects(sql, params, match) {
  await db.exec('SAVEPOINT expect_error');
  try {
    await db.query(sql, params);
  } catch (error) {
    await db.exec('ROLLBACK TO SAVEPOINT expect_error');
    const text = `${error.constraint ?? ''} ${error.message}`;
    if (typeof match === 'string') assert.ok(text.includes(match), `expected "${match}", got: ${text}`);
    else assert.match(text, match);
    return;
  }
  await db.exec('ROLLBACK TO SAVEPOINT expect_error');
  assert.fail(`statement should have been rejected (${match}): ${sql}`);
}

/** Builds one user's full graph: document -> version -> confirmed metadata -> obligation -> action -> event -> reminder -> notification, plus a collection and a job. */
async function seedUser(tag) {
  const u = {};
  u.user = await id(`INSERT INTO "User" ("email","passwordHash") VALUES ($1,'x')`, [`${tag}@example.com`]);
  u.session = await id(`INSERT INTO "Session" ("userId","refreshTokenHash","expiresAt") VALUES ($1,$2, now() + interval '30 days')`, [u.user, hex(tag === 'a' ? '1' : '2')]);
  u.doc = await id(`INSERT INTO "Document" ("userId","title","source","typeCode") VALUES ($1,'Hợp đồng thuê','WEB_UPLOAD','RENTAL_CONTRACT')`, [u.user]);
  u.version = await id(`INSERT INTO "DocumentVersion" ("userId","documentId","number","sha256","byteSize","mimeType","originalFilename","source")
                        VALUES ($1,$2,1,$3,1024,'application/pdf','hop-dong.pdf','WEB_UPLOAD')`, [u.user, u.doc, hex('a')]);
  u.chunk = await id(`INSERT INTO "DocumentChunk" ("userId","documentId","versionId","ordinal","content","charStart","charEnd","chunkerVersion")
                      VALUES ($1,$2,$3,0,'Tiền thuê 8.000.000 VNĐ',0,23,'v1')`, [u.user, u.doc, u.version]);
  u.meta = await id(`INSERT INTO "ExtractedMetadata" ("userId","documentId","versionId","status","typeCode","confidence","fields","confirmedFields","modelId","promptVersion","schemaVersion","confirmedAt")
                     VALUES ($1,$2,$3,'CONFIRMED','RENTAL_CONTRACT',0.92,'{"rent":"8000000"}','{"rent":"8000000"}','qwen3:4b','p1',1,now())`, [u.user, u.doc, u.version]);
  u.obligation = await id(`INSERT INTO "Obligation" ("userId","documentId","versionId","metadataId","sourceKey","title")
                           VALUES ($1,$2,$3,$4,'rent.monthly_payment','Tiền thuê nhà')`, [u.user, u.doc, u.version, u.meta]);
  u.action = await id(`INSERT INTO "Action" ("userId","obligationId","kind","title","amount","currency","recurrence","anchorDate","timezone")
                       VALUES ($1,$2,'PAYMENT','Trả tiền thuê',8000000,'VND','FREQ=MONTHLY;BYMONTHDAY=5','2026-11-05','Asia/Ho_Chi_Minh')`, [u.user, u.obligation]);
  u.event = await id(`INSERT INTO "Event" ("userId","actionId","occurrenceKey","dueDate") VALUES ($1,$2,'2026-11-05','2026-11-05')`, [u.user, u.action]);
  u.integration = await id(`INSERT INTO "Integration" ("userId","kind","target","enabled","verifiedAt") VALUES ($1,'TELEGRAM',$2,true,now())`, [u.user, tag === 'a' ? '123456789' : '987654321']);
  u.reminder = await id(`INSERT INTO "Reminder" ("userId","eventId","integrationId","leadMinutes","scheduledAt") VALUES ($1,$2,$3,10080,'2026-10-29T02:00:00Z')`, [u.user, u.event, u.integration]);
  u.notification = await id(`INSERT INTO "Notification" ("userId","reminderId","deliveryGeneration","idempotencyKey") VALUES ($1,$2,1,$3)`, [u.user, u.reminder, `${tag}:reminder:1`]);
  u.collection = await id(`INSERT INTO "Collection" ("userId","name","nameKey") VALUES ($1,'Căn nhà số 12','căn nhà số 12')`, [u.user]);
  await db.query(`INSERT INTO "DocumentCollection" ("documentId","collectionId","userId") VALUES ($1,$2,$3)`, [u.doc, u.collection, u.user]);
  u.job = await id(`INSERT INTO "AIJob" ("userId","kind","documentId","versionId","idempotencyKey") VALUES ($1,'EXTRACT',$2,$3,$4)`, [u.user, u.doc, u.version, `extract:${tag}`]);
  return u;
}

// ───────────────────────────── Structure ─────────────────────────────

test('migrations create the 20 CP1 tables including email challenges and folders', async () => {
  const { count } = await one(`SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = 'public'`);
  assert.equal(count, 29);
});

test('storage levels are gone: accounts and documents have no privacy level, and the enum no longer exists', async () => {
  const columns = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'privacyLevel'`);
  assert.equal(columns.rows.length, 0);
  const types = await db.query(`SELECT 1 FROM pg_type WHERE typname = 'PrivacyLevel'`);
  assert.equal(types.rows.length, 0);
});

// Auth data must be valid even when written outside the HTTP API.
test('auth rejects unnormalized email and a nonpositive user revision', async () => {
  for (const email of ['A@example.com', ' a@example.com', 'a@example.com ', 'invalid']) {
    await rejects(`INSERT INTO "User" ("email","passwordHash") VALUES ($1,'x')`, [email], 'User_email_normalized_check');
  }
  const a = await seedUser('a');
  await rejects(`UPDATE "User" SET "revision" = 0 WHERE "id" = $1`, [a.user], 'User_revision_check');
});

test('session refresh hashes must be lowercase SHA-256 hex', async () => {
  const a = await seedUser('a');
  for (const hash of ['raw-refresh-token', 'A'.repeat(64), 'g'.repeat(64)]) {
    await rejects(`UPDATE "Session" SET "refreshTokenHash" = $2 WHERE "id" = $1`, [a.session, hash], 'Session_refreshTokenHash_hex_check');
  }
});

test('session expiry must be after its creation', async () => {
  const a = await seedUser('a');
  await rejects(`UPDATE "Session" SET "expiresAt" = "createdAt" WHERE "id" = $1`, [a.session], 'Session_expiry_check');
});

test('email challenges enforce bounded attempts, normalized email and keyed hash format', async () => {
  const challenge = await id(`INSERT INTO "EmailChallenge" ("email","purpose","codeHash","passwordHash","expiresAt","resendAvailableAt")
    VALUES ('verify@example.com','REGISTER',$1,'argon-hash',now()+interval '10 minutes',now()+interval '60 seconds')`, [hex('a')]);
  await rejects(`UPDATE "EmailChallenge" SET "attempts" = 6 WHERE "id" = $1`, [challenge], 'EmailChallenge_attempts_check');
  await rejects(`UPDATE "EmailChallenge" SET "attempts" = -1 WHERE "id" = $1`, [challenge], 'EmailChallenge_attempts_check');
  await rejects(`UPDATE "EmailChallenge" SET "codeHash" = '123456' WHERE "id" = $1`, [challenge], 'EmailChallenge_hash_check');
  await rejects(`UPDATE "EmailChallenge" SET "email" = 'Verify@Example.com' WHERE "id" = $1`, [challenge], 'EmailChallenge_email_check');
  await db.query(`UPDATE "EmailChallenge" SET "attempts" = 5 WHERE "id" = $1`, [challenge]);
});

test('challenge purpose and lifetime stay consistent, and consumed registration data can be scrubbed', async () => {
  const challenge = await id(`INSERT INTO "EmailChallenge" ("email","purpose","codeHash","passwordHash","expiresAt","resendAvailableAt")
    VALUES ('verify@example.com','REGISTER',$1,'argon-hash',now()+interval '10 minutes',now()+interval '60 seconds')`, [hex('b')]);
  await rejects(`UPDATE "EmailChallenge" SET "passwordHash" = NULL WHERE "id" = $1`, [challenge], 'EmailChallenge_purpose_check');
  await rejects(`UPDATE "EmailChallenge" SET "purpose" = 'RESET_PASSWORD' WHERE "id" = $1`, [challenge], 'EmailChallenge_purpose_check');
  await rejects(`UPDATE "EmailChallenge" SET "expiresAt" = "createdAt" WHERE "id" = $1`, [challenge], 'EmailChallenge_times_check');
  await db.query(`UPDATE "EmailChallenge" SET "consumedAt" = now(), "passwordHash" = NULL WHERE "id" = $1`, [challenge]);
});

test('password reset challenges cannot reference missing users and are removed with their account', async () => {
  const a = await seedUser('a');
  const insert = `INSERT INTO "EmailChallenge" ("email","purpose","userId","codeHash","expiresAt","resendAvailableAt")
    VALUES ('a@example.com','RESET_PASSWORD',$1,$2,now()+interval '10 minutes',now()+interval '60 seconds')`;
  await rejects(insert, ['00000000-0000-0000-0000-000000000001', hex('c')], 'EmailChallenge_userId_fkey');
  const challenge = await id(insert, [a.user, hex('c')]);
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  assert.equal((await one(`SELECT count(*)::int AS n FROM "EmailChallenge" WHERE "id" = $1`, [challenge])).n, 0);
});

// ───────────────────────────── Delete semantics ─────────────────────────────

test('deleting a user removes the whole graph (NoAction FKs are checked at end of statement)', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  for (const table of ['Session', 'Document', 'Obligation', 'Event', 'Reminder', 'Notification', 'AIJob', 'Collection']) {
    const { n } = await one(`SELECT count(*)::int AS n FROM "${table}" WHERE "userId" = $1`, [a.user]);
    assert.equal(n, 0, table);
  }
  const { n } = await one(`SELECT count(*)::int AS n FROM "Obligation" WHERE "userId" = $1`, [b.user]);
  assert.equal(n, 1, 'other tenant untouched');
});

test('a user with FileCopy rows cannot be deleted until blobs are purged', async () => {
  const a = await seedUser('a');
  await db.query(`INSERT INTO "FileCopy" ("userId","documentId","versionId","kind","storageKey","contentType") VALUES ($1,$2,$3,'WEB_SOURCE','u/a/blob1','application/pdf')`, [a.user, a.doc, a.version]);
  await rejects(`DELETE FROM "User" WHERE "id" = $1`, [a.user], 'FileCopy_userId_fkey');
});

test('a document with obligations cannot be hard-deleted; without them it can', async () => {
  const a = await seedUser('a');
  await rejects(`DELETE FROM "Document" WHERE "id" = $1`, [a.doc], 'Obligation_documentId_userId_fkey');
  const doc = await id(`INSERT INTO "Document" ("userId","title","source") VALUES ($1,'Ghi chú','WEB_UPLOAD')`, [a.user]);
  await db.query(`INSERT INTO "DocumentVersion" ("userId","documentId","number","sha256","byteSize","mimeType","originalFilename","source") VALUES ($1,$2,1,$3,1,'text/plain','a.txt','WEB_UPLOAD')`, [a.user, doc, hex('c')]);
  await db.query(`DELETE FROM "Document" WHERE "id" = $1`, [doc]);
});

test('a reminder with delivery history cannot be deleted (cancel it instead)', async () => {
  const a = await seedUser('a');
  await rejects(`DELETE FROM "Reminder" WHERE "id" = $1`, [a.reminder], 'Notification_reminderId_userId_fkey');
});

// ───────────────────────────── Tenant isolation ─────────────────────────────

test('composite FKs reject links across users', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  await rejects(`INSERT INTO "Obligation" ("userId","documentId","versionId","metadataId","sourceKey","title") VALUES ($1,$2,$3,$4,'x','x')`,
    [a.user, b.doc, b.version, b.meta], 'Obligation_documentId_userId_fkey');
  await rejects(`INSERT INTO "DocumentCollection" ("documentId","collectionId","userId") VALUES ($1,$2,$3)`,
    [a.doc, b.collection, a.user], 'DocumentCollection_collectionId_userId_fkey');
  await rejects(`INSERT INTO "Reminder" ("userId","eventId","integrationId","leadMinutes","scheduledAt") VALUES ($1,$2,$3,0,now())`,
    [a.user, a.event, b.integration], 'Reminder_integrationId_userId_fkey');
});

test('version references must belong to the same document', async () => {
  const a = await seedUser('a');
  const other = await id(`INSERT INTO "Document" ("userId","title","source") VALUES ($1,'Khác','WEB_UPLOAD')`, [a.user]);
  await rejects(`INSERT INTO "Obligation" ("userId","documentId","versionId","metadataId","sourceKey","title") VALUES ($1,$2,$3,$4,'x','x')`,
    [a.user, other, a.version, a.meta], 'Obligation_versionId_documentId_fkey');
});

// ───────────────────────────── Documents & files ─────────────────────────────

test('the same content may appear in several versions (A -> B -> A)', async () => {
  const a = await seedUser('a');
  await db.query(`INSERT INTO "DocumentVersion" ("userId","documentId","number","sha256","byteSize","mimeType","originalFilename","source") VALUES ($1,$2,2,$3,1,'application/pdf','b.pdf','WEB_UPLOAD')`, [a.user, a.doc, hex('d')]);
  await db.query(`INSERT INTO "DocumentVersion" ("userId","documentId","number","sha256","byteSize","mimeType","originalFilename","source") VALUES ($1,$2,3,$3,1024,'application/pdf','a.pdf','WEB_UPLOAD')`, [a.user, a.doc, hex('a')]);
  await rejects(`INSERT INTO "DocumentVersion" ("userId","documentId","number","sha256","byteSize","mimeType","originalFilename","source") VALUES ($1,$2,3,$3,1,'application/pdf','c.pdf','WEB_UPLOAD')`, [a.user, a.doc, hex('e')], 'DocumentVersion_documentId_number_key');
});

test('file copies: storage key is unique; a blob row blocks dropping its document', async () => {
  const a = await seedUser('a');
  const insert = `INSERT INTO "FileCopy" ("userId","documentId","versionId","kind","storageKey","contentType","encryptionKeyRef") VALUES ($1,$2,$3,$4,$5,'application/pdf',$6)`;
  await db.query(insert, [a.user, a.doc, a.version, 'ENCRYPTED_COPY', 'u/a/c1', 'kms:key/1']);
  await rejects(insert, [a.user, a.doc, a.version, 'ENCRYPTED_COPY', 'u/a/c1', 'kms:key/1'], 'FileCopy_storageKey_key');
  // A version whose only dependant is a blob row cannot be dropped by cascade (blob would leak).
  const doc = await id(`INSERT INTO "Document" ("userId","title","source") VALUES ($1,'Upload','WEB_UPLOAD')`, [a.user]);
  const version = await id(`INSERT INTO "DocumentVersion" ("userId","documentId","number","sha256","byteSize","mimeType","originalFilename","source") VALUES ($1,$2,1,$3,1,'application/pdf','u.pdf','WEB_UPLOAD')`, [a.user, doc, hex('7')]);
  await db.query(insert, [a.user, doc, version, 'WEB_SOURCE', 'u/a/web1', null]);
  await rejects(`DELETE FROM "Document" WHERE "id" = $1`, [doc], /FileCopy_(documentId_userId|versionId_documentId)_fkey/);
});

// ───────────────────── Obligation → Action → Event → Reminder → Notification ─────────────────────

test('re-confirming cannot duplicate an obligation (stable sourceKey)', async () => {
  const a = await seedUser('a');
  await rejects(`INSERT INTO "Obligation" ("userId","documentId","versionId","metadataId","sourceKey","title") VALUES ($1,$2,$3,$4,'rent.monthly_payment','Dup')`,
    [a.user, a.doc, a.version, a.meta], 'Obligation_documentId_sourceKey_key');
});

test('money is stored as an exact decimal', async () => {
  const a = await seedUser('a');
  const { amount } = await one(`UPDATE "Action" SET "amount" = 1234567.8912 WHERE "id" = $1 RETURNING "amount"::text`, [a.action]);
  assert.equal(amount, '1234567.8912', 'decimal is exact');
});

test('an occurrence key is unique per action', async () => {
  const a = await seedUser('a');
  await rejects(`INSERT INTO "Event" ("userId","actionId","occurrenceKey","dueDate") VALUES ($1,$2,'2026-11-05','2026-11-05')`, [a.user, a.action], 'Event_actionId_occurrenceKey_key');
});

test('reminders: one per (event, channel, lead)', async () => {
  const a = await seedUser('a');
  await rejects(`INSERT INTO "Reminder" ("userId","eventId","integrationId","leadMinutes","scheduledAt") VALUES ($1,$2,$3,10080,now())`,
    [a.user, a.event, a.integration], 'Reminder_eventId_integrationId_leadMinutes_key');
});

test('notifications: one per (reminder, generation); idempotency key is global', async () => {
  const a = await seedUser('a');
  await rejects(`INSERT INTO "Notification" ("userId","reminderId","deliveryGeneration","idempotencyKey") VALUES ($1,$2,1,'other')`,
    [a.user, a.reminder], 'Notification_reminderId_deliveryGeneration_key');
  await rejects(`INSERT INTO "Notification" ("userId","reminderId","deliveryGeneration","idempotencyKey") VALUES ($1,$2,2,'a:reminder:1')`,
    [a.user, a.reminder], 'Notification_idempotencyKey_key');
  await db.query(`INSERT INTO "Notification" ("userId","reminderId","deliveryGeneration","idempotencyKey") VALUES ($1,$2,2,'a:reminder:2')`, [a.user, a.reminder]);
});

test('one channel of each kind per user', async () => {
  const a = await seedUser('a');
  await rejects(`INSERT INTO "Integration" ("userId","kind","target") VALUES ($1,'TELEGRAM','42')`, [a.user], 'Integration_userId_kind_key');
});

// ───────────────────────────── Jobs ─────────────────────────────

test('job idempotency key is unique', async () => {
  const a = await seedUser('a');
  await rejects(`INSERT INTO "AIJob" ("userId","kind","idempotencyKey") VALUES ($1,'EMBED','extract:a')`, [a.user], 'AIJob_idempotencyKey_key');
});

const versionSql = `INSERT INTO "DocumentVersion" ("userId","documentId","number","sha256","byteSize","mimeType","originalFilename","source") VALUES ($1,$2,$3,$4,$5,'application/pdf',$6,'WEB_UPLOAD')`;
const copySql = `INSERT INTO "FileCopy" ("userId","documentId","versionId","kind","state","storageKey","contentType","byteSize","sha256","encryptionKeyRef","expiresAt","deleteRequestedAt","deletedAt")
                 VALUES ($1,$2,$3,$4,$5,$6,'application/octet-stream',$7,$8,$9,$10,$11,$12)`;

test('documents need a title; versions need a safe file name and a hex SHA-256', async () => {
  const a = await seedUser('a');
  await rejects(`INSERT INTO "Document" ("userId","title","source") VALUES ($1,'  ','WEB_UPLOAD')`, [a.user], 'Document_title_check');
  for (const [name, sha, size, constraint] of [
    ['../evil.pdf', hex('b'), 1, 'DocumentVersion_filename_check'],
    ['dir\\evil.pdf', hex('b'), 1, 'DocumentVersion_filename_check'],
    ['trailing.', hex('b'), 1, 'DocumentVersion_filename_check'],
    ['ok.pdf', 'A'.repeat(64), 1, 'DocumentVersion_sha256_check'],
    ['ok.pdf', hex('b'), -1, 'DocumentVersion_byteSize_check'],
  ]) await rejects(versionSql, [a.user, a.doc, 9, sha, size, name], constraint);
  await rejects(versionSql, [a.user, a.doc, 0, hex('b'), 1, 'ok.pdf'], 'DocumentVersion_number_check');
  await db.query(versionSql, [a.user, a.doc, 9, hex('b'), 1, 'Hợp đồng thuê nhà (bản ký).pdf']);
});

test('a document version is an immutable snapshot', async () => {
  const a = await seedUser('a');
  for (const change of [`"sha256" = '${hex('f')}'`, `"byteSize" = 1`, `"number" = 7`]) {
    await rejects(`UPDATE "DocumentVersion" SET ${change} WHERE "id" = $1`, [a.version], /immutable/);
  }
  await db.query(`UPDATE "DocumentVersion" SET "parseState" = 'PROCESSING' WHERE "id" = $1`, [a.version]);
  await rejects(`UPDATE "DocumentVersion" SET "parseState" = 'UNSUPPORTED' WHERE "id" = $1`, [a.version], 'DocumentVersion_parse_error_check');
});

test('file copies: relative keys only, encrypted copies carry a wrapped key and never expire', async () => {
  const a = await seedUser('a');
  const base = (overrides) => {
    const row = { kind: 'ENCRYPTED_COPY', state: 'UPLOADING', key: 'encrypted/a/1', size: 10, sha: null, ref: 'v1.k.x', expires: null, req: null, del: null, ...overrides };
    return [a.user, a.doc, a.version, row.kind, row.state, row.key, row.size, row.sha, row.ref, row.expires, row.req, row.del];
  };
  for (const key of ['/abs/path', 's3://bucket/x', 'https://x/y', 'a/../b', 'a//b', 'C:/x']) {
    await rejects(copySql, base({ key }), 'FileCopy_storageKey_check');
  }
  await rejects(copySql, base({ ref: null }), 'FileCopy_encryption_check');
  await rejects(copySql, base({ expires: new Date() }), 'FileCopy_retention_check');
  await rejects(copySql, base({ state: 'AVAILABLE' }), 'FileCopy_content_check');
  await rejects(copySql, base({ state: 'DELETED', req: new Date() }), 'FileCopy_deletion_check');
  await rejects(copySql, base({ state: 'DELETE_PENDING' }), 'FileCopy_deletion_check');
  await db.query(copySql, base({ state: 'AVAILABLE', sha: hex('c') }));
  await db.query(copySql, base({ kind: 'WEB_SOURCE', key: 'web-source/a/1', ref: null, expires: new Date() }));
});

test('only one live copy per version and kind; deleted copies keep their history', async () => {
  const a = await seedUser('a');
  const row = (key, state, extra = []) => [a.user, a.doc, a.version, 'ENCRYPTED_COPY', state, key, 10, hex('c'), 'v1.k.x', null, ...extra];
  await db.query(copySql, row('encrypted/a/1', 'AVAILABLE', [null, null]));
  await rejects(copySql, row('encrypted/a/2', 'UPLOADING', [null, null]), 'FileCopy_one_live_per_version_kind_key');
  await db.query(`UPDATE "FileCopy" SET "state" = 'DELETED', "deleteRequestedAt" = now(), "deletedAt" = now() WHERE "storageKey" = 'encrypted/a/1'`);
  await db.query(copySql, row('encrypted/a/2', 'UPLOADING', [null, null]));
});

test('jobs: running needs a lease, terminal states need finishedAt, attempts stay within bounds', async () => {
  const a = await seedUser('a');
  const job = (key, columns, values) => db.query(`INSERT INTO "AIJob" ("userId","kind","idempotencyKey"${columns}) VALUES ($1,'PURGE',$2${values})`, [a.user, key]);
  await rejects(`INSERT INTO "AIJob" ("userId","kind","versionId","idempotencyKey") VALUES ($1,'PARSE',$2,'v-only')`, [a.user, a.version], 'AIJob_target_check');
  await rejects(`INSERT INTO "AIJob" ("userId","kind","status","idempotencyKey") VALUES ($1,'PURGE','RUNNING','r')`, [a.user], 'AIJob_lease_check');
  await rejects(`INSERT INTO "AIJob" ("userId","kind","status","idempotencyKey") VALUES ($1,'PURGE','SUCCEEDED','s')`, [a.user], 'AIJob_finished_check');
  await rejects(`INSERT INTO "AIJob" ("userId","kind","finishedAt","idempotencyKey") VALUES ($1,'PURGE',now(),'f')`, [a.user], 'AIJob_finished_check');
  await rejects(`INSERT INTO "AIJob" ("userId","kind","attempts","maxAttempts","idempotencyKey") VALUES ($1,'PURGE',6,5,'n')`, [a.user], 'AIJob_attempts_check');
  await rejects(`INSERT INTO "AIJob" ("userId","kind","payload","idempotencyKey") VALUES ($1,'PURGE','[]','p')`, [a.user], 'AIJob_payload_check');
  await job('ok-running', ',"status","leaseOwner","leaseUntil","attempts"', `,'RUNNING','w1',now() + interval '1 minute',1`);
  await job('ok-done', ',"status","finishedAt"', `,'CANCELLED',now()`);
});

test('at most one waiting purge per user; finished purges do not block a new one', async () => {
  const a = await seedUser('a');
  await db.query(`INSERT INTO "AIJob" ("userId","kind","idempotencyKey") VALUES ($1,'PURGE','p1')`, [a.user]);
  await rejects(`INSERT INTO "AIJob" ("userId","kind","idempotencyKey") VALUES ($1,'PURGE','p2')`, [a.user], 'AIJob_one_waiting_purge_per_user_key');
  await db.query(`UPDATE "AIJob" SET "status" = 'SUCCEEDED', "finishedAt" = now() WHERE "idempotencyKey" = 'p1'`);
  await db.query(`INSERT INTO "AIJob" ("userId","kind","idempotencyKey") VALUES ($1,'PURGE','p2')`, [a.user]);
});

test('parsed text: chunks are non-empty ranges with consistent pages; a parsed version records its parser and size', async () => {
  const a = await seedUser('a');
  const chunk = (ordinal, content, start, end, pageFrom = null, pageTo = null) => db.query(
    `INSERT INTO "DocumentChunk" ("userId","documentId","versionId","ordinal","content","charStart","charEnd","pageFrom","pageTo","chunkerVersion")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'c1')`, [a.user, a.doc, a.version, ordinal, content, start, end, pageFrom, pageTo]);
  await chunk(1, 'Tiền cọc', 30, 38, 1, 2);
  for (const [values, constraint] of [
    [[2, 'x', 5, 5], 'DocumentChunk_range_check'],
    [[2, '', 5, 9], 'DocumentChunk_range_check'],
    [[2, 'quá dài', 0, 3], 'DocumentChunk_range_check'],
    [[2, 'x', -1, 0], 'DocumentChunk_range_check'],
    [[2, 'x', 0, 1, 2, null], 'DocumentChunk_pages_check'],
    [[2, 'x', 0, 1, 3, 2], 'DocumentChunk_pages_check'],
    [[2, 'x', 0, 1, 0, 1], 'DocumentChunk_pages_check'],
  ]) {
    const [ordinal, content, start, end, pageFrom = null, pageTo = null] = values;
    await rejects(`INSERT INTO "DocumentChunk" ("userId","documentId","versionId","ordinal","content","charStart","charEnd","pageFrom","pageTo","chunkerVersion")
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'c1')`, [a.user, a.doc, a.version, ordinal, content, start, end, pageFrom, pageTo], constraint);
  }
  await rejects(`UPDATE "DocumentVersion" SET "parseState" = 'SUCCEEDED' WHERE "id" = $1`, [a.version], 'DocumentVersion_parse_result_check');
  await rejects(`UPDATE "DocumentVersion" SET "parseState" = 'SUCCEEDED', "parserVersion" = 'p1', "charCount" = 10, "parseErrorCode" = 'X' WHERE "id" = $1`,
    [a.version], 'DocumentVersion_parse_result_check');
  await db.query(`UPDATE "DocumentVersion" SET "parseState" = 'SUCCEEDED', "parserVersion" = 'p1', "charCount" = 10, "pageCount" = 2 WHERE "id" = $1`, [a.version]);
  await db.query(`UPDATE "DocumentVersion" SET "parseState" = 'UNSUPPORTED', "parseErrorCode" = 'NO_TEXT_LAYER', "charCount" = NULL WHERE "id" = $1`, [a.version]);
});

test('a document in the trash can be restored but takes no new text or stored copies; a purged one is gone for good', async () => {
  const a = await seedUser('a');
  const live = [a.user, a.doc, a.version, 'ENCRYPTED_COPY', 'AVAILABLE', 'encrypted/a/live', 10, hex('c'), 'v1.k.x', null, null, null];
  await db.query(copySql, live);
  await db.query(`UPDATE "Document" SET "deletedAt" = now() WHERE "id" = $1`, [a.doc]);
  await rejects(`INSERT INTO "DocumentChunk" ("userId","documentId","versionId","ordinal","content","charStart","charEnd","chunkerVersion")
                 VALUES ($1,$2,$3,9,'sống lại?',0,9,'c1')`, [a.user, a.doc, a.version], /text cannot be stored/);
  await rejects(copySql, [a.user, a.doc, a.version, 'WEB_SOURCE', 'UPLOADING', 'web-source/a/new', 10, null, null, new Date(), null, null], /live stored copy/);
  await db.query(`UPDATE "Document" SET "deletedAt" = NULL WHERE "id" = $1`, [a.doc]);
  await rejects(`UPDATE "Document" SET "purgedAt" = now() WHERE "id" = $1`, [a.doc], 'Document_purged_is_deleted_check');
  await db.query(`UPDATE "Document" SET "deletedAt" = now(), "purgedAt" = now() WHERE "id" = $1`, [a.doc]);
  await rejects(`UPDATE "Document" SET "deletedAt" = NULL, "purgedAt" = NULL WHERE "id" = $1`, [a.doc], /permanently deleted/);
  await rejects(`UPDATE "Document" SET "purgedAt" = NULL WHERE "id" = $1`, [a.doc], /permanently deleted/);
  await db.query(`UPDATE "FileCopy" SET "state" = 'DELETE_PENDING', "deleteRequestedAt" = now() WHERE "storageKey" = 'encrypted/a/live'`);
  await rejects(`UPDATE "FileCopy" SET "state" = 'AVAILABLE', "deleteRequestedAt" = NULL WHERE "storageKey" = 'encrypted/a/live'`, [], /live stored copy/);
  await db.query(`UPDATE "Document" SET "title" = 'Đã xóa' WHERE "id" = $1`, [a.doc]);
});

const folder = (user, name, parent = null) => id(`INSERT INTO "Folder" ("userId","name","parentId") VALUES ($1,$2,$3)`, [user, name, parent]);

test('names are compared without case or the position of the Vietnamese tone mark', async () => {
  const key = async (value) => (await one('SELECT docflow_name_key($1) AS key', [value])).key;
  for (const [left, right] of [['Hóa đơn', 'hoá đơn'], ['HÓA ĐƠN', 'hoá đơn'], ['Thuý Kiều', 'THÚY KIỀU'], ['quỵ', 'qụy'], ['  Hợp đồng  ', 'hợp đồng'], ['Hóa đơn', 'Ho\u0301a đơn']]) {
    assert.equal(await key(left), await key(right), `${left} = ${right}`);
  }
  for (const [left, right] of [['Hóa', 'Hòa'], ['Hoa', 'Hóa'], ['Hợp đồng', 'Hợp đồng (2)'], ['Dao', 'Đao'], ['Mua', 'Mưa'], ['hóa đơn', 'hóađơn']]) {
    assert.notEqual(await key(left), await key(right), `${left} ≠ ${right}`);
  }
});

test('folders: sibling names are unique per user; names, purposes and ownership are checked', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const home = await folder(a.user, 'Nhà Cầu Giấy');
  await rejects(`INSERT INTO "Folder" ("userId","name") VALUES ($1,'NHÀ CẦU GIẤY')`, [a.user], 'Folder_sibling_name_key');
  const bills = await folder(a.user, 'Hóa đơn', home);
  await rejects(`INSERT INTO "Folder" ("userId","name","parentId") VALUES ($1,'hoá đơn',$2)`, [a.user, home], 'Folder_sibling_name_key');
  await folder(a.user, 'Hóa đơn');
  await folder(b.user, 'Nhà Cầu Giấy');
  await rejects(`UPDATE "Folder" SET "name" = 'nhà cầu giấy', "parentId" = NULL WHERE "id" = $1`, [bills], 'Folder_sibling_name_key');
  for (const name of ['', '  ', ' Lề trái', 'a/b', 'a\\b', 'tab\there', 'x'.repeat(101)]) {
    await rejects(`INSERT INTO "Folder" ("userId","name") VALUES ($1,$2)`, [a.user, name], /Folder_name_check|value too long/);
  }
  await rejects(`INSERT INTO "Folder" ("userId","name","purpose") VALUES ($1,'Mục đích rỗng','  ')`, [a.user], 'Folder_purpose_check');
  await db.query(`UPDATE "Folder" SET "purpose" = 'Giấy tờ căn nhà ở Cầu Giấy' WHERE "id" = $1`, [home]);
  await rejects(`INSERT INTO "Folder" ("userId","name","parentId") VALUES ($1,'Của người khác',$2)`, [b.user, home], 'Folder_parentId_userId_fkey');
  await rejects(`UPDATE "Document" SET "folderId" = $1 WHERE "id" = $2`, [home, b.doc], 'Document_folderId_userId_fkey');
  await db.query(`UPDATE "Document" SET "folderId" = $1 WHERE "id" = $2`, [bills, a.doc]);
  await rejects(`DELETE FROM "Folder" WHERE "id" = $1`, [bills], 'Document_folderId_userId_fkey');
  await rejects(`DELETE FROM "Folder" WHERE "id" = $1`, [home], 'Folder_parentId_userId_fkey');
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  assert.equal((await one(`SELECT count(*)::int AS count FROM "Folder" WHERE "userId" = $1`, [a.user])).count, 0);
});

test('folders: the tree is at most 5 levels deep and never loops, also when a subtree moves', async () => {
  const a = await seedUser('a');
  const chain = [];
  for (let level = 1; level <= 5; level++) chain.push(await folder(a.user, `Cấp ${level}`, chain.at(-1) ?? null));
  await rejects(`INSERT INTO "Folder" ("userId","name","parentId") VALUES ($1,'Cấp 6',$2)`, [a.user, chain[4]], 'Folder_max_depth');
  await rejects(`UPDATE "Folder" SET "parentId" = "id" WHERE "id" = $1`, [chain[0]], /Folder_not_own_parent_check|Folder_no_cycle/);
  await rejects(`UPDATE "Folder" SET "parentId" = $1 WHERE "id" = $2`, [chain[3], chain[0]], 'Folder_no_cycle');
  const other = await folder(a.user, 'Khác');
  const inner = await folder(a.user, 'Trong', other);
  await rejects(`UPDATE "Folder" SET "parentId" = $1 WHERE "id" = $2`, [chain[3], other], 'Folder_max_depth');
  await rejects(`UPDATE "Folder" SET "parentId" = $1 WHERE "id" = $2`, [inner, chain[1]], 'Folder_max_depth');
  await db.query(`UPDATE "Folder" SET "parentId" = $1 WHERE "id" = $2`, [chain[2], other]);
  await db.query(`UPDATE "Folder" SET "parentId" = NULL WHERE "id" = $1`, [chain[4]]);
  await db.query(`UPDATE "Folder" SET "name" = 'Đổi tên không kiểm tra lại cây' WHERE "id" = $1`, [inner]);
});

test('documents: live titles are unique inside a folder, not across folders, users or deleted documents', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const insert = `INSERT INTO "Document" ("userId","title","source","folderId") VALUES ($1,$2,'WEB_UPLOAD',$3)`;
  await rejects(insert, [a.user, 'HỢP ĐỒNG THUÊ', null], 'Document_folder_title_key');
  const box = await folder(a.user, 'Hợp đồng');
  const moved = await id(insert, [a.user, 'hợp đồng thuê', box]);
  await rejects(insert, [a.user, 'Hợp đồng thuê', box], 'Document_folder_title_key');
  await rejects(`UPDATE "Document" SET "folderId" = NULL WHERE "id" = $1`, [moved], 'Document_folder_title_key');
  await db.query(`UPDATE "Document" SET "deletedAt" = now() WHERE "id" = $1`, [a.doc]);
  await db.query(`UPDATE "Document" SET "folderId" = NULL WHERE "id" = $1`, [moved]);
  await db.query(insert, [a.user, 'Hợp đồng thuê (2)', null]);
  assert.equal((await one(`SELECT "title" FROM "Document" WHERE "id" = $1`, [b.doc])).title, 'Hợp đồng thuê');
});

test('trash: nothing live sits inside a deleted folder, deleted names are free, and a purged folder is final', async () => {
  const a = await seedUser('a');
  const home = await folder(a.user, 'Nhà');
  const bills = await folder(a.user, 'Hóa đơn', home);
  await db.query(`UPDATE "Document" SET "folderId" = $1 WHERE "id" = $2`, [bills, a.doc]);
  await db.query(`UPDATE "Document" SET "deletedAt" = now() WHERE "id" = $1`, [a.doc]);
  await db.query(`UPDATE "Folder" SET "deletedAt" = now() WHERE "id" IN ($1,$2)`, [home, bills]);
  await rejects(`UPDATE "Document" SET "deletedAt" = NULL WHERE "id" = $1`, [a.doc], 'Document_live_folder');
  await rejects(`INSERT INTO "Document" ("userId","title","source","folderId") VALUES ($1,'Mới','WEB_UPLOAD',$2)`, [a.user, bills], 'Document_live_folder');
  await rejects(`UPDATE "Folder" SET "deletedAt" = NULL WHERE "id" = $1`, [bills], 'Folder_live_parent');
  await rejects(`INSERT INTO "Folder" ("userId","name","parentId") VALUES ($1,'Con',$2)`, [a.user, home], 'Folder_live_parent');
  const twin = await folder(a.user, 'nhà');
  await rejects(`UPDATE "Folder" SET "deletedAt" = NULL WHERE "id" = $1`, [home], 'Folder_sibling_name_key');
  await db.query(`UPDATE "Folder" SET "deletedAt" = NULL, "name" = 'Nhà (2)' WHERE "id" = $1`, [home]);
  await db.query(`UPDATE "Folder" SET "deletedAt" = NULL WHERE "id" = $1`, [bills]);
  await db.query(`UPDATE "Document" SET "deletedAt" = NULL WHERE "id" = $1`, [a.doc]);
  await rejects(`UPDATE "Folder" SET "purgedAt" = now() WHERE "id" = $1`, [twin], 'Folder_purged_is_deleted_check');
  await db.query(`UPDATE "Folder" SET "deletedAt" = now(), "purgedAt" = now() WHERE "id" = $1`, [twin]);
  await rejects(`UPDATE "Folder" SET "deletedAt" = NULL, "purgedAt" = NULL WHERE "id" = $1`, [twin], /permanently deleted/);
});

test('trash batches: a document or folder only points at a trash item while it is in the trash, and loses the link when the item goes', async () => {
  const a = await seedUser('a');
  const box = await folder(a.user, 'Hộp');
  const item = await id(`INSERT INTO "TrashItem" ("userId","kind","folderId","name","expiresAt") VALUES ($1,'FOLDER',$2,'Hộp', now() + interval '30 days')`, [a.user, box]);
  await rejects(`UPDATE "Document" SET "trashedById" = $1 WHERE "id" = $2`, [item, a.doc], 'Document_trashed_by_check');
  await rejects(`UPDATE "Folder" SET "trashedById" = $1 WHERE "id" = $2`, [item, box], 'Folder_trashed_by_check');
  await rejects(`UPDATE "Document" SET "deletedAt" = now(), "trashedById" = gen_random_uuid() WHERE "id" = $1`, [a.doc], 'Document_trashedById_fkey');
  await db.query(`UPDATE "Folder" SET "deletedAt" = now(), "trashedById" = $1 WHERE "id" = $2`, [item, box]);
  await db.query(`UPDATE "Document" SET "deletedAt" = now(), "trashedById" = $1 WHERE "id" = $2`, [item, a.doc]);
  await rejects(`UPDATE "Document" SET "purgedAt" = now() WHERE "id" = $1`, [a.doc], 'Document_trashed_by_check');
  await db.query(`DELETE FROM "TrashItem" WHERE "id" = $1`, [item]);
  assert.equal((await one(`SELECT "trashedById" FROM "Document" WHERE "id" = $1`, [a.doc])).trashedById, null);
  assert.equal((await one(`SELECT "trashedById" FROM "Folder" WHERE "id" = $1`, [box])).trashedById, null);
});

test('trash items: one per target, the right target for each kind, a real expiry, and they go with their target', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const box = await folder(a.user, 'Hộp');
  const insert = `INSERT INTO "TrashItem" ("userId","kind","documentId","folderId","name","expiresAt") VALUES ($1,$2,$3,$4,'x', now() + interval '30 days')`;
  await rejects(insert, [b.user, 'DOCUMENT', a.doc, null], 'TrashItem_documentId_userId_fkey');
  await rejects(insert, [b.user, 'FOLDER', null, box], 'TrashItem_folderId_userId_fkey');
  await db.query(insert, [a.user, 'DOCUMENT', a.doc, null]);
  await db.query(insert, [a.user, 'FOLDER', null, box]);
  await rejects(insert, [a.user, 'DOCUMENT', a.doc, null], 'TrashItem_document_key');
  await rejects(insert, [a.user, 'FOLDER', null, box], 'TrashItem_folder_key');
  for (const [kind, documentId, folderId] of [['FOLDER', a.doc, null], ['DOCUMENT', null, box], ['DOCUMENT', a.doc, box], ['DOCUMENT', null, null]]) {
    await rejects(insert, [a.user, kind, documentId, folderId], 'TrashItem_target_check');
  }
  await rejects(`INSERT INTO "TrashItem" ("userId","kind","documentId","name","expiresAt") VALUES ($1,'DOCUMENT',$2,'x', now() - interval '1 day')`, [b.user, b.doc], 'TrashItem_expiry_check');
  await rejects(`INSERT INTO "TrashItem" ("userId","kind","documentId","name","expiresAt","documentCount") VALUES ($1,'DOCUMENT',$2,'x', now() + interval '1 day', -1)`, [b.user, b.doc], 'TrashItem_counts_check');
  await db.query(`DELETE FROM "Folder" WHERE "id" = $1`, [box]);
  assert.equal((await one(`SELECT count(*)::int AS count FROM "TrashItem" WHERE "userId" = $1`, [a.user])).count, 1);
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  assert.equal((await one(`SELECT count(*)::int AS count FROM "TrashItem"`)).count, 0);
});

test('the separate "delete original" state is gone: no ORIGINAL trash kind and no originalTrashedAt column', async () => {
  const kinds = (await db.query(`SELECT e."enumlabel" FROM pg_enum e JOIN pg_type t ON t."oid" = e."enumtypid" WHERE t."typname" = 'TrashKind' ORDER BY e."enumsortorder"`)).rows;
  assert.deepEqual(kinds.map((row) => row.enumlabel), ['DOCUMENT', 'FOLDER']);
  const column = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'Document' AND column_name = 'originalTrashedAt'`);
  assert.equal(column.rows.length, 0);
  const a = await seedUser('a');
  await rejects(`INSERT INTO "TrashItem" ("userId","kind","documentId","name","expiresAt") VALUES ($1,'ORIGINAL',$2,'x', now() + interval '1 day')`, [a.user, a.doc], 'TrashKind');
});

test('summaries: one per version, same owner and document, the status matches what is stored, a photo template only on a ready one, and an edit needs no model', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const insert = `INSERT INTO "Summary" ("userId","documentId","versionId","status","text","keyPoints","errorCode","modelId","promptVersion")
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`;
  const row = (patch = {}) => {
    const value = { user: a.user, doc: a.doc, version: a.version, status: 'READY', text: 'Hợp đồng thuê nhà.', keyPoints: '["Tiền thuê 8.000.000 đồng"]', errorCode: null, modelId: 'qwen3.5:9b', promptVersion: 's1', ...patch };
    return [value.user, value.doc, value.version, value.status, value.text, value.keyPoints, value.errorCode, value.modelId, value.promptVersion];
  };
  await rejects(insert, row({ status: 'PENDING' }), 'Summary_ready_has_text_check');
  await rejects(insert, row({ text: null }), 'Summary_ready_has_text_check');
  await rejects(insert, row({ modelId: null }), 'Summary_ready_has_model_check');
  await rejects(insert, row({ status: 'FAILED', text: null }), 'Summary_failed_has_code_check');
  await rejects(insert, row({ errorCode: 'AI_UNAVAILABLE' }), 'Summary_failed_has_code_check');
  await rejects(insert, row({ text: '' }), 'Summary_text_length_check');
  await rejects(insert, row({ text: 'x'.repeat(4001) }), 'Summary_text_length_check');
  await rejects(insert, row({ keyPoints: '{"a":1}' }), 'Summary_key_points_check');
  await rejects(insert, row({ keyPoints: JSON.stringify(Array(11).fill('ý')) }), 'Summary_key_points_check');
  await rejects(insert, row({ user: a.user, doc: b.doc, version: b.version }), 'Summary_documentId_userId_fkey');
  await rejects(insert, row({ version: b.version }), 'Summary_versionId_documentId_fkey');
  await db.query(insert, row());
  await rejects(insert, row({ status: 'PENDING', text: null }), 'Summary_versionId_key');
  const details = (value) => db.query(`UPDATE "Summary" SET "details" = $2 WHERE "versionId" = $1`, [a.version, value]);
  await details('{"setting":"outdoor","peopleCount":2}');
  await rejects(`UPDATE "Summary" SET "details" = '[1]' WHERE "versionId" = $1`, [a.version], 'Summary_details_check');
  await rejects(`UPDATE "Summary" SET "status" = 'PENDING', "text" = NULL WHERE "versionId" = $1`, [a.version], 'Summary_details_check');
  await db.query(`UPDATE "Summary" SET "details" = NULL, "modelId" = NULL, "promptVersion" = NULL, "editedAt" = now() WHERE "versionId" = $1`, [a.version]);
  await rejects(`UPDATE "Summary" SET "editedAt" = NULL WHERE "versionId" = $1`, [a.version], 'Summary_ready_has_model_check');
  await rejects(`UPDATE "Summary" SET "status" = 'FAILED', "text" = NULL, "errorCode" = 'X' WHERE "versionId" = $1`, [a.version], 'Summary_edited_is_ready_check');
  await db.query(insert, row({ user: b.user, doc: b.doc, version: b.version, status: 'FAILED', text: null, keyPoints: '[]', errorCode: 'NO_TEXT', modelId: null, promptVersion: null }));
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  assert.equal((await one(`SELECT count(*)::int AS n FROM "Summary"`)).n, 1, 'a summary goes with its owner; others stay');
});

test('organize: one embedding per version with a real hash, kept with its owner, and the vector type is available', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const insert = `INSERT INTO "DocumentEmbedding" ("userId","documentId","versionId","model","inputHash","embedding") VALUES ($1,$2,$3,'m',$4,$5)`;
  await rejects(insert, [b.user, b.doc, b.version, 'xyz', '[0,1,0]'], 'DocumentEmbedding_input_hash_check');
  await rejects(insert, [a.user, b.doc, b.version, hex('c'), '[0,1,0]'], 'DocumentEmbedding_documentId_userId_fkey');
  await rejects(insert, [b.user, b.doc, a.version, hex('c'), '[0,1,0]'], 'DocumentEmbedding_versionId_documentId_fkey');
  await db.query(insert, [a.user, a.doc, a.version, hex('a'), '[1,0,0]']);
  await rejects(insert, [a.user, a.doc, a.version, hex('b'), '[0,1,0]'], 'DocumentEmbedding_versionId_key');
  const { similarity } = await one(`SELECT 1 - ("embedding" <=> '[1,0,0]') AS similarity FROM "DocumentEmbedding"`);
  assert.equal(Number(similarity), 1);
  const { centre } = await one(`SELECT AVG("embedding")::text AS centre FROM "DocumentEmbedding"`);
  assert.equal(centre, '[1,0,0]');
  const folder = await id(`INSERT INTO "Folder" ("userId","name") VALUES ($1,'Giải tích 2')`, [a.user]);
  const folderInsert = `INSERT INTO "FolderEmbedding" ("folderId","userId","model","inputHash","embedding") VALUES ($1,$2,'m',$3,'[1,0,0]')`;
  await rejects(folderInsert, [folder, b.user, hex('b')], 'FolderEmbedding_folderId_userId_fkey');
  await db.query(folderInsert, [folder, a.user, hex('a')]);
  await db.query(`UPDATE "Document" SET "organizeRequestedAt" = now() WHERE "id" = $1`, [a.doc]);
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  assert.equal((await one(`SELECT count(*)::int AS n FROM "DocumentEmbedding"`)).n + (await one(`SELECT count(*)::int AS n FROM "FolderEmbedding"`)).n, 0);
});

test('organize: a suggestion points at one target, auto moves are recorded, and a document has at most one open suggestion', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const folder = await id(`INSERT INTO "Folder" ("userId","name") VALUES ($1,'Giải tích 2')`, [a.user]);
  const other = await id(`INSERT INTO "Folder" ("userId","name") VALUES ($1,'Khác')`, [b.user]);
  const insert = `INSERT INTO "FolderSuggestion" ("userId","documentId","folderId","newFolderName","newParentId","groupKey","score","mode","status","appliedAt")
                  VALUES ($1,$2,$3,$4,$5,'g1',$6,$7,$8,$9)`;
  const row = (patch = {}) => {
    const r = { user: a.user, doc: a.doc, folder, name: null, parent: null, score: 0.8, mode: 'REVIEW', status: 'PENDING', appliedAt: null, ...patch };
    return [r.user, r.doc, r.folder, r.name, r.parent, r.score, r.mode, r.status, r.appliedAt];
  };
  await rejects(insert, row({ folder: null }), 'FolderSuggestion_target_check');
  await rejects(insert, row({ name: 'Mới' }), 'FolderSuggestion_target_check');
  await rejects(insert, row({ parent: folder }), 'FolderSuggestion_parent_check');
  await rejects(insert, row({ folder: null, name: '  ' }), 'FolderSuggestion_name_check');
  await rejects(insert, row({ score: 1.5 }), 'FolderSuggestion_score_check');
  await rejects(insert, row({ mode: 'AUTO', status: 'AUTO_APPLIED' }), 'FolderSuggestion_applied_check');
  await rejects(insert, row({ mode: 'REVIEW', status: 'AUTO_APPLIED', appliedAt: '2026-12-02T00:00:00Z' }), 'FolderSuggestion_auto_check');
  await rejects(insert, row({ mode: 'AUTO', folder: null, name: 'Mới' }), 'FolderSuggestion_auto_check');
  await rejects(insert, row({ folder: other }), 'FolderSuggestion_folderId_userId_fkey');
  await rejects(insert, row({ user: b.user }), 'FolderSuggestion_documentId_userId_fkey');
  await db.query(insert, row());
  await rejects(insert, row(), 'FolderSuggestion_open_key');
  await db.query(insert, row({ status: 'REJECTED' }));
  await db.query(insert, row({ mode: 'AUTO', status: 'AUTO_APPLIED', appliedAt: '2026-12-02T00:00:00Z' }).map((v, i) => (i === 7 ? 'AUTO_APPLIED' : v)));
  await db.query(insert, row({ folder: null, name: 'Chuyến đi Đà Lạt', parent: folder, status: 'STALE' }));
  await db.query(`DELETE FROM "Folder" WHERE "id" = $1`, [folder]).catch(() => undefined);
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  assert.equal((await one(`SELECT count(*)::int AS n FROM "FolderSuggestion"`)).n, 0, 'suggestions go with their owner');
});

test('document types: codes are upper-case identifiers, names are not blank, field schemas are objects and rules are arrays', async () => {
  const insert = `INSERT INTO "DocumentType" ("code","name","pathTemplate","fieldSchema","obligationRules","schemaVersion") VALUES ($1,$2,'Khác',$3,$4,$5)`;
  const row = (patch = {}) => {
    const value = { code: 'UTILITY_BILL', name: 'Hóa đơn tiện ích', fieldSchema: '{"version":1,"fields":[]}', rules: '[]', schemaVersion: 1, ...patch };
    return [value.code, value.name, value.fieldSchema, value.rules, value.schemaVersion];
  };
  await rejects(insert, row({ code: 'utility_bill' }), 'DocumentType_code_check');
  await rejects(insert, row({ code: 'X' }), 'DocumentType_code_check');
  await rejects(insert, row({ name: '  ' }), 'DocumentType_name_check');
  await rejects(insert, row({ fieldSchema: '[]' }), 'DocumentType_json_check');
  await rejects(insert, row({ rules: '{}' }), 'DocumentType_json_check');
  await rejects(insert, row({ schemaVersion: 0 }), 'DocumentType_schemaVersion_check');
  await db.query(insert, row());
});

test('extracted metadata: confidence is a ratio, CONFIRMED carries its date and fields, JSON is an object, one pending per version and one confirmed per document', async () => {
  const a = await seedUser('a');
  const insert = `INSERT INTO "ExtractedMetadata" ("userId","documentId","versionId","status","typeCode","confidence","fields","evidence","confirmedFields","modelId","promptVersion","schemaVersion","confirmedAt","revision")
                  VALUES ($1,$2,$3,$4,'RENTAL_CONTRACT',$5,$6,$7,$8,'qwen3.5:9b','e1',$9,$10,$11)`;
  const row = (patch = {}) => {
    const value = { status: 'PENDING', confidence: 0.8, fields: '{}', evidence: '{}', confirmedFields: null, schemaVersion: 1, confirmedAt: null, revision: 1, ...patch };
    return [a.user, a.doc, a.version, value.status, value.confidence, value.fields, value.evidence, value.confirmedFields, value.schemaVersion, value.confirmedAt, value.revision];
  };
  await rejects(insert, row({ confidence: 1.5 }), 'ExtractedMetadata_confidence_check');
  await rejects(insert, row({ confidence: -0.1 }), 'ExtractedMetadata_confidence_check');
  await rejects(insert, row({ confirmedAt: new Date() }), 'ExtractedMetadata_confirmed_check');
  await rejects(insert, row({ status: 'SUPERSEDED', confirmedAt: new Date() }), 'ExtractedMetadata_confirmed_check');
  await rejects(insert, row({ fields: '[]' }), 'ExtractedMetadata_json_check');
  await rejects(insert, row({ evidence: '"x"' }), 'ExtractedMetadata_json_check');
  await rejects(insert, row({ schemaVersion: 0 }), 'ExtractedMetadata_schemaVersion_check');
  await rejects(insert, row({ revision: 0 }), 'ExtractedMetadata_revision_check');
  await db.query(insert, row({ confidence: null }));
  await rejects(insert, row(), 'ExtractedMetadata_one_pending_per_version_key');
  await db.query(insert, row({ status: 'REJECTED' }));
  await db.query(insert, row({ status: 'REJECTED' }));
  await rejects(insert, row({ status: 'CONFIRMED', confirmedAt: new Date() }), 'ExtractedMetadata_confirmed_check');
  await rejects(insert, row({ status: 'CONFIRMED', confirmedAt: new Date(), confirmedFields: '{}' }), 'ExtractedMetadata_one_confirmed_per_document_key');
  await rejects(`UPDATE "ExtractedMetadata" SET "status" = 'SUPERSEDED' WHERE "id" = $1`, [a.meta], 'ExtractedMetadata_confirmed_check');
  await db.query(`UPDATE "ExtractedMetadata" SET "status" = 'SUPERSEDED', "confirmedAt" = NULL, "confirmedFields" = NULL WHERE "id" = $1`, [a.meta]);
  await db.query(insert, row({ status: 'CONFIRMED', confirmedAt: new Date(), confirmedFields: '{"monthlyRent":8000000}' }));
});

test('obligations: stable lower-case source keys, a title, ordered dates and a bounded notice period', async () => {
  const a = await seedUser('a');
  const insert = `INSERT INTO "Obligation" ("userId","documentId","versionId","metadataId","sourceKey","title","startDate","endDate","noticePeriodDays","revision")
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`;
  const row = (patch = {}) => {
    const value = { sourceKey: 'rent.contract_end', title: 'Hết hạn hợp đồng', startDate: '2026-01-01', endDate: '2027-01-01', notice: 30, revision: 1, ...patch };
    return [a.user, a.doc, a.version, a.meta, value.sourceKey, value.title, value.startDate, value.endDate, value.notice, value.revision];
  };
  await rejects(insert, row({ sourceKey: 'Rent.End' }), 'Obligation_sourceKey_check');
  await rejects(insert, row({ title: '   ' }), 'Obligation_title_check');
  await rejects(insert, row({ endDate: '2025-12-31' }), 'Obligation_dates_check');
  await rejects(insert, row({ notice: 4000 }), 'Obligation_noticePeriodDays_check');
  await rejects(insert, row({ revision: 0 }), 'Obligation_revision_check');
  await db.query(insert, row({ startDate: null, notice: null }));
});

test('actions: amount and currency go together, recurrence is a small RRULE subset, dates are ordered, leads are bounded', async () => {
  const a = await seedUser('a');
  const insert = `INSERT INTO "Action" ("userId","obligationId","kind","title","amount","currency","recurrence","anchorDate","untilDate","timezone","leadMinutes")
                  VALUES ($1,$2,'PAYMENT',$3,$4,$5,$6,$7,$8,$9,$10)`;
  const row = (patch = {}) => {
    const value = {
      title: 'Đóng tiền thuê', amount: 8000000, currency: 'VND', recurrence: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31', anchor: '2026-01-31',
      until: '2027-01-31', timezone: 'Asia/Ho_Chi_Minh', leads: [10080, 4320, 0], ...patch,
    };
    return [a.user, a.obligation, value.title, value.amount, value.currency, value.recurrence, value.anchor, value.until, value.timezone, value.leads];
  };
  await rejects(insert, row({ currency: null }), 'Action_money_check');
  await rejects(insert, row({ amount: null }), 'Action_money_check');
  await rejects(insert, row({ amount: -1 }), 'Action_money_check');
  await rejects(insert, row({ currency: 'vnd' }), 'Action_money_check');
  await rejects(insert, row({ recurrence: 'FREQ=DAILY;INTERVAL=1' }), 'Action_recurrence_check');
  await rejects(insert, row({ recurrence: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=32' }), 'Action_recurrence_check');
  await rejects(insert, row({ anchor: null }), 'Action_schedule_check');
  await rejects(insert, row({ until: '2025-01-01' }), 'Action_schedule_check');
  await rejects(insert, row({ timezone: '../etc' }), 'Action_timezone_format_check');
  await rejects(insert, row({ leads: [-1] }), 'Action_leadMinutes_check');
  await rejects(insert, row({ leads: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }), 'Action_leadMinutes_check');
  await rejects(insert, row({ title: '' }), 'Action_title_check');
  await db.query(insert, row());
  await db.query(insert, row({ amount: null, currency: null, recurrence: null, until: null, leads: [] }));
  await db.query(insert, row({ recurrence: 'FREQ=YEARLY;INTERVAL=1' }));
});

test('events: exactly one of dueDate/dueAt, DONE carries completedAt, keys are safe', async () => {
  const a = await seedUser('a');
  const insert = `INSERT INTO "Event" ("userId","actionId","occurrenceKey","dueDate","dueAt","status","completedAt") VALUES ($1,$2,$3,$4,$5,$6,$7)`;
  const row = (patch = {}) => {
    const value = { key: '2026-12-05', dueDate: '2026-12-05', dueAt: null, status: 'UPCOMING', completedAt: null, ...patch };
    return [a.user, a.action, value.key, value.dueDate, value.dueAt, value.status, value.completedAt];
  };
  await rejects(insert, row({ dueDate: null }), 'Event_due_check');
  await rejects(insert, row({ dueAt: new Date() }), 'Event_due_check');
  await rejects(insert, row({ status: 'DONE' }), 'Event_completed_check');
  await rejects(insert, row({ completedAt: new Date() }), 'Event_completed_check');
  await rejects(insert, row({ key: ' x' }), 'Event_occurrenceKey_check');
  await db.query(insert, row());
  await db.query(insert, row({ key: '2027-01-05', dueDate: '2027-01-05', status: 'DONE', completedAt: new Date() }));
});

test('reminders: bounded lead and counters, a lease has owner and expiry together, SENT carries sentAt', async () => {
  const a = await seedUser('a');
  const insert = `INSERT INTO "Reminder" ("userId","eventId","integrationId","leadMinutes","scheduledAt","status","attempts","deliveryGeneration","leaseOwner","leaseUntil","sentAt")
                  VALUES ($1,$2,$3,$4,now(),$5,$6,$7,$8,$9,$10)`;
  const row = (patch = {}) => {
    const value = { lead: 4320, status: 'PENDING', attempts: 0, generation: 1, owner: null, until: null, sentAt: null, ...patch };
    return [a.user, a.event, a.integration, value.lead, value.status, value.attempts, value.generation, value.owner, value.until, value.sentAt];
  };
  await rejects(insert, row({ lead: -1 }), 'Reminder_leadMinutes_check');
  await rejects(insert, row({ attempts: -1 }), 'Reminder_counters_check');
  await rejects(insert, row({ generation: 0 }), 'Reminder_counters_check');
  await rejects(insert, row({ owner: 'worker-1' }), 'Reminder_lease_check');
  await rejects(insert, row({ status: 'SENT' }), 'Reminder_sent_check');
  await rejects(insert, row({ sentAt: new Date() }), 'Reminder_sent_check');
  await db.query(insert, row({ owner: 'worker-1', until: new Date() }));
  await db.query(insert, row({ lead: 0, status: 'SENT', sentAt: new Date() }));
  const { count } = await one(`SELECT count(*)::int AS count FROM pg_indexes WHERE indexname = 'Reminder_due_idx'`);
  assert.equal(count, 1);
});

test('integrations: Telegram targets are private chat ids, enabled needs verified, codes are hashes, one verified owner per chat', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const set = (patch, where = a.integration) => {
    const keys = Object.keys(patch);
    return [`UPDATE "Integration" SET ${keys.map((key, index) => `"${key}" = $${index + 2}`).join(', ')} WHERE "id" = $1`, [where, ...keys.map((key) => patch[key])]];
  };
  await rejects(...set({ target: '-1001234567' }), 'Integration_target_check');
  await rejects(...set({ target: 'abc' }), 'Integration_target_check');
  await rejects(...set({ target: '1'.repeat(33) }), 'Integration_target_check');
  await rejects(...set({ target: null }), 'Integration_verified_check');
  await rejects(...set({ verifiedAt: null }), 'Integration_verified_check');
  await rejects(...set({ verificationCodeHash: hex('a') }), 'Integration_code_check');
  await rejects(...set({ verificationCodeHash: 'X'.repeat(64), verificationExpiresAt: new Date() }), 'Integration_code_check');
  await rejects(...set({ verificationExpiresAt: new Date() }), 'Integration_code_check');
  await db.query(...set({ verificationCodeHash: hex('a'), verificationExpiresAt: new Date() }));
  await rejects(...set({ target: '123456789' }, b.integration), 'Integration_verified_target_key');
  await db.query(...set({ enabled: false, verifiedAt: null, target: '123456789' }, b.integration));
  await db.query(...set({ enabled: false, verifiedAt: null, target: null }));
  await db.query(...set({ target: '123456789', verifiedAt: new Date(), enabled: true }, b.integration));
  const email = `INSERT INTO "Integration" ("userId","kind","target") VALUES ($1,'EMAIL',$2)`;
  await rejects(email, [a.user, 'A@Example.com'], 'Integration_target_check');
  await rejects(email, [a.user, '@example.com'], 'Integration_target_check');
  await db.query(email, [a.user, 'a@example.com']);
});

test('notifications: non-negative attempts, generation from 1, SENT carries sentAt; snoozed reminders have a due index', async () => {
  const a = await seedUser('a');
  const insert = `INSERT INTO "Notification" ("userId","reminderId","deliveryGeneration","idempotencyKey","status","attempts","sentAt") VALUES ($1,$2,$3,$4,$5,$6,$7)`;
  const row = (patch = {}) => {
    const value = { generation: 2, key: 'a:reminder:2', status: 'PENDING', attempts: 0, sentAt: null, ...patch };
    return [a.user, a.reminder, value.generation, value.key, value.status, value.attempts, value.sentAt];
  };
  await rejects(insert, row({ attempts: -1 }), 'Notification_counters_check');
  await rejects(insert, row({ generation: 0 }), 'Notification_counters_check');
  await rejects(insert, row({ status: 'SENT' }), 'Notification_sent_check');
  await rejects(insert, row({ sentAt: new Date() }), 'Notification_sent_check');
  await db.query(insert, row({ status: 'SENT', attempts: 1, sentAt: new Date() }));
  await db.query(insert, row({ generation: 3, key: 'a:reminder:3', status: 'UNKNOWN', attempts: 1 }));
  const { count } = await one(`SELECT count(*)::int AS count FROM pg_indexes WHERE indexname = 'Reminder_effective_due_idx'`);
  assert.equal(count, 1);
});

test('search: docflow_fold removes Vietnamese accents for every tone-mark style and chunks get a folded tsvector', async () => {
  const { a, b, c } = await one(`SELECT docflow_fold('HÓA ĐƠN Tiền điện') AS a, docflow_fold('hoá đơn') AS b, docflow_fold($1) AS c`, ['Hóa đơn']);
  assert.equal(a, 'hoa don tien dien');
  assert.equal(b, 'hoa don');
  assert.equal(c, 'hoa don');
  const u = await seedUser('a');
  const { hit } = await one(`SELECT "searchVector" @@ to_tsquery('simple', 'tien & thue') AS hit FROM "DocumentChunk" WHERE "id" = $1`, [u.chunk]);
  assert.equal(hit, true);
});

test('search: one index row per document, owned by the same user, amounts paired with currency, removed with the account', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const insert = `INSERT INTO "DocumentSearch" ("documentId","userId","foldedTitle","foldedMeta","counterparty","foldedCounterparty","businessDates","minAmount","maxAmount","currency")
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`;
  const row = (patch = {}) => {
    const v = { doc: a.doc, user: a.user, title: 'hop dong thue', meta: 'tien thue', party: 'Ông A', folded: 'ong a', dates: '{2026-01-01}', min: 8000000, max: 16000000, currency: 'VND', ...patch };
    return [v.doc, v.user, v.title, v.meta, v.party, v.folded, v.dates, v.min, v.max, v.currency];
  };
  await rejects(insert, row({ user: b.user }), 'DocumentSearch_documentId_userId_fkey');
  await rejects(insert, row({ currency: null }), 'DocumentSearch_amount_check');
  await rejects(insert, row({ min: 2, max: 1 }), 'DocumentSearch_amount_check');
  await rejects(insert, row({ min: -1 }), 'DocumentSearch_amount_check');
  await rejects(insert, row({ currency: 'vnd' }), 'DocumentSearch_amount_check');
  await rejects(insert, row({ folded: null }), 'DocumentSearch_counterparty_check');
  await db.query(insert, row());
  await rejects(insert, row(), 'DocumentSearch_pkey');
  const { hit } = await one(`SELECT "searchVector" @@ to_tsquery('simple', 'thue:*') AS hit FROM "DocumentSearch" WHERE "documentId" = $1`, [a.doc]);
  assert.equal(hit, true);
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  const { count } = await one(`SELECT count(*)::int AS count FROM "DocumentSearch" WHERE "documentId" = $1`, [a.doc]);
  assert.equal(count, 0);
});

test('search: chunk vectors belong to the same version and user, one per chunk, and go with the account', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const hash = 'c'.repeat(64);
  const insert = `INSERT INTO "ChunkEmbedding" ("userId","documentId","versionId","chunkId","model","inputHash","embedding") VALUES ($1,$2,$3,$4,$5,$6,$7)`;
  await rejects(insert, [a.user, a.doc, a.version, a.chunk, 'm', 'xyz', '[0,1]'], 'ChunkEmbedding_inputHash_check');
  await rejects(insert, [a.user, a.doc, a.version, a.chunk, ' ', hash, '[0,1]'], 'ChunkEmbedding_model_check');
  await rejects(insert, [a.user, a.doc, a.version, b.chunk, 'm', hash, '[0,1]'], 'ChunkEmbedding_chunkId_versionId_fkey');
  await rejects(insert, [b.user, a.doc, a.version, a.chunk, 'm', hash, '[0,1]'], 'ChunkEmbedding_documentId_userId_fkey');
  await db.query(insert, [a.user, a.doc, a.version, a.chunk, 'm', hash, '[0,1]']);
  await rejects(insert, [a.user, a.doc, a.version, a.chunk, 'm', hash, '[1,0]'], 'ChunkEmbedding_chunkId_key');
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  const { count } = await one(`SELECT count(*)::int AS count FROM "ChunkEmbedding"`);
  assert.equal(count, 0);
});

test('Q&A: a conversation scope names exactly one matching target of the same user', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const insert = `INSERT INTO "Conversation" ("userId","title","scope","documentId","docType","folderId") VALUES ($1,$2,$3,$4,$5,$6)`;
  await rejects(insert, [a.user, ' ', 'ALL', null, null, null], 'Conversation_title_check');
  await rejects(insert, [a.user, 'Hỏi', 'ALL', a.doc, null, null], 'Conversation_scope_check');
  await rejects(insert, [a.user, 'Hỏi', 'DOCUMENT', null, null, null], 'Conversation_scope_check');
  await rejects(insert, [a.user, 'Hỏi', 'DOC_TYPE', null, 'rental', null], 'Conversation_docType_check');
  await rejects(insert, [a.user, 'Hỏi', 'DOCUMENT', b.doc, null, null], 'Conversation_documentId_userId_fkey');
  const folderB = await id(`INSERT INTO "Folder" ("userId","name") VALUES ($1,'Nhà')`, [b.user]);
  await rejects(insert, [a.user, 'Hỏi', 'FOLDER', null, null, folderB], 'Conversation_folderId_userId_fkey');
  await db.query(insert, [a.user, 'Hỏi', 'DOCUMENT', a.doc, null, null]);
  await db.query(insert, [a.user, 'Hỏi', 'DOC_TYPE', null, 'RENTAL_CONTRACT', null]);
});

test('Q&A: turns are ordered, one pending per conversation, answers carry citations and never cross users', async () => {
  const a = await seedUser('a');
  const b = await seedUser('b');
  const conversation = await id(`INSERT INTO "Conversation" ("userId","title") VALUES ($1,'Tiền cọc')`, [a.user]);
  const insert = `INSERT INTO "Question" ("userId","conversationId","turnNumber","question","status","answer","citations","citedDocumentIds","answeredAt","errorCode")
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`;
  const row = (patch = {}) => {
    const v = { user: a.user, conversation, turn: 1, question: 'Tiền cọc bao nhiêu?', status: 'PENDING', answer: null, citations: '[]', cited: [], answeredAt: null, error: null, ...patch };
    return [v.user, v.conversation, v.turn, v.question, v.status, v.answer, v.citations, v.cited, v.answeredAt, v.error];
  };
  await rejects(insert, row({ question: ' a ' }), 'Question_question_check');
  await rejects(insert, row({ turn: 0 }), 'Question_turnNumber_check');
  await rejects(insert, row({ user: b.user }), 'Question_conversationId_userId_fkey');
  await rejects(insert, row({ status: 'ANSWERED', answer: 'Cọc 10 triệu [1].', answeredAt: new Date() }), 'Question_status_check');
  await rejects(insert, row({ status: 'NOT_FOUND', answer: 'Không tìm thấy', citations: '[{"index":1}]', cited: [a.doc], answeredAt: new Date() }), 'Question_status_check');
  await rejects(insert, row({ status: 'FAILED' }), 'Question_status_check');
  await rejects(insert, row({ citations: '{}' }), 'Question_citations_check');
  await db.query(insert, row());
  await rejects(insert, row({ turn: 2 }), 'Question_one_pending_per_conversation_idx');
  await rejects(insert, row({ status: 'FAILED', error: 'AI_UNAVAILABLE' }), 'Question_conversationId_turnNumber_key');
  await db.query(insert, row({ turn: 2, status: 'ANSWERED', answer: 'Cọc 10 triệu [1].', citations: '[{"index":1,"source":"chunk"}]', cited: [a.doc], answeredAt: new Date() }));
  const { count: hits } = await one(`SELECT count(*)::int AS count FROM "Question" WHERE "citedDocumentIds" && ARRAY[$1::uuid]`, [a.doc]);
  assert.equal(hits, 1);
  await db.query(`DELETE FROM "Conversation" WHERE "id" = $1`, [conversation]);
  const { count } = await one(`SELECT count(*)::int AS count FROM "Question" WHERE "userId" = $1`, [a.user]);
  assert.equal(count, 0, 'deleting a conversation removes its turns');
});

test('Q&A: at most three pinned documents, and a draft answer only while the turn is pending', async () => {
  const a = await seedUser('a');
  const conversation = await id(`INSERT INTO "Conversation" ("userId","title") VALUES ($1,'Ghim')`, [a.user]);
  const insert = `INSERT INTO "Question" ("userId","conversationId","turnNumber","question","pinnedDocumentIds","draftAnswer") VALUES ($1,$2,$3,'Hỏi gì?',$4,$5)`;
  const four = Array.from({ length: 4 }, () => crypto.randomUUID());
  await rejects(insert, [a.user, conversation, 1, four, null], 'Question_pinnedDocumentIds_check');
  await rejects(insert, [a.user, conversation, 1, [a.doc, null], null], 'Question_pinnedDocumentIds_check');
  await rejects(insert, [a.user, conversation, 1, [], 'x'.repeat(8_001)], 'Question_draftAnswer_check');
  const question = await id(insert, [a.user, conversation, 1, [a.doc], 'Đang soạn']);
  await rejects(`UPDATE "Question" SET "status" = 'FAILED', "errorCode" = 'AI_UNAVAILABLE' WHERE "id" = $1`, [question], 'Question_draftAnswer_check');
  await db.query(`UPDATE "Question" SET "status" = 'FAILED', "errorCode" = 'AI_UNAVAILABLE', "draftAnswer" = NULL WHERE "id" = $1`, [question]);
  const { count } = await one(`SELECT count(*)::int AS count FROM "Question" WHERE "pinnedDocumentIds" && ARRAY[$1::uuid]`, [a.doc]);
  assert.equal(count, 1);
});

test('Q&A: conversations and questions go with the account', async () => {
  const a = await seedUser('a');
  const conversation = await id(`INSERT INTO "Conversation" ("userId","title","scope","documentId") VALUES ($1,'Hỏi','DOCUMENT',$2)`, [a.user, a.doc]);
  await db.query(`INSERT INTO "Question" ("userId","conversationId","turnNumber","question") VALUES ($1,$2,1,'Tiền cọc?')`, [a.user, conversation]);
  await db.query(`INSERT INTO "AIJob" ("userId","kind","idempotencyKey","priority","payload") VALUES ($1,'ANSWER','answer:x',10,'{"questionId":"x"}')`, [a.user]);
  await db.query(`DELETE FROM "User" WHERE "id" = $1`, [a.user]);
  const { count } = await one(`SELECT (SELECT count(*) FROM "Conversation") + (SELECT count(*) FROM "Question") AS count`);
  assert.equal(Number(count), 0);
});
