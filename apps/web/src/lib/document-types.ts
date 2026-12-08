import { authClient } from './api.ts';

export const OTHER_TYPE = 'OTHER';
export const UNCLASSIFIED = 'UNCLASSIFIED';

export type FieldKind = 'string' | 'date' | 'money' | 'integer' | 'enum';

export interface DocumentTypeField {
  key: string;
  label: string;
  kind: FieldKind;
  description: string;
  required?: boolean;
  maxLength?: number;
  min?: number;
  max?: number;
  enumValues?: { value: string; label: string }[];
  currencyField?: string;
}

export interface DocumentTypeInfo { code: string; name: string; schemaVersion: number; fields: DocumentTypeField[] }
export interface DocTypeOption { value: string; label: string }

const UNCLASSIFIED_LABEL = 'Chưa nhận loại';

export function typeName(types: readonly DocumentTypeInfo[], code: string | null): string | null {
  if (!code || code === OTHER_TYPE) return null;
  return types.find((type) => type.code === code)?.name ?? null;
}

export function docTypeOptions(types: readonly DocumentTypeInfo[]): DocTypeOption[] {
  return [...types.map((type) => ({ value: type.code, label: type.name })), { value: UNCLASSIFIED, label: UNCLASSIFIED_LABEL }];
}

export function docTypeLabel(types: readonly DocumentTypeInfo[], value: string | undefined): string {
  if (!value) return 'Tất cả';
  if (value === UNCLASSIFIED) return UNCLASSIFIED_LABEL;
  return types.find((type) => type.code === value)?.name ?? value;
}

export const documentTypesApi = {
  list(userId: string) {
    return authClient.request<DocumentTypeInfo[]>('/document-types', {}, { asUser: userId });
  },
};
