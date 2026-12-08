import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AiGateway } from '../ai/ai-gateway';
import { PrismaService } from '../database/prisma.service';
import { FieldDescriptor, FieldSchema, OTHER_TYPE } from '../document-types/document-types';
import { ClaimedJob, JobQueue } from '../jobs/job-queue.service';
import { DocumentUnavailableError, RetentionService } from '../retention/retention.service';
import { EXTRACT_PROMPT_VERSION, ExtractOutput, buildResult, extractInput, extractInstructions, selectWindow } from './extract-text';
import { extractionSchema } from './field-schema';

const EXTRACT_LEASE_SECONDS = 300;
const EXTRACT_OUTPUT_TOKENS = 2_000;
export const EXTRACT_PRIORITY = -1;
export const EXTRACT_ATTEMPTS = 3;

interface Target { userId: string; documentId: string; versionId: string }

export const extractKey = (versionId: string, typeCode: string) => `extract:${versionId}:${typeCode}:${EXTRACT_PROMPT_VERSION}`;

export async function queueExtract(db: Prisma.TransactionClient, jobs: JobQueue, target: Target, typeCode: string, idempotencyKey = extractKey(target.versionId, typeCode)): Promise<void> {
  await jobs.enqueue(db, {
    userId: target.userId, kind: 'EXTRACT', documentId: target.documentId, versionId: target.versionId,
    idempotencyKey, priority: EXTRACT_PRIORITY, maxAttempts: EXTRACT_ATTEMPTS, payload: { typeCode },
  });
}

function fieldsOf(schema: unknown): FieldDescriptor[] {
  const fields = schema && typeof schema === 'object' ? (schema as Partial<FieldSchema>).fields : undefined;
  return Array.isArray(fields) ? fields as FieldDescriptor[] : [];
}

function requestedType(payload: Prisma.JsonValue): string | null {
  const value = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.typeCode : null;
  return typeof value === 'string' ? value : null;
}

@Injectable()
export class ExtractService {
  private readonly logger = new Logger(ExtractService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AiGateway) private readonly ai: AiGateway,
    @Inject(RetentionService) private readonly retention: RetentionService,
    @Inject(JobQueue) private readonly jobs: JobQueue,
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    if (!job.documentId || !job.versionId) throw new Error('INVALID_JOB');
    const target = { userId: job.userId, documentId: job.documentId, versionId: job.versionId };
    const typeCode = requestedType(job.payload);
    if (!typeCode) throw new Error('INVALID_JOB');
    const document = await this.prisma.document.findFirst({
      where: { id: target.documentId, userId: target.userId, deletedAt: null },
      select: { title: true, typeCode: true, versions: { orderBy: { number: 'desc' }, take: 1, select: { id: true, parseState: true } } },
    });
    const latest = document?.versions[0];
    if (!document || latest?.id !== target.versionId || latest.parseState !== 'SUCCEEDED') return;
    if (typeCode === OTHER_TYPE || document.typeCode !== typeCode) return;
    if (await this.prisma.extractedMetadata.count({ where: { documentId: target.documentId, status: 'CONFIRMED' } })) return;
    const type = await this.prisma.documentType.findFirst({
      where: { code: typeCode, isActive: true }, select: { name: true, fieldSchema: true, schemaVersion: true },
    });
    const fields = fieldsOf(type?.fieldSchema);
    if (!type || !fields.length) return;
    const chunks = await this.prisma.documentChunk.findMany({
      where: { versionId: target.versionId, userId: target.userId }, orderBy: { ordinal: 'asc' },
      select: { id: true, ordinal: true, content: true, charStart: true, charEnd: true, pageFrom: true, pageTo: true },
    });
    if (!chunks.length) return;
    if (!await this.jobs.extend(job, EXTRACT_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    const budget = Math.max(0, this.ai.maxInputChars - extractInput(document.title, '').length);
    const text = selectWindow(chunks, budget);
    const answer = await this.ai.complete<ExtractOutput>({
      name: 'extract', instructions: extractInstructions(type.name, fields), document: extractInput(document.title, text),
      schema: extractionSchema(fields), maxOutputTokens: EXTRACT_OUTPUT_TOKENS,
    });
    const result = buildResult(fields, answer.value, chunks);
    if (!await this.jobs.extend(job, EXTRACT_LEASE_SECONDS)) throw new Error('LEASE_LOST');
    await this.prisma.$transaction(async (transaction) => {
      try {
        await this.retention.assertMayStore(transaction, target.userId, target.documentId);
      } catch (error) {
        if (error instanceof DocumentUnavailableError) return;
        throw error;
      }
      if (!await this.jobs.holds(transaction, job)) throw new Error('LEASE_LOST');
      const current = await transaction.document.findFirst({
        where: { id: target.documentId, userId: target.userId, deletedAt: null, typeCode },
        select: { versions: { orderBy: { number: 'desc' }, take: 1, select: { id: true } } },
      });
      if (current?.versions[0]?.id !== target.versionId) return;
      if (await transaction.extractedMetadata.count({ where: { documentId: target.documentId, status: 'CONFIRMED' } })) return;
      await transaction.extractedMetadata.updateMany({
        where: { documentId: target.documentId, userId: target.userId, status: 'PENDING' }, data: { status: 'SUPERSEDED', revision: { increment: 1 } },
      });
      await transaction.extractedMetadata.create({
        data: {
          userId: target.userId, documentId: target.documentId, versionId: target.versionId, status: 'PENDING', typeCode,
          confidence: new Prisma.Decimal(result.confidence), fields: result.fields as Prisma.InputJsonObject,
          evidence: result.evidence as unknown as Prisma.InputJsonObject, modelId: answer.model.slice(0, 128),
          promptVersion: EXTRACT_PROMPT_VERSION, schemaVersion: type.schemaVersion,
        },
      });
      const found = Object.values(result.fields).filter((value) => value !== null).length;
      this.logger.log(`Trích xuất version ${target.versionId}: ${typeCode}, ${found}/${fields.length} trường (${result.confidence}).`);
    });
  }
}
