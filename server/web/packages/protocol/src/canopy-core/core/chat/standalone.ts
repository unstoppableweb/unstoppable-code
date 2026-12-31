import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  CoreChatArchivedForkOriginSchema,
  CoreChatArchivedTranscriptWindowSchema,
} from './archive-get';
import { CoreChatBundleMcpChoicesSchema } from './bundle';
import { CoreChatTranscriptMessageSchema } from './transcript';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';

const id = z.string().min(1).max(512);
const count = z.number().int().nonnegative();

const HOST_KEYS = [
  'absolutePath',
  'attachmentPath',
  'attachmentPaths',
  'attachmentPromptContexts',
  'sessionResumeFailure',
];
const SESSION_BEARING_ID = /^postcompact:\S*$/;

function isIdKey(key: string): boolean {
  return key === 'id' || /[a-z]Ids?$/.test(key);
}

function containsHostPath(value: unknown, key?: string): boolean {
  if (typeof value === 'string')
    return key !== undefined && isIdKey(key) && SESSION_BEARING_ID.test(value);
  if (Array.isArray(value))
    return value.some((child) => containsHostPath(child, key));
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
    ([childKey, child]) =>
      HOST_KEYS.includes(childKey) ||
      SESSION_BEARING_ID.test(childKey) ||
      containsHostPath(child, childKey),
  );
}

const isHidden = (message: object): boolean =>
  'hidden' in message && message.hidden === true;

export const CoreChatStandaloneInitParamsSchema = z.strictObject({
  projectId: id,
});
export type CoreChatStandaloneInitParams = z.output<
  typeof CoreChatStandaloneInitParamsSchema
>;

export const CoreChatStandaloneInitResultSchema = z.strictObject({
  workspaceId: id,
  workspaceType: z.string().max(128).optional(),
  prunedLegacyCount: count,
  prunedUnifiedCount: count,
});
export type CoreChatStandaloneInitResult = z.output<
  typeof CoreChatStandaloneInitResultSchema
>;

export const CoreChatStandaloneInitErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.chat.standalone.invalidState',
        'core.chat.standalone.scopeDeleting',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

const CoreChatHistoryArchiveResumedTabFieldsSchema = z.strictObject({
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
  pluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
  disabledGlobalPluginSelections:
    CoreWorkspacePluginSelectionsSchema.optional(),
  inheritedPluginDefaultsVersion: z.number().int().nonnegative().optional(),
});

export const CoreChatHistoryArchiveResumedTabSchema =
  CoreChatHistoryArchiveResumedTabFieldsSchema.refine(
    (tab) =>
      !tab.messages.some(isHidden) &&
      !(tab.kind === 'file' && tab.description !== undefined) &&
      !containsHostPath(tab),
    'Hidden rows and host-local paths are not portable.',
  );
export type CoreChatHistoryArchiveResumedTab = z.output<
  typeof CoreChatHistoryArchiveResumedTabSchema
>;

export const CoreChatHistoryArchiveResumeParamsSchema = z.strictObject({
  projectId: id,
  chatId: id,
  mode: z.enum(['resume', 'duplicate']),
  destinationEntryId: id.optional(),
  mcpChoices: CoreChatBundleMcpChoicesSchema.optional(),
  legacyMcpChoices: CoreChatBundleMcpChoicesSchema.optional(),
});
export type CoreChatHistoryArchiveResumeParams = z.output<
  typeof CoreChatHistoryArchiveResumeParamsSchema
>;

export const CoreChatHistoryArchiveResumeResultSchema = z.strictObject({
  tab: CoreChatHistoryArchiveResumedTabSchema,
  installed: z.boolean(),
});
export type CoreChatHistoryArchiveResumeResult = z.output<
  typeof CoreChatHistoryArchiveResumeResultSchema
>;

export const CoreChatHistoryArchiveResumeErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.chat.history.archive.resume.notFound',
        'core.chat.history.archive.resume.invalidState',
        'core.chat.history.archive.resume.scopeDeleting',
        'core.chat.history.archive.resume.idempotencyKeyReused',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const CORE_CHAT_STANDALONE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.standalone.init': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatStandaloneInitParamsSchema,
      result: CoreChatStandaloneInitResultSchema,
      error: CoreChatStandaloneInitErrorSchema,
    }),
    'core.chat.history.archive.resume': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatHistoryArchiveResumeParamsSchema,
      result: CoreChatHistoryArchiveResumeResultSchema,
      error: CoreChatHistoryArchiveResumeErrorSchema,
    }),
  });
