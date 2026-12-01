import { MemoryConsolidationMetricsSchema } from '@canopy/protocol/local-memory/metrics';
import { z } from 'zod';
import {
  MEMORY_SYNC_LIMITS,
  MemoryProjectIdSchema,
  MemoryScopeIdSchema,
  MemorySha256Schema,
} from '@canopy/protocol/memory-sync';

/*
 * The browser routes of the web Memory explorer (CAN-5193), under
 * `/api/account/memory-sync`: what the web Memory client sends and reads.
 * Browser-safe, so the client adapter and the route handlers share it. File,
 * document and status shapes match the shared Memory panel's host port.
 */

/** After the backend base: `/api/account/memory-sync/...`. */
export const WEB_MEMORY_API_PATH = '/account/memory-sync';

const FILE_KEY_MAX_CHARS = 256;
const TITLE_MAX_CHARS = 1_000;

export const WebMemoryScopeSchema = z.strictObject({
  scopeId: MemoryScopeIdSchema,
  kind: z.enum(['user', 'project']),
  projectId: MemoryProjectIdSchema.nullable(),
  /** The project's name; null for the user scope. */
  label: z.string().min(1).nullable(),
  /** Changes whenever the scope's documents or notes change. */
  head: z.string().min(1).max(64),
});
export type WebMemoryScope = z.output<typeof WebMemoryScopeSchema>;

export const WebMemoryScopesResponseSchema = z.strictObject({
  scopes: z.array(WebMemoryScopeSchema),
});

export const WebMemoryFileSchema = z.strictObject({
  fileKey: z.string().min(1).max(FILE_KEY_MAX_CHARS),
  kind: z.enum(['index', 'topic', 'inbox']),
  modifiedAt: z.iso.datetime(),
  sizeBytes: z.int().min(0),
  title: z.string().optional(),
  excerpt: z.string().optional(),
  source: z
    .strictObject({ provider: z.string(), chatId: z.string() })
    .optional(),
  usageCount: z.int().min(0).optional(),
});
export type WebMemoryFile = z.output<typeof WebMemoryFileSchema>;

export const WebMemoryFilesResponseSchema = z.strictObject({
  files: z.array(WebMemoryFileSchema),
});

export const WebMemoryDocumentSchema = z.strictObject({
  fileKey: z.string().min(1).max(FILE_KEY_MAX_CHARS),
  revision: MemorySha256Schema,
  items: z.tuple([]),
  markdown: z.string(),
});
export type WebMemoryDocument = z.output<typeof WebMemoryDocumentSchema>;

export const WebMemoryStatusSchema = z.strictObject({
  pendingNotes: z.int().min(0),
  metrics: MemoryConsolidationMetricsSchema.nullable().optional(),
  running: z.boolean(),
  rebuilding: z.boolean(),
  lastRunAt: z.iso.datetime().nullable(),
  lastResult: z.enum(['success', 'skipped', 'failed', 'cancelled']).nullable(),
  lastReason: z.string().nullable(),
  lastConsolidatedAt: z.iso.datetime().nullable(),
});
export type WebMemoryStatus = z.output<typeof WebMemoryStatusSchema>;

export const WebMemoryUpdateRequestSchema = z.strictObject({
  fileKey: z.string().min(1).max(FILE_KEY_MAX_CHARS),
  revision: MemorySha256Schema,
  title: z.string().max(TITLE_MAX_CHARS).optional(),
  body: z.string().max(MEMORY_SYNC_LIMITS.documentMaxBytes),
});
export type WebMemoryUpdateRequest = z.output<
  typeof WebMemoryUpdateRequestSchema
>;

export const WebMemoryDeleteRequestSchema = z.strictObject({
  fileKey: z.string().min(1).max(FILE_KEY_MAX_CHARS),
  revision: MemorySha256Schema,
});

/** The update body limit: a whole document, escaped, and its fields. */
export const WEB_MEMORY_UPDATE_REQUEST_MAX_BYTES =
  MEMORY_SYNC_LIMITS.documentMaxBytes * 2 + 4 * 1024;
