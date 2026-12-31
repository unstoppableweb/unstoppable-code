import { z } from 'zod';
import { SelectionRefOwnerSchema } from '../../plugins/selection-ref-owner';

import { CODEX_SPEEDS } from '../../automations';
import {
  CLOUD_ATTACHMENTS_MAX_PER_MESSAGE,
  CLOUD_ATTACHMENT_MEDIA_TYPES,
  isCloudAttachmentFilename,
} from '../../cloud-attachments';
import { THINKING_LEVELS } from '../../thinking';

const id = z.string().min(1).max(512);
const name = z.string().min(1).max(512);

export const WORKER_PIPELINE_HOST_TEXT_MAX = 4 * 1024 * 1024;

const ShareablePluginSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('builtin'), id: name }),
  z.strictObject({ type: z.literal('github'), repo: name }),
]);

export const WorkerPipelinePluginRefSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('skill'),
    source: ShareablePluginSourceSchema,
    skill_name: name,
  }),
  z.strictObject({
    type: z.literal('plugin'),
    marketplace: ShareablePluginSourceSchema,
    plugin_name: name,
  }),
  z.strictObject({
    type: z.literal('claude_plugin'),
    marketplace: ShareablePluginSourceSchema,
    plugin_name: name,
  }),
  z.strictObject({
    type: z.literal('codex_plugin'),
    marketplace: z.strictObject({ type: z.literal('codex-builtin'), id: name }),
    plugin_name: name,
  }),
]);

const referenceText = {
  textStart: z.number().int().min(0).max(WORKER_PIPELINE_HOST_TEXT_MAX),
  displayText: z.string().min(1).max(WORKER_PIPELINE_HOST_TEXT_MAX),
};

export const WorkerPipelinePromptReferenceSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('file'),
      ...referenceText,
      root: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('workspace') }),
        z.strictObject({ kind: z.literal('repo'), repoId: id }),
      ]),
      relativePath: z.string().min(1).max(4096),
    }),
    z.strictObject({
      kind: z.literal('plugin'),
      ...referenceText,
      plugin: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('portable'),
          ref: WorkerPipelinePluginRefSchema,
        }),
        z.strictObject({
          kind: z.literal('installed'),
          marketplaceId: name,
          pluginName: name,
        }),
      ]),
    }),
  ],
);

const refs = <Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodArray<z.ZodObject<Shape, z.core.$strict>> =>
  z.array(z.strictObject(shape)).max(1024);

export const WorkerPipelinePluginSelectionsSchema = z.strictObject({
  collectionIds: z.array(name).max(1024),
  skillRefs: refs({
    sourceId: name,
    skillName: name,
    owner: SelectionRefOwnerSchema.optional(),
  }),
  pluginRefs: refs({
    marketplaceId: name,
    pluginName: name,
    owner: SelectionRefOwnerSchema.optional(),
  }),
  mcpServerRefs: refs({
    serverId: name,
    configId: name,
    owner: SelectionRefOwnerSchema.optional(),
  }).optional(),
  mcpHttpAuthPreferences: refs({
    target: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('standalone'),
        serverId: name,
        configId: name,
      }),
      z.strictObject({
        kind: z.literal('plugin'),
        marketplaceId: name,
        pluginName: name,
        serverName: name,
      }),
    ]),
    handler: z.enum(['canopy', 'provider', 'account']),
  }).optional(),
  unresolvedCapabilities: refs({
    kind: z.enum(['plugin', 'mcp', 'skill']),
    sourceId: name,
    catalogId: name,
    name,
  }).optional(),
});

export const WorkerPipelineSendSettingsSchema = z.strictObject({
  model: name.optional(),
  thinkingEffort: z.enum(THINKING_LEVELS).optional(),
  fastMode: z.boolean().optional(),
  speed: z.enum(CODEX_SPEEDS).optional(),
  planMode: z.boolean().optional(),
  approvalMode: z.enum(['ask', 'auto', 'full-access']).optional(),
  plugins: z.array(WorkerPipelinePluginRefSchema).max(256).optional(),
  pluginSelections: WorkerPipelinePluginSelectionsSchema.optional(),
  interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).optional(),
});

export const WORKER_PIPELINE_HOST_ATTACHMENTS_MAX_BYTES = 2 * 1024 * 1024;

export const WORKER_PIPELINE_HOST_ATTACHMENTS_MAX =
  CLOUD_ATTACHMENTS_MAX_PER_MESSAGE;

export const WorkerPipelineHostAttachmentSchema = z.strictObject({
  filename: z.string().refine(isCloudAttachmentFilename, {
    message: 'Not a portable file name.',
  }),
  mediaType: z.enum(CLOUD_ATTACHMENT_MEDIA_TYPES),
  size: z.number().int().min(0).max(WORKER_PIPELINE_HOST_ATTACHMENTS_MAX_BYTES),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  data: z
    .string()
    .max(Math.ceil(WORKER_PIPELINE_HOST_ATTACHMENTS_MAX_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
});

export type WorkerPipelineHostAttachment = z.output<
  typeof WorkerPipelineHostAttachmentSchema
>;

export const WorkerPipelineHostAttachmentsSchema = z
  .array(WorkerPipelineHostAttachmentSchema)
  .min(1)
  .max(WORKER_PIPELINE_HOST_ATTACHMENTS_MAX)
  .refine(
    (files) =>
      files.reduce((total, file) => total + file.size, 0) <=
      WORKER_PIPELINE_HOST_ATTACHMENTS_MAX_BYTES,
    'The attached files are too large together.',
  );

const sendHostPath = z.string().max(32_768);
const sendHostPathList = <T extends z.ZodType>(item: T): z.ZodArray<T> =>
  z.array(item).max(1024);

export const WorkerPipelineSendHostPathsSchema = z.strictObject({
  attachments: sendHostPathList(sendHostPath).optional(),
  attachmentPaths: sendHostPathList(sendHostPath).optional(),
  attachmentPromptContexts: sendHostPathList(
    z.strictObject({
      attachmentPath: sendHostPath,
      promptKind: z.enum(['in-app-browser-resource', 'linear-ticket']),
    }),
  ).optional(),
  fileReferences: sendHostPathList(
    z.strictObject({
      displayPath: sendHostPath,
      absolutePath: sendHostPath,
      repoName: sendHostPath.optional(),
      kind: sendHostPath.optional(),
      textStart: z.number().optional(),
    }),
  ).optional(),
});

export const WorkerPipelineChatAddressSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project'),
    projectId: id,
    taskId: id,
    chatId: id,
  }),
  z.strictObject({
    kind: z.literal('bot'),
    botId: id,
    taskId: id,
    chatId: id,
  }),
]);

export const WorkerPipelineChatSendRecordSchema = z.strictObject({
  version: z.literal(1),
  address: WorkerPipelineChatAddressSchema,
  userMessageId: id,
  queuedMessageId: id.optional(),
  state: z.enum(['sent', 'queued', 'steered']),
  chatCreated: z.boolean(),
  acceptedAt: id,
  turnId: id.optional(),
});
