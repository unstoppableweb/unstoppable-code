import { z } from 'zod';
import { pipelineRepairShareTargetSchema } from '@canopy/protocol/capability-package-repair';
import { isBotId } from '@canopy/protocol/chat-targets';
import {
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';

const id = z.string().min(1).max(256);

export const sharedArtifactSourceSchema: z.ZodType<SharedArtifactSource> =
  z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('chatVisual'),
      projectId: id,
      worktreeId: id,
      chatId: id,
      messageId: id,
      toolUseId: id,
    }),
    z.strictObject({
      type: z.literal('workspaceFile'),
      projectId: id,
      worktreeId: id,
      repoId: id.optional(),
      fileRootLocalId: id.optional(),
      relativePath: z.string().min(1).max(4096),
    }),
    z.strictObject({
      type: z.literal('workspaceFolder'),
      projectId: id,
      worktreeId: id,
      repoId: id.optional(),
      fileRootLocalId: id.optional(),
      relativePath: z.string().min(1).max(4096),
    }),
  ]);

export const sharingArtifactAgentTargetSchema = z.object({
  kind: z.literal('artifact'),
  title: z
    .string()
    .trim()
    .min(1)
    .max(MAX_SHARED_ARTIFACT_TITLE_LENGTH)
    .optional(),
  source: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('visual'),
      visualId: z.string().trim().min(1).max(4096),
    }),
    z.object({
      type: z.literal('file'),
      path: z.string().trim().min(1).max(4096),
    }),
  ]),
});
export type SharingArtifactAgentTarget = z.output<
  typeof sharingArtifactAgentTargetSchema
>;

export const sharingArtifactResolvedTargetSchema = z.strictObject({
  kind: z.literal('artifact'),
  source: sharedArtifactSourceSchema,
  title: z.string().min(1).max(MAX_SHARED_ARTIFACT_TITLE_LENGTH),
  titleSuggested: z.literal(true).optional(),
  agentShareId: z.string().uuid().optional(),
});
export type SharingArtifactResolvedTarget = z.output<
  typeof sharingArtifactResolvedTargetSchema
>;

export const sharingBotShareTargetSchema = z.object({
  kind: z.literal('bot'),
  botId: z.string().trim().min(1).max(256).refine(isBotId),
});
export type SharingBotShareTarget = z.output<
  typeof sharingBotShareTargetSchema
>;

export const BOT_SHARE_NEEDS_THIS_COMPUTER =
  'Sharing a Bot needs the person at this computer. Ask from a chat in the main app window on this computer.';

export const sharingOpenDialogSchema = z.object({
  type: z.literal('sharing.open_dialog'),
  target: z.union([
    z.object({
      kind: z.literal('skill'),
      name: z.string().trim().min(1).max(4096),
      sourceId: z.string().trim().min(1).max(4096).optional(),
    }),
    pipelineRepairShareTargetSchema,
    z.object({
      kind: z.literal('plugin'),
      marketplaceId: z.string().trim().min(1).max(4096),
      pluginName: z.string().trim().min(1).max(4096),
    }),
    sharingArtifactAgentTargetSchema,
    sharingBotShareTargetSchema,
  ]),
});

export const sharingOpenDialogPresentationSchema = z.object({
  type: z.literal('sharing.open_dialog'),
  target: z.union([
    sharingOpenDialogSchema.shape.target.options[0],
    sharingOpenDialogSchema.shape.target.options[1],
    sharingOpenDialogSchema.shape.target.options[2],
    sharingArtifactResolvedTargetSchema,
    sharingBotShareTargetSchema,
  ]),
});
