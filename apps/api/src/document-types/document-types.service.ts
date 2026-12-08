import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { RULE_KEYS } from '../obligations/obligation-rules';
import { DOCUMENT_TYPES, FieldDescriptor, FieldSchema } from './document-types';

export interface DocumentTypeView {
  code: string;
  name: string;
  schemaVersion: number;
  fields: FieldDescriptor[];
}

export interface ActiveType { code: string; name: string; hint: string; schemaVersion: number }

const HINTS = new Map(DOCUMENT_TYPES.map((type) => [type.code, type.hint]));

function fieldsOf(schema: unknown): FieldDescriptor[] {
  const fields = schema && typeof schema === 'object' ? (schema as Partial<FieldSchema>).fields : undefined;
  return Array.isArray(fields) ? fields as FieldDescriptor[] : [];
}

@Injectable()
export class DocumentTypesService implements OnModuleInit {
  private readonly logger = new Logger(DocumentTypesService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    await this.seed();
  }

  async seed(): Promise<void> {
    for (const type of DOCUMENT_TYPES) {
      const rules = JSON.stringify((RULE_KEYS[type.code] ?? []).map((key) => ({ key })));
      await this.prisma.$executeRaw`
        INSERT INTO "DocumentType" ("code", "name", "pathTemplate", "fieldSchema", "obligationRules", "schemaVersion", "sortOrder", "isActive", "updatedAt")
        VALUES (${type.code}, ${type.name}, ${type.pathTemplate}, ${JSON.stringify(type.fieldSchema)}::jsonb, ${rules}::jsonb, ${type.schemaVersion}, ${type.sortOrder}, true, now())
        ON CONFLICT ("code") DO UPDATE SET
          "name" = EXCLUDED."name", "pathTemplate" = EXCLUDED."pathTemplate", "fieldSchema" = EXCLUDED."fieldSchema", "obligationRules" = EXCLUDED."obligationRules",
          "schemaVersion" = EXCLUDED."schemaVersion", "sortOrder" = EXCLUDED."sortOrder", "isActive" = true, "updatedAt" = now()
        WHERE "DocumentType"."schemaVersion" < EXCLUDED."schemaVersion"
          OR "DocumentType"."name" IS DISTINCT FROM EXCLUDED."name"
          OR "DocumentType"."pathTemplate" IS DISTINCT FROM EXCLUDED."pathTemplate"
          OR "DocumentType"."fieldSchema" IS DISTINCT FROM EXCLUDED."fieldSchema"
          OR "DocumentType"."obligationRules" IS DISTINCT FROM EXCLUDED."obligationRules"
          OR "DocumentType"."sortOrder" IS DISTINCT FROM EXCLUDED."sortOrder"
          OR NOT "DocumentType"."isActive"`;
    }
    this.logger.log(`Đã nạp ${DOCUMENT_TYPES.length} loại tài liệu.`);
  }

  async list(): Promise<DocumentTypeView[]> {
    const rows = await this.prisma.documentType.findMany({
      where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      select: { code: true, name: true, schemaVersion: true, fieldSchema: true },
    });
    return rows.map((row) => ({ code: row.code, name: row.name, schemaVersion: row.schemaVersion, fields: fieldsOf(row.fieldSchema) }));
  }

  async active(): Promise<ActiveType[]> {
    const rows = await this.prisma.documentType.findMany({
      where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      select: { code: true, name: true, schemaVersion: true },
    });
    return rows.map((row) => ({ ...row, hint: HINTS.get(row.code) ?? row.name }));
  }
}
