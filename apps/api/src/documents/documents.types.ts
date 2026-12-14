import { ParseState, SummaryStatus } from '@prisma/client';
import { DuplicateCheck } from './duplicates';

export const MAX_UPLOAD_MB = 50;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
export const TOO_LARGE_MESSAGE = `Tệp vượt quá ${MAX_UPLOAD_MB} MB.`;

export interface DocumentSummary {
  id: string;
  title: string;
  createdAt: Date;
  typeCode: string | null;
  folderId: string | null;
  status: ParseState;
  problem: string | null;
  file: { name: string; mimeType: string; byteSize: number };
  originalAvailable: boolean;
  originalDeleting: boolean;
  updatedAt: Date;
  pageCount: number | null;
  summaryStatus: SummaryStatus | null;
  organizing: boolean;
  extractionStatus: 'PENDING' | 'CONFIRMED' | null;
  extractedHeadline: string | null;
}


export const DOCUMENT_TYPE_FILTERS = ['pdf', 'docx', 'txt', 'md', 'image'] as const;
export type DocumentTypeFilter = (typeof DOCUMENT_TYPE_FILTERS)[number];

export const DOCUMENT_STATE_FILTERS = ['review', 'processing', 'problem'] as const;
export type DocumentStateFilter = (typeof DOCUMENT_STATE_FILTERS)[number];

export const UNFILED = 'none';
export const DOCUMENT_SORTS = ['created', 'updated', 'name', 'name-desc'] as const;
export type DocumentSort = (typeof DOCUMENT_SORTS)[number];

export const UNCLASSIFIED = 'UNCLASSIFIED';

export interface DocumentFilters {
  type?: DocumentTypeFilter;
  docType?: string;
  state?: DocumentStateFilter;
  review?: 'pending';
  folder?: string;
  sort?: DocumentSort;
}

export interface DocumentChange {
  title?: string;
  folderId?: string | null;
}

export interface RenameResult {
  document: DocumentSummary;
  renamed: boolean;
}

export interface UploadResult {
  document: DocumentSummary;
  duplicate: boolean;
  renamed: boolean;
  conflict?: DuplicateCheck;
}

export interface StorageUsage {
  encryptedBytes: number;
  quotaBytes: number;
}
