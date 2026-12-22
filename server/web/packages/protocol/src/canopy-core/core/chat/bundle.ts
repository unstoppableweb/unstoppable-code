import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../../errors';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';

/*
 * CAN-6995 (boss rulings 2a-1, 2a-2, 2a-3): a project bundle's chats, copied
 * by core-daemon. Electron main never writes chat storage, so the desktop
 * `standalone-chat` export and import ask the daemon for every chat storage
 * write a bundle needs, and fail closed when it is unavailable:
 *
 *  - `core.chat.bundle.export` flushes the workspace's chat scopes and writes
 *    their portable copies, and the portable copy of its archived chats, into
 *    the export folder Electron main created;
 *  - `core.chat.bundle.prepare` validates, migrates and projects a bundle's
 *    chats into a daemon staging area under the daemon data root, before
 *    the workspace they go to exists (an invalid archive creates nothing);
 *  - `core.chat.bundle.install` imports the prepared chats into the new
 *    workspace, applying the MCP account choices the request carries, and
 *    splits a legacy bundle's flat home chats into Work Entries;
 *  - `core.chat.bundle.discard` removes a prepared bundle that will not be
 *    installed, after any install of it still running settles.
 *
 * Only the launching desktop's proven peer calls these. Unlike the portable
 * chat transfer (transfer.ts), export and prepare name a folder the person
 * chose on this computer: the bundle lives outside the data root, and the
 * desktop is the only caller that can name it. Results carry no path.
 */

const id = z.string().min(1).max(512);
const hostPath = z.string().min(1).max(4096);
const count = z.number().int().nonnegative();
/** A staging id the daemon minted: a lowercase UUID. */
const stagingId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** The most chat scopes one bundle may name. */
export const CORE_CHAT_BUNDLE_MAX_SCOPES = 10_000;

export const CoreChatBundleExportParamsSchema = z.strictObject({
  workspaceId: id,
  /** The export folder Electron main created; absolute. */
  destinationPath: hostPath,
  /** Scopes to export besides those the workspace's chat files name. */
  scopeIds: z.array(id).max(CORE_CHAT_BUNDLE_MAX_SCOPES),
});
export const CoreChatBundleExportResultSchema = z.strictObject({
  scopes: count,
  archivedChats: count,
});

export const CoreChatBundleLayoutSchema = z.enum(['bundle', 'legacy']);

export const CoreChatBundlePrepareParamsSchema = z.strictObject({
  /** The bundle folder the person chose; absolute. */
  sourcePath: hostPath,
  /**
   * `bundle`: a cowork workspace export (`chats/`, `chat-archives/`, chat
   * storage, `chat-history/`). `legacy`: a standalone-chat project folder
   * (`chat-tabs.json`, `history/`).
   */
  layout: CoreChatBundleLayoutSchema,
  /**
   * Whether the bundle carries its chat storage (`chat-storage-v2/` and
   * `chat-storage-manifests/`, a version 2 export); it is refused without it.
   */
  storageClosure: z.boolean(),
});
export const CoreChatBundlePrepareResultSchema = z.strictObject({
  stagingId,
  scopes: count,
  archivedChats: count,
  /**
   * The flat home chats the install will split into Work Entries, one per
   * chat under its founding chat's id (the home slot's own id hashes with the
   * workspace). The desktop records their registry rows before it installs,
   * so a lost install reply never leaves split chats without rows (CAN-6995).
   */
  homeChats: z
    .array(
      z.strictObject({ chatId: id, createdAt: z.string().min(1).max(256) }),
    )
    .max(CORE_CHAT_BUNDLE_MAX_SCOPES),
});

/** A connector scope (desktop-shared `ConnectorScope`). */
export const CoreChatBundleConnectorScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('org-project'),
    organizationId: id,
    orgProjectId: id,
  }),
  z.strictObject({
    kind: z.literal('org-workspace'),
    organizationId: id.optional(),
  }),
  z.strictObject({ kind: z.literal('personal') }),
]);

/**
 * CAN-7661: the MCP account choices of a project an "All projects" fill
 * reached. Present only then; the daemon keeps each imported chat's MCP
 * choices against them exactly as Electron main's `saveReturningChats` does.
 */
export const CoreChatBundleMcpChoicesSchema = z.strictObject({
  /** The servers a fill put an account into, by server key. */
  serverKeys: z.array(id).min(1).max(1_000),
  /** The project's MCP defaults the chats ran under. */
  previous: z.strictObject({
    defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
    disabledGlobalPluginSelections:
      CoreWorkspacePluginSelectionsSchema.optional(),
  }),
  /** The project's MCP defaults now. */
  next: z.strictObject({
    defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
    connectorScope: CoreChatBundleConnectorScopeSchema,
  }),
  /** The global plugin layer, when there is one. */
  global: CoreWorkspacePluginSelectionsSchema.optional(),
});
export type CoreChatBundleMcpChoices = z.output<
  typeof CoreChatBundleMcpChoicesSchema
>;

export const CoreChatBundleInstallParamsSchema = z.strictObject({
  stagingId,
  workspaceId: id,
  mcpChoices: CoreChatBundleMcpChoicesSchema.optional(),
});
export const CoreChatBundleInstallResultSchema = z.strictObject({
  scopes: count,
  archivedChats: count,
  /**
   * The Work Entries a legacy bundle's flat home chats became, one per chat
   * under its founding chat's id; the desktop records them in the project's
   * Work Entry registry. Empty when the bundle has none.
   */
  workEntries: z
    .array(z.strictObject({ id, createdAt: z.string().min(1).max(256) }))
    .max(CORE_CHAT_BUNDLE_MAX_SCOPES),
});

export const CoreChatBundleDiscardParamsSchema = z.strictObject({
  stagingId,
});
export const CoreChatBundleDiscardResultSchema = z.strictObject({
  discarded: z.literal(true),
});

export const CoreChatBundleErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.bundle.invalidArchive',
      'core.chat.bundle.invalidBundle',
      // A definite install failure (push 7 S4): `details` names the split
      // Work Entries whose scopes the install still committed.
      'core.chat.bundle.installFailed',
      // The daemon's chat host is not serving: refused before any write.
      'core.chat.bundle.hostNotReady',
      'core.chat.bundle.stagingNotFound',
      'core.chat.bundle.idempotencyKeyReused',
    ])
    .optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const CORE_CHAT_BUNDLE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.bundle.export': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBundleExportParamsSchema,
      result: CoreChatBundleExportResultSchema,
      error: CoreChatBundleErrorSchema,
    }),
    'core.chat.bundle.prepare': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBundlePrepareParamsSchema,
      result: CoreChatBundlePrepareResultSchema,
      error: CoreChatBundleErrorSchema,
    }),
    'core.chat.bundle.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBundleInstallParamsSchema,
      result: CoreChatBundleInstallResultSchema,
      error: CoreChatBundleErrorSchema,
    }),
    'core.chat.bundle.discard': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBundleDiscardParamsSchema,
      result: CoreChatBundleDiscardResultSchema,
      error: CoreChatBundleErrorSchema,
    }),
  });

export type CoreChatBundleExportParams = z.output<
  typeof CoreChatBundleExportParamsSchema
>;
export type CoreChatBundleExportResult = z.output<
  typeof CoreChatBundleExportResultSchema
>;
export type CoreChatBundlePrepareParams = z.output<
  typeof CoreChatBundlePrepareParamsSchema
>;
export type CoreChatBundlePrepareResult = z.output<
  typeof CoreChatBundlePrepareResultSchema
>;
export type CoreChatBundleInstallParams = z.output<
  typeof CoreChatBundleInstallParamsSchema
>;
export type CoreChatBundleInstallResult = z.output<
  typeof CoreChatBundleInstallResultSchema
>;
export type CoreChatBundleDiscardParams = z.output<
  typeof CoreChatBundleDiscardParamsSchema
>;
export type CoreChatBundleDiscardResult = z.output<
  typeof CoreChatBundleDiscardResultSchema
>;
