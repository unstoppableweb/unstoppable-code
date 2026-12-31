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
const SESSION_BEARING_ID = /^postcompact:\S*$/;

export const CoreChatArchiveGetParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  fullTranscript: z.boolean().optional(),
});
export type CoreChatArchiveGetParams = z.output<
  typeof CoreChatArchiveGetParamsSchema
>;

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

export const CoreChatArchivedForkOriginSchema = z.strictObject({
  projectId: portableId,
  worktreeId: portableId,
  chatId: portableId,
  continuedFromProvider: z.string().optional(),
  atMessageId: portableId.optional(),
  resumePointRequired: z.boolean().optional(),
  modelContext: z.enum(['fresh', 'visible-transcript']).optional(),
});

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
    !(tab.kind === 'file' && tab.description !== undefined) &&
    !containsHostPath(tab),
  'Hidden rows and host-local paths are not portable.',
);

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
