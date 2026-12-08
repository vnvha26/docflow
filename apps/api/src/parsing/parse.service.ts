import { Inject, Injectable, Logger } from '@nestjs/common';
import { ParseState, Prisma } from '@prisma/client';
import { FileVault } from '../crypto/file-vault.service';
import { lockUserFiles } from '../database/locks';
import { PrismaService } from '../database/prisma.service';
import { ClaimedJob, JobQueue } from '../jobs/job-queue.service';
import { IMAGE_MIME_TYPES } from '../documents/file-type';
import { queueClassify } from '../extraction/classify.service';
import { CLASSIFY_PROMPT_VERSION } from '../extraction/classify-text';
import { OcrClient, OcrError } from '../ocr/ocr-client';
import { DocumentUnavailableError, RetentionService } from '../retention/retention.service';
import { ObjectStorage } from '../storage/object-storage';
import { readOriginal } from '../storage/read-original';
import { queueSummary } from '../summary/summary.service';
import { PHOTO_PROMPT_VERSION, SUMMARY_PROMPT_VERSION } from '../summary/summary-text';
import { CHUNKER_VERSION, chunkText } from './chunker';
import { extractPages, ParserCrashedError } from './text-extract';
import { assertRawLength, assessText, normalizePages, parserVersion, ParserFailedError, UnsupportedCode, UnsupportedDocumentError } from './text';

const PARSE_LEASE_SECONDS = 300;
const STORE_TRANSACTION = { maxWait: 10_000, timeout: 60_000 };
const DONE: ParseState[] = ['SUCCEEDED', 'UNSUPPORTED'];

type Outcome =
  | { kind: 'parsed'; text: string; pageStarts: number[] | null; pageCount: number | null }
  | { kind: 'unsupported'; code: string }
  | { kind: 'failed'; code: string };

interface Target { userId: string; documentId: string; versionId: string }

@Injectable()
export class ParseService {
  private readonly logger = new Logger(ParseService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ObjectStorage) private readonly storage: ObjectStorage,
    @Inject(FileVault) private readonly vault: FileVault,
    @Inject(RetentionService) private readonly retention: RetentionService,
    @Inject(JobQueue) private readonly jobs: JobQueue,
    @Inject(OcrClient) private readonly ocr: OcrClient,
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    if (!job.documentId || !job.versionId) throw new Error('INVALID_JOB');
    const target = { userId: job.userId, documentId: job.documentId, versionId: job.versionId };
    const version = await this.prisma.documentVersion.findFirst({
      where: { id: target.versionId, documentId: target.documentId, userId: target.userId, document: { deletedAt: null } },
      select: { mimeType: true, byteSize: true, parseState: true },
    });
    if (!version || DONE.includes(version.parseState)) return;
    const copy = await this.prisma.fileCopy.findFirst({
      where: { versionId: target.versionId, userId: target.userId, state: { in: ['AVAILABLE', 'UPLOADING'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, state: true, storageKey: true, encryptionKeyRef: true },
    });
    if (!copy?.encryptionKeyRef) {
      await this.store(target, { kind: 'failed', code: 'SOURCE_UNAVAILABLE' }, job);
      return;
    }
    if (copy.state === 'UPLOADING') throw new Error('SOURCE_NOT_READY');
    if (!await this.jobs.extend(job, PARSE_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    const started = await this.prisma.$transaction(async (transaction) => {
      await lockUserFiles(transaction, target.userId);
      if (!await this.jobs.holds(transaction, job)) return false;
      await transaction.documentVersion.updateMany({
        where: { id: target.versionId, parseState: { in: ['PENDING', 'FAILED'] } },
        data: { parseState: 'PROCESSING', parseErrorCode: null },
      });
      return true;
    });
    if (!started) throw new Error('LEASE_LOST');
    const image = IMAGE_MIME_TYPES.includes(version.mimeType);
    if (image && !this.ocr.enabled) {
      await this.store(target, { kind: 'unsupported', code: 'IMAGE_NO_TEXT' }, job);
      return;
    }
    const file = await this.read(copy.storageKey, copy.encryptionKeyRef, { copyId: copy.id, userId: target.userId }, Number(version.byteSize));
    let outcome: Outcome;
    try {
      outcome = image ? await this.recognize(file, 'image', null, job) : await this.extract(file, version.mimeType, job);
    } catch (error) {
      if (error instanceof ParserFailedError || error instanceof ParserCrashedError) {
        this.logger.warn(`Đọc tệp lỗi (version ${target.versionId}, ${version.mimeType}): ${error.detail}`);
      }
      if (error instanceof OcrError) {
        this.logger.warn(`OCR lỗi (version ${target.versionId}, ${error.code}): ${error.detail}`);
        if (error.code !== 'OCR_INVALID_FILE') throw error;
        outcome = { kind: 'unsupported', code: 'FILE_DAMAGED' };
      } else {
        if (!(error instanceof UnsupportedDocumentError)) throw error;
        if (error.detail) this.logger.warn(`Không đọc được tệp (version ${target.versionId}, ${error.code}): ${error.detail}`);
        outcome = { kind: 'unsupported', code: error.code };
      }
    } finally {
      file.fill(0);
    }
    if (!await this.jobs.extend(job, PARSE_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    await this.store(target, outcome, job);
  }

  private async extract(file: Buffer, mimeType: string, job: ClaimedJob): Promise<Outcome> {
    const extracted = await extractPages(mimeType, file);
    assertRawLength(extracted.pages);
    const { text, pageStarts } = normalizePages(extracted.pages);
    try {
      assessText(text, mimeType === 'application/pdf');
    } catch (error) {
      if (!(error instanceof UnsupportedDocumentError) || error.code !== 'NO_TEXT_LAYER' || !this.ocr.enabled) throw error;
      if ((extracted.pageCount ?? 0) > this.ocr.maxPages) throw new UnsupportedDocumentError('OCR_TOO_MANY_PAGES');
      return this.recognize(file, 'pdf', extracted.pageCount, job);
    }
    return { kind: 'parsed', text, pageStarts: extracted.pageCount ? pageStarts : null, pageCount: extracted.pageCount };
  }

  private async recognize(file: Buffer, input: 'pdf' | 'image', pageCount: number | null, job: ClaimedJob): Promise<Outcome> {
    if (!await this.jobs.extend(job, PARSE_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    const pages = await this.ocr.read(file, input);
    if (input === 'pdf' && pageCount !== null && pages.length !== pageCount) throw new OcrError('OCR_BAD_OUTPUT', 'số trang không khớp');
    if (pages.every((page) => page.photo)) throw new UnsupportedDocumentError(input === 'pdf' ? 'NO_DOCUMENT_TEXT' : 'IMAGE_NO_TEXT');
    const texts = pages.map((page) => page.text);
    assertRawLength(texts);
    const { text, pageStarts } = normalizePages(texts);
    const empty: UnsupportedCode = input === 'pdf' ? 'NO_TEXT_LAYER' : 'IMAGE_NO_TEXT';
    try {
      assessText(text, false);
    } catch (error) {
      if (error instanceof UnsupportedDocumentError && error.code === 'EMPTY_TEXT') throw new UnsupportedDocumentError(empty);
      throw error;
    }
    return { kind: 'parsed', text, pageStarts: pageCount ? pageStarts : null, pageCount };
  }

  async markFailed(job: ClaimedJob, code: string): Promise<void> {
    if (!job.documentId || !job.versionId) return;
    await this.store({ userId: job.userId, documentId: job.documentId, versionId: job.versionId }, { kind: 'failed', code });
  }

  private read(key: string, keyRef: string, context: { copyId: string; userId: string }, expectedBytes: number): Promise<Buffer> {
    return readOriginal(this.storage, this.vault, key, keyRef, context, expectedBytes);
  }

  private async queueSummaryOnce(transaction: Prisma.TransactionClient, target: Target, prompt: string): Promise<void> {
    const summary = await transaction.summary.findUnique({ where: { versionId: target.versionId }, select: { status: true } });
    if (summary?.status === 'READY') return;
    await queueSummary(transaction, this.jobs, target, `summarize:${target.versionId}:${prompt}`);
  }

  private async store(target: Target, outcome: Outcome, job?: ClaimedJob): Promise<void> {
    const { userId, documentId, versionId } = target;
    await this.prisma.$transaction(async (transaction) => {
      try {
        await this.retention.assertMayStore(transaction, userId, documentId);
      } catch (error) {
        if (error instanceof DocumentUnavailableError) return;
        throw error;
      }
      if (job && !await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      const current = await transaction.documentVersion.findFirst({ where: { id: versionId, documentId }, select: { parseState: true } });
      if (!current || DONE.includes(current.parseState)) return;
      await transaction.documentChunk.deleteMany({ where: { versionId } });
      await transaction.document.update({ where: { id: documentId }, data: { revision: { increment: 1 } } });
      if (outcome.kind === 'failed') {
        await transaction.documentVersion.update({ where: { id: versionId }, data: { parseState: 'FAILED', parseErrorCode: outcome.code.slice(0, 64) } });
        return;
      }
      if (outcome.kind === 'unsupported') {
        await transaction.documentVersion.update({
          where: { id: versionId },
          data: { parseState: 'UNSUPPORTED', parseErrorCode: outcome.code, parserVersion: parserVersion(this.ocr.enabled), pageCount: null, charCount: null },
        });
        if (outcome.code === 'IMAGE_NO_TEXT') await this.queueSummaryOnce(transaction, target, PHOTO_PROMPT_VERSION);
      } else {
        const chunks = chunkText(outcome.text, outcome.pageStarts);
        await transaction.documentChunk.createMany({
          data: chunks.map((chunk) => ({ ...chunk, userId, documentId, versionId, chunkerVersion: CHUNKER_VERSION })),
        });
        await transaction.documentVersion.update({
          where: { id: versionId },
          data: {
            parseState: 'SUCCEEDED', parseErrorCode: null, parserVersion: parserVersion(this.ocr.enabled),
            pageCount: outcome.pageCount, charCount: outcome.text.length,
          },
        });
        if (chunks.length) {
          await this.queueSummaryOnce(transaction, target, SUMMARY_PROMPT_VERSION);
          await queueClassify(transaction, this.jobs, target, `classify:${versionId}:${CLASSIFY_PROMPT_VERSION}`);
        }
      }
    }, STORE_TRANSACTION);
  }
}
