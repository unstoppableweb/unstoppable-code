import { z } from 'zod';
import { pipelineRepairShareTargetSchema } from '@canopy/protocol/capability-package-repair';
import { isBotId } from '@canopy/protocol/chat-targets';
import {
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';

const id = z.string().min(1).max(256);

/**
 * The portable publish source locator (CAN-8018), as it crosses IPC and the
 * window's action channel. Main resolves it; this only bounds its shape.
 */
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
    // A site folder (CAN-8079). Never the root: `relativePath` is non-empty.
    z.strictObject({
      type: z.literal('workspaceFolder'),
      projectId: id,
      worktreeId: id,
      repoId: id.optional(),
      fileRootLocalId: id.optional(),
      relativePath: z.string().min(1).max(4096),
    }),
  ]);

/**
 * What an agent may ask to share as an artifact (CAN-8018): a visual it
 * showed in this chat (the `vis_` id `ShowVisual` returned), a workspace
 * file, or a workspace folder with a top-level `index.html`, shared as a site
 * (CAN-8079): a `file` path that resolves to a directory is a site folder.
 * It may suggest a title (CAN-8230), which the dialog proposes and the
 * person can change. It names no audience or public flag: the user picks
 * those in the dialog, and nothing is published until they confirm. Agents
 * see the site guidance (`SHARED_ARTIFACT_SITE_GUIDANCE`) in the catalog
 * row's notes.
 */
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

/**
 * The artifact target main resolved from an agent's request with the calling
 * chat's trusted scope, as the window receives it.
 */
export const sharingArtifactResolvedTargetSchema = z.strictObject({
  kind: z.literal('artifact'),
  source: sharedArtifactSourceSchema,
  title: z.string().min(1).max(MAX_SHARED_ARTIFACT_TITLE_LENGTH),
  /** The agent suggested `title` (CAN-8230); it wins over a page title. */
  titleSuggested: z.literal(true).optional(),
  /**
   * Main's id for this agent share (CAN-8230). The window reports it once
   * the person changed the share, and main posts the outcome to the chat.
   */
  agentShareId: z.string().uuid().optional(),
});
export type SharingArtifactResolvedTarget = z.output<
  typeof sharingArtifactResolvedTargetSchema
>;

/**
 * A Bot an agent may ask to open the Share dialog for (CAN-9548). This bounds
 * the shape only: the window refuses the default Bot, a Bot that is not one of
 * the person's own active custom Bots, and any request while Bots is off in
 * Labs. Opening shares nothing; the person picks who can see it and confirms.
 */
export const sharingBotShareTargetSchema = z.object({
  kind: z.literal('bot'),
  botId: z.string().trim().min(1).max(256).refine(isBotId),
});
export type SharingBotShareTarget = z.output<
  typeof sharingBotShareTargetSchema
>;

/**
 * Why main refuses a Bot target for a chat driven from another computer
 * (CAN-9548): nobody here can confirm the share, and that window can neither
 * read this computer's Bots nor share them. Fixed text; it echoes no input.
 */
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

/**
 * `sharing.open_dialog` as main presents it to the window: an agent's
 * artifact target is replaced by the resolved one; every other target,
 * including a Bot (CAN-9548), is forwarded as the agent sent it.
 */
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
