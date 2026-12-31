import { z } from 'zod';

import { isSafePortableRelativePath } from '../../safe-relative-path';
import { CanopyWorkspaceScopeSchema } from '../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyJsonValueSchema,
  isBoundedCanopyJsonValue,
} from '../errors';

const BOUNDED_FILE_ROOT_ID_SCHEMA = z.string().min(1).max(512);
const CATALOG_REVISION_SCHEMA = z.string().min(1).max(128);

function stripLocalPathFields<Value extends Record<string, unknown>>(
  value: Value,
): Value {
  delete value.hostPath;
  delete value.absolutePath;
  return value;
}

export const WorkerFilesystemRootsListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
});

export type WorkerFilesystemRootsListParams = z.output<
  typeof WorkerFilesystemRootsListParamsSchema
>;

export const WorkerFilesystemRootSchema = z
  .object({
    fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
    name: z.string(),
    kind: z.enum(['git-repo', 'workspace-root', 'attachments', 'standalone']),
    mountPath: z
      .string()
      .refine(
        (path) => path === '' || isSafePortableRelativePath(path),
        'Expected a workspace-relative path',
      )
      .optional(),
  })
  .catchall(CanopyJsonValueSchema)
  .refine(isBoundedCanopyJsonValue, 'Expected bounded JSON-safe data')
  .transform(stripLocalPathFields);

export const WorkerFilesystemRootsListResultSchema = z
  .object({
    roots: z.array(WorkerFilesystemRootSchema),
    catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerFilesystemRootsListResult = z.output<
  typeof WorkerFilesystemRootsListResultSchema
>;

export const WorkerFilesystemDirectoryListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
  relativePath: z.string(),
  catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
  wake: z.boolean().optional(),
});

export type WorkerFilesystemDirectoryListParams = z.output<
  typeof WorkerFilesystemDirectoryListParamsSchema
>;

export const WorkerFilesystemDirectoryEntrySchema = z
  .object({
    name: z.string(),
    relativePath: z.string(),
    kind: z.enum(['file', 'directory']),
    isIgnored: z.boolean(),
    isIndexExcluded: z.boolean(),
    isSymlink: z.boolean(),
    hasChildren: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema)
  .refine(isBoundedCanopyJsonValue, 'Expected bounded JSON-safe data')
  .transform(stripLocalPathFields);

export const WorkerFilesystemDirectoryListResultSchema = z
  .object({
    entries: z.array(WorkerFilesystemDirectoryEntrySchema),
    ignoreStateUnknown: z.boolean().optional(),
    catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerFilesystemDirectoryListResult = z.output<
  typeof WorkerFilesystemDirectoryListResultSchema
>;

export const WorkerFilesystemRootsListErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.filesystem.roots.invalidState',
        'worker.filesystem.roots.revisionConflict',
        'worker.filesystem.roots.notFound',
        'worker.filesystem.roots.snapshotUnavailable',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WorkerFilesystemDirectoryListErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.filesystem.directory.invalidState',
        'worker.filesystem.directory.revisionConflict',
        'worker.filesystem.directory.notFound',
        'worker.filesystem.directory.snapshotUnavailable',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_FILESYSTEM_FILE_READ_MAX_BYTES = 5 * 1024 * 1024;

export const WORKER_FILESYSTEM_FILE_READ_MAX_RESULT_BYTES = 7.5 * 1024 * 1024;

export const WORKER_FILESYSTEM_FILE_READ_MAX_CONTENT_LENGTH =
  Math.ceil(WORKER_FILESYSTEM_FILE_READ_MAX_BYTES / 3) * 4;

export const WORKER_FILESYSTEM_FILE_CONTENT_KINDS = [
  'text',
  'markdown',
  'html',
  'image',
  'unsupported',
] as const;
export type WorkerFilesystemFileContentKind =
  (typeof WORKER_FILESYSTEM_FILE_CONTENT_KINDS)[number];

const IMAGE_MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.bmp', 'image/bmp'],
]);

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.mdx']);

const HTML_EXTENSIONS: ReadonlySet<string> = new Set(['.html', '.htm']);

const KNOWN_BINARY_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.a',
  '.o',
  '.lib',
  '.obj',
  '.class',
  '.jar',
  '.war',
  '.pyc',
  '.pyo',
  '.wasm',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.iso',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.ico',
  '.icns',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.eot',
  '.mp3',
  '.mp4',
  '.m4a',
  '.m4v',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.wav',
  '.flac',
  '.ogg',
  '.opus',
  '.aac',
  '.wma',
  '.psd',
  '.ai',
  '.sketch',
  '.fig',
  '.blend',
  '.fbx',
  '.stl',
  '.db',
  '.sqlite',
  '.sqlite3',
  '.mdb',
  '.bin',
  '.dat',
  '.pack',
  '.idx',
]);

function fileExtension(fileName: string): string {
  const name = fileName.slice(
    Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1,
  );
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

export function classifyFileContentKind(
  fileName: string,
): WorkerFilesystemFileContentKind {
  const extension = fileExtension(fileName);
  if (IMAGE_MEDIA_TYPES.has(extension)) return 'image';
  if (MARKDOWN_EXTENSIONS.has(extension)) return 'markdown';
  if (HTML_EXTENSIONS.has(extension)) return 'html';
  if (KNOWN_BINARY_FILE_EXTENSIONS.has(extension)) return 'unsupported';
  return 'text';
}

export function fileImageMediaType(fileName: string): string | undefined {
  return IMAGE_MEDIA_TYPES.get(fileExtension(fileName));
}

export const WorkerFilesystemFileReadParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
  relativePath: z.string().max(4096),
  maxBytes: z.number().int().min(1).max(WORKER_FILESYSTEM_FILE_READ_MAX_BYTES),
  catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
  wake: z.boolean().optional(),
});

export type WorkerFilesystemFileReadParams = z.output<
  typeof WorkerFilesystemFileReadParamsSchema
>;

export const WorkerFilesystemFileReadResultSchema = z
  .object({
    fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
    relativePath: z.string().max(4096),
    name: z.string().min(1).max(1024),
    contentKind: z.enum(WORKER_FILESYSTEM_FILE_CONTENT_KINDS),
    encoding: z.enum(['utf8', 'base64']),
    content: z.string().max(WORKER_FILESYSTEM_FILE_READ_MAX_CONTENT_LENGTH),
    mediaType: z.string().min(1).max(255).optional(),
    sizeBytes: z.number().int().min(0),
    returnedBytes: z.number().int().min(0),
    truncated: z.boolean(),
    modifiedAt: z.iso.datetime({ offset: true }),
    version: z.string().min(1).max(512),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
  })
  .catchall(CanopyJsonValueSchema)
  .refine(carriesNoLocalPath, 'Host paths never cross this boundary');

export type WorkerFilesystemFileReadResult = z.output<
  typeof WorkerFilesystemFileReadResultSchema
>;

export const WORKER_FILESYSTEM_FILE_READ_ERROR_CODES = [
  'worker.filesystem.file.invalidState',
  'worker.filesystem.file.revisionConflict',
  'worker.filesystem.file.notFound',
  'worker.filesystem.file.outsideRoots',
  'worker.filesystem.file.notRegularFile',
  'worker.filesystem.file.tooLarge',
  'worker.filesystem.file.snapshotUnavailable',
] as const;

export const WorkerFilesystemFileReadErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_FILESYSTEM_FILE_READ_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_FILESYSTEM_SEARCH_MAX_LIMIT = 25_000;

export const WORKER_FILESYSTEM_SEARCH_DEFAULT_LIMIT = 1_000;

export const WORKER_FILESYSTEM_SEARCH_MAX_RESULT_BYTES = 7.5 * 1024 * 1024;

export const WORKER_FILESYSTEM_SEARCH_MAX_PATH_LENGTH = 32_767;

export const WORKER_FILESYSTEM_SEARCH_MODES = [
  'name',
  'content',
  'symbol',
] as const;

export const WORKER_FILESYSTEM_SEARCH_PURPOSES = [
  'mentions',
  'file-explorer',
] as const;
export type WorkerFilesystemSearchPurpose =
  (typeof WORKER_FILESYSTEM_SEARCH_PURPOSES)[number];

const SEARCH_GLOBS_SCHEMA = z.array(z.string().max(1024)).max(128);

export const WorkerFilesystemSearchParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
  query: z.string().max(4096),
  mode: z.enum(WORKER_FILESYSTEM_SEARCH_MODES),
  purpose: z.enum(WORKER_FILESYSTEM_SEARCH_PURPOSES).optional(),
  include: SEARCH_GLOBS_SCHEMA.optional(),
  exclude: SEARCH_GLOBS_SCHEMA.optional(),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(WORKER_FILESYSTEM_SEARCH_MAX_LIMIT)
    .optional(),
  maxBytesPerMatch: z.number().int().min(0).max(65536).optional(),
  catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
  owner: z.string().min(1).max(1025).optional(),
});

export type WorkerFilesystemSearchParams = z.output<
  typeof WorkerFilesystemSearchParamsSchema
>;

export const WorkerFilesystemSearchMatchSchema = z.object({
  fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
  path: z.string().min(1).max(WORKER_FILESYSTEM_SEARCH_MAX_PATH_LENGTH),
  kind: z.enum(['file', 'directory', 'symbol']),
  name: z.string().min(1).max(WORKER_FILESYSTEM_SEARCH_MAX_PATH_LENGTH),
  isIgnored: z.boolean(),
  line: z.number().int().min(1).optional(),
  column: z.number().int().min(1).optional(),
  preview: z.string().max(65536).optional(),
  score: z.number().optional(),
});

export type WorkerFilesystemSearchMatch = z.output<
  typeof WorkerFilesystemSearchMatchSchema
>;

export const WorkerFilesystemSearchResultSchema = z.object({
  matches: z.array(WorkerFilesystemSearchMatchSchema),
  nextCursor: z.string().min(1).max(2048).nullable(),
  truncated: z.boolean(),
  ignoreStateUnknown: z.boolean().optional(),
  catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
});

export type WorkerFilesystemSearchResult = z.output<
  typeof WorkerFilesystemSearchResultSchema
>;

export const WORKER_FILESYSTEM_SEARCH_ERROR_CODES = [
  'worker.filesystem.search.invalidState',
  'worker.filesystem.search.revisionConflict',
  'worker.filesystem.search.notFound',
  'worker.filesystem.search.modeUnavailable',
  'worker.filesystem.search.cursorExpired',
  'worker.filesystem.search.cursorMismatch',
  'worker.filesystem.search.snapshotUnavailable',
] as const;

export const WorkerFilesystemSearchErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_FILESYSTEM_SEARCH_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_FILESYSTEM_LINK_RESOLVE_MODES = [
  'markdown',
  'transcript',
] as const;
export type WorkerFilesystemLinkResolveMode =
  (typeof WORKER_FILESYSTEM_LINK_RESOLVE_MODES)[number];

export const WORKER_FILESYSTEM_LINK_MAX_PATH_LENGTH = 32_767;

export const WORKER_FILESYSTEM_LINK_HREF_MAX_LENGTH =
  10 * WORKER_FILESYSTEM_LINK_MAX_PATH_LENGTH;

export const WorkerFilesystemLinkBaseSchema = z.strictObject({
  fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
  relativePath: z.string().max(WORKER_FILESYSTEM_LINK_MAX_PATH_LENGTH),
});

export type WorkerFilesystemLinkBase = z.output<
  typeof WorkerFilesystemLinkBaseSchema
>;

export const WorkerFilesystemLinkResolveParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  mode: z.enum(WORKER_FILESYSTEM_LINK_RESOLVE_MODES),
  href: z.string().max(WORKER_FILESYSTEM_LINK_HREF_MAX_LENGTH),
  base: WorkerFilesystemLinkBaseSchema.optional(),
  catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
});

export type WorkerFilesystemLinkResolveParams = z.output<
  typeof WorkerFilesystemLinkResolveParamsSchema
>;

export const WorkerFilesystemLinkResolveResultSchema = z
  .object({
    fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
    relativePath: z.string().max(WORKER_FILESYSTEM_LINK_MAX_PATH_LENGTH),
    name: z.string().max(1024),
    kind: z.enum(['file', 'directory']),
    catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
  })
  .catchall(CanopyJsonValueSchema)
  .refine(carriesNoLocalPath, 'Host paths never cross this boundary');

export type WorkerFilesystemLinkResolveResult = z.output<
  typeof WorkerFilesystemLinkResolveResultSchema
>;

export const WORKER_FILESYSTEM_LINK_RESOLVE_ERROR_CODES = [
  'worker.filesystem.link.invalidState',
  'worker.filesystem.link.revisionConflict',
  'worker.filesystem.link.notFound',
  'worker.filesystem.link.ambiguous',
  'worker.filesystem.link.outsideRoots',
  'worker.filesystem.link.symlinkEscape',
  'worker.filesystem.link.unsupported',
  'worker.filesystem.link.snapshotUnavailable',
] as const;

export const WorkerFilesystemLinkResolveErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_FILESYSTEM_LINK_RESOLVE_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_FILESYSTEM_GRANTS = {
  read: 'worker.filesystem.read',
  write: 'worker.filesystem.write',
  bridgeOrigin: 'worker.filesystem.bridgeOrigin',
} as const;

export const WORKER_FILESYSTEM_WATCH_SUBJECTS = ['tree', 'gitHead'] as const;
export type WorkerFilesystemWatchSubject =
  (typeof WORKER_FILESYSTEM_WATCH_SUBJECTS)[number];

export const WORKER_FILESYSTEM_WATCH_MAX_PATHS = 10_000;

export const WorkerFilesystemWatchParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
  relativePaths: z
    .array(z.string())
    .max(WORKER_FILESYSTEM_WATCH_MAX_PATHS)
    .optional(),
  subject: z.enum(WORKER_FILESYSTEM_WATCH_SUBJECTS).optional(),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export type WorkerFilesystemWatchParams = z.output<
  typeof WorkerFilesystemWatchParamsSchema
>;

export const WorkerFilesystemWatchOpenResultSchema = z
  .object({
    subscriptionId: z.string().min(1).max(512),
    acceptedCursor: CanopyStreamCursorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

function carriesNoLocalPath(value: Record<string, unknown>): boolean {
  return !('hostPath' in value) && !('absolutePath' in value);
}

export const WorkerFilesystemWatchItemSchema = z
  .object({
    changeId: z.string().min(1).max(512),
    kind: z.enum(['created', 'modified', 'deleted', 'renamed', 'overflow']),
    relativePath: z.string(),
    previousRelativePath: z.string().nullable(),
    version: z.string().nullable(),
    occurredAt: z.iso.datetime({ offset: true }),
    eventCount: z.number().int().min(1).optional(),
    watchUnavailableReason: z.string().min(1).max(64).nullable().optional(),
  })
  .catchall(CanopyJsonValueSchema)
  .refine(isBoundedCanopyJsonValue, 'Expected bounded JSON-safe data')
  .refine(carriesNoLocalPath, 'Host paths never cross this boundary');

export type WorkerFilesystemWatchItem = z.output<
  typeof WorkerFilesystemWatchItemSchema
>;

export const WorkerFilesystemWatchErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z
      .enum([
        'worker.filesystem.watch.invalidState',
        'worker.filesystem.watch.notFound',
        'worker.filesystem.watch.snapshotRequired',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  },
);

export const WorkerFilesystemWatchEndSchema = CanopyStreamEndSchema.extend({
  error: WorkerFilesystemWatchErrorSchema.nullable(),
});
