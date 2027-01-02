import { z } from 'zod';
import { MEMORY_SYNC_LIMITS } from './constants';
import { ULID_PATTERN } from '../ulid';
import {
  CloudAccountIdSchema,
  CloudDeviceIdSchema,
  CloudOrganizationIdSchema,
  CloudProjectIdSchema,
  CloudTimestampSchema,
  InstallationGenerationSchema,
  LowercaseUuidSchema,
  isPortableFileName,
  portableFileNameIdentity,
} from '../cloud-identifiers';

export { isPortableFileName, portableFileNameIdentity };

export const MemoryUlidSchema = z.string().regex(ULID_PATTERN);
export const MemoryNoteIdSchema = MemoryUlidSchema;
export const MemoryCommitIdSchema = MemoryUlidSchema;

export const MemoryUuidSchema = LowercaseUuidSchema;
export const MemoryAccountIdSchema = CloudAccountIdSchema;
export const MemoryDeviceIdSchema = CloudDeviceIdSchema;
export const MemoryScopeIdSchema = LowercaseUuidSchema;
export const MemoryProjectIdSchema = CloudProjectIdSchema;
export const MemoryOrganizationIdSchema = CloudOrganizationIdSchema;

export const MemorySha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const MemoryTimestampSchema = CloudTimestampSchema;
export const MemoryRevisionSchema = z.int().min(0).max(2_147_483_647);
export const MemoryLeaseEpochSchema = z.int().min(1).max(2_147_483_647);
export const MemoryInstallationGenerationSchema = InstallationGenerationSchema;

export const MemoryChangeSeqSchema = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);

export const MEMORY_INDEX_PATH = 'MEMORY.md';
const TOPIC_PREFIX = 'topics/';
const MARKDOWN_EXTENSION = '.md';
const FILE_STEM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isFileStem(stem: string): boolean {
  return (
    FILE_STEM_PATTERN.test(stem) &&
    !stem.toLowerCase().endsWith(MARKDOWN_EXTENSION) &&
    isPortableFileName(stem + MARKDOWN_EXTENSION) &&
    utf8Length(stem + MARKDOWN_EXTENSION) <= MEMORY_SYNC_LIMITS.fileNameMaxBytes
  );
}

function stemOf(path: string, prefix: string): string | null {
  if (!path.startsWith(prefix) || !path.endsWith(MARKDOWN_EXTENSION)) {
    return null;
  }
  return path.slice(prefix.length, -MARKDOWN_EXTENSION.length);
}

export function isMemoryDocumentPath(value: string): boolean {
  if (value === MEMORY_INDEX_PATH) return true;
  const stem = stemOf(value, TOPIC_PREFIX);
  return stem !== null && isFileStem(stem);
}

export function memoryDocumentIdentity(path: string): string {
  return path === MEMORY_INDEX_PATH ? path : portableFileNameIdentity(path);
}

export const MemoryDocumentPathSchema = z
  .string()
  .refine(isMemoryDocumentPath, 'Expected MEMORY.md or topics/<name>.md');

export const MEMORY_NOTE_FOLDERS = {
  inbox: 'inbox/',
  import: 'imported/',
} as const;

export type MemoryNoteKindKey = keyof typeof MEMORY_NOTE_FOLDERS;

export function isMemoryNoteFileKey(
  value: string,
  kind: MemoryNoteKindKey,
): boolean {
  const stem = stemOf(value, MEMORY_NOTE_FOLDERS[kind]);
  return stem !== null && isFileStem(stem);
}

export const MemoryNoteFileKeySchema = z
  .string()
  .refine(
    (value: string): boolean =>
      isMemoryNoteFileKey(value, 'inbox') ||
      isMemoryNoteFileKey(value, 'import'),
    'Expected inbox/<name>.md or imported/<name>.md',
  );
