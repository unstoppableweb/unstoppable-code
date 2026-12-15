import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';
import {
  CORE_CHAT_TRANSCRIPT_WINDOW_FIELDS,
  CoreChatTranscriptMessageSchema,
} from './transcript';

const id = z.string().min(1).max(512);
/**
 * A portable identifier inside the tab (fork origin ids): one token, never a
 * path, a relative segment or whitespace.
 */
const portableId = z
  .string()
  .max(512)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_:.-]*$/)
  .refine((value) => !value.includes('..'), 'Ids are not paths.');
const HOST_KEYS = [
  'absolutePath',
  'attachmentPath',
  'attachmentPaths',
  'attachmentPromptContexts',
  'sessionResumeFailure',
];
/** A terminal compaction's fallback id carries its provider session. */
const SESSION_BEARING_ID = /^postcompact:\S*$/;

/**
 * `core.chat.archive.get` (CAN-9199 S39): one archived chat of a worktree
 * chat scope. `fullTranscript` absent or false reads the newest page only,
 * as the desktop `chat:read-archive` channel does.
 */
export const CoreChatArchiveGetParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  fullTranscript: z.boolean().optional(),
});
export type CoreChatArchiveGetParams = z.output<
  typeof CoreChatArchiveGetParamsSchema
>;

/**
 * Whether a tab value carries anything host-owned: an attachment, image or
 * compaction transcript path; a file mention's paths (`displayPath` can be
 * absolute, so mentions keep neither, as chat events do); a provider session
 * (a resume failure, a compaction's session or source event, a terminal
 * compaction's fallback id anywhere, map keys included); or an MCP
 * activation recovery record (provider sessions, recovery receipts).
 */
function containsHostPath(value: unknown): boolean {
  if (typeof value === 'string') return SESSION_BEARING_ID.test(value);
  if (Array.isArray(value)) return value.some(containsHostPath);
  if (typeof value !== 'object' || value === null) return false;
  if ('type' in value) {
    if (value.type === 'mcp_activation') return true;
    if (
      value.type === 'file_references' &&
      'references' in value &&
      Array.isArray(value.references) &&
      value.references.some(
        (reference: unknown) =>
          typeof reference !== 'object' ||
          reference === null ||
          'displayPath' in reference ||
          'absolutePath' in reference,
      )
    )
      return true;
    if (value.type === 'image' && 'path' in value) return true;
    if (
      value.type === 'compaction_info' &&
      ('transcriptPath' in value ||
        'sessionId' in value ||
        'sourceEventId' in value)
    )
      return true;
  }
  return Object.entries(value).some(
    ([key, child]) =>
      HOST_KEYS.includes(key) ||
      SESSION_BEARING_ID.test(key) ||
      containsHostPath(child),
  );
}

/**
 * Whether a turn summary keeps deliverable files: its own, or those of a
 * tools-loaded continuation in its span (paths and file evidence).
 */
function turnCarriesFiles(turn: Record<string, unknown>): boolean {
  if (turn.files !== undefined) return true;
  const continuations = turn.continuations;
  if (continuations === undefined) return false;
  if (typeof continuations !== 'object' || continuations === null) return true;
  return Object.values(continuations).some(
    (continuation: unknown) =>
      typeof continuation !== 'object' ||
      continuation === null ||
      'files' in continuation,
  );
}
const isHidden = (message: object): boolean =>
  'hidden' in message && message.hidden === true;

/**
 * The archived tab's newest-page window: the transcript page fields without
 * its messages. Turn summaries never carry deliverable `files` (host paths
 * and file evidence), neither their own nor a tools-loaded continuation's.
 */
export const CoreChatArchivedTranscriptWindowSchema = z
  .strictObject({
    ...CORE_CHAT_TRANSCRIPT_WINDOW_FIELDS,
    turns: z
      .array(
        z
          .object({})
          .catchall(z.unknown())
          .refine((turn) => !turnCarriesFiles(turn), 'Turn files stay home.'),
      )
      .optional(),
    turnEnds: z
      .record(
        z.string(),
        z.strictObject({
          outcome: z.enum(['completed', 'failed', 'cancelled']),
          endedAt: z.number(),
        }),
      )
      .optional(),
  })
  .refine(
    (window) =>
      window.latestHumanMessage === undefined ||
      !isHidden(window.latestHumanMessage),
    'Hidden rows are host-only.',
  );

/**
 * Where an archived fork came from. Every id is a portable token, never a
 * path; an anchor on a row the reader cannot see is dropped by the host.
 */
export const CoreChatArchivedForkOriginSchema = z.strictObject({
  projectId: portableId,
  worktreeId: portableId,
  chatId: portableId,
  continuedFromProvider: z.string().optional(),
  atMessageId: portableId.optional(),
  resumePointRequired: z.boolean().optional(),
  modelContext: z.enum(['fresh', 'visible-transcript']).optional(),
});

/**
 * The archived tab, closed to the fields a reader shows: identity, titles,
 * model labels, flags, the visible messages and the page window. Everything
 * else the archive stores (input delivery ledgers, MCP activation, revert
 * attachments, file tab paths, provider sessions, stale-session banners)
 * stays on the host. Hidden host-replay rows and MCP activation recovery rows
 * never cross the wire, and message attachment, image, file mention and
 * compaction transcript paths are stripped.
 */
const CoreChatArchivedTabFieldsSchema = z.strictObject({
  id,
  title: z.string(),
  createdAt: z.string(),
  messages: z.array(CoreChatTranscriptMessageSchema),
  kind: z.enum(['chat', 'file']).optional(),
  customTitle: z.string().optional(),
  description: z.string().optional(),
  model: z.string().optional(),
  providerType: z.string().optional(),
  executionHarness: z.string().optional(),
  thinkingLevel: z.string().optional(),
  planMode: z.boolean().optional(),
  pinned: z.boolean().optional(),
  unread: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  transcriptLoaded: z.boolean().optional(),
  transcriptWindow: CoreChatArchivedTranscriptWindowSchema.optional(),
  forkedFrom: CoreChatArchivedForkOriginSchema.optional(),
  importedFrom: z.string().optional(),
});
export const CoreChatArchivedTabSchema = CoreChatArchivedTabFieldsSchema.refine(
  (tab) =>
    !tab.messages.some(isHidden) &&
    // A file tab's description repeats its path.
    !(tab.kind === 'file' && tab.description !== undefined) &&
    !containsHostPath(tab),
  'Hidden rows and host-local paths are not portable.',
);

/** The tab fields `core.chat.archive.get` returns; every other field stays home. */
export const CORE_CHAT_ARCHIVED_TAB_FIELDS: readonly string[] = Object.freeze(
  Object.keys(CoreChatArchivedTabFieldsSchema.shape),
);
export type CoreChatArchivedTab = z.output<typeof CoreChatArchivedTabSchema>;

export const CoreChatArchiveGetResultSchema = z.strictObject({
  tab: CoreChatArchivedTabSchema,
});
export type CoreChatArchiveGetResult = z.output<
  typeof CoreChatArchiveGetResultSchema
>;

export const CoreChatArchiveGetErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.archive.get.notFound',
      'core.chat.archive.get.invalidState',
    ])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
