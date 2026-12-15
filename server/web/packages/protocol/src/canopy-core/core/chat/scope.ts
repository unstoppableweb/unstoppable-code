import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { PrimaryChatRefusalSchema } from './commands-lifecycle';

/*
 * Chat scope lifecycle (CAN-9176): flush, capture, import, copy and the
 * scope deletion fence, for callers that manage a whole chat scope around
 * their own file work. Spec-first: no host serves them yet, and like
 * CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS they stay out of
 * CORE_INSTRUCTION_DEFINITIONS, whose daemon dispatcher requires a handler
 * for every definition. No params carry a host path, storage bytes, a
 * callback or a compatibility tabs file: storage is named by opaque ids the
 * host resolves under its own data root, and the host mints the ids of the
 * storage it creates.
 */

const id = z.string().min(1).max(512);
const storageId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: id,
});

/** A deletion fence's lifetime; it is never extended. */
export const CORE_CHAT_SCOPE_FENCE_TTL_MS = { min: 1_000, max: 900_000 };
const ttlMs = z
  .number()
  .int()
  .min(CORE_CHAT_SCOPE_FENCE_TTL_MS.min)
  .max(CORE_CHAT_SCOPE_FENCE_TTL_MS.max);
const expiresAt = z.iso.datetime({ offset: true });

export const CoreChatScopeSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
});
export type CoreChatScope = z.output<typeof CoreChatScopeSchema>;

const archivedContainer = z.strictObject({
  kind: z.literal('archivedContainer'),
  projectId: storageId,
  containerId: storageId,
});

/** Where a capture writes. The host mints the recovery and staging ids. */
export const CoreChatScopeCaptureDestinationSchema = z.discriminatedUnion(
  'kind',
  [
    archivedContainer,
    z.strictObject({ kind: z.literal('splitRecovery'), projectId: storageId }),
    z.strictObject({ kind: z.literal('staging'), projectId: storageId }),
  ],
);

/** A chat storage location, named only by opaque host-side ids. */
export const CoreChatStorageLocationSchema = z.discriminatedUnion('kind', [
  /** An archived container's chat storage (`archived_containers`). */
  archivedContainer,
  /** A temporary workspace split's undo copy (`split_recovery`). */
  z.strictObject({
    kind: z.literal('splitRecovery'),
    projectId: storageId,
    recoveryId: storageId,
  }),
  /** Host-owned staging for imports and exports (`chat_import_staging`). */
  z.strictObject({
    kind: z.literal('staging'),
    projectId: storageId,
    stagingId: storageId,
  }),
  /** One standalone chat's history (`chat_history_legacy`). */
  z.strictObject({
    kind: z.literal('standaloneHistory'),
    projectId: storageId,
    chatId: storageId,
  }),
]);
export type CoreChatStorageLocation = z.output<
  typeof CoreChatStorageLocationSchema
>;

/**
 * The most chats, or archive entries, one scope operation may touch. A wipe,
 * capture or default import of a larger scope is refused with
 * core.chat.scope.tooLarge before any write, so no result outgrows it.
 */
export const CORE_CHAT_SCOPE_MAX_ENTRIES = 10_000;
const chatIds = z.array(id).max(CORE_CHAT_SCOPE_MAX_ENTRIES);
const outcome = z.enum(['applied', 'rejected']);
const refusal = PrimaryChatRefusalSchema.optional();

export const CoreChatScopeFlushParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  /** Flush inside this caller's deletion fence, as an archive capture does. */
  fenceId: id.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreChatScopeFlushResultSchema = z.strictObject({
  flushed: z.literal(true),
});

export const CoreChatScopeCaptureParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  destination: CoreChatScopeCaptureDestinationSchema,
  fenceId: id.optional(),
  _meta: keyedMetadata,
});
export const CoreChatScopeCaptureResultSchema = z.strictObject({
  /** The written location, with the id the host minted for it. */
  location: CoreChatStorageLocationSchema,
  capturedChatIds: chatIds,
  capturedArchiveIds: chatIds,
});

export const CoreChatScopeImportParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  source: CoreChatStorageLocationSchema,
  /** Defaults to every chat and archive entry the source holds. */
  selection: z
    .strictObject({
      chatIds: chatIds.optional(),
      archiveIds: chatIds.optional(),
    })
    .optional(),
  /** Keep the scope's other chats instead of replacing them. */
  merge: z.boolean().optional(),
  /** Replace the scope's active chat when it is an empty starter chat. */
  replaceEmptyStarter: z.boolean().optional(),
  activateChatId: id.optional(),
  /** Drop stored approval modes and session approval rules on the way in. */
  dropApprovalState: z.boolean().optional(),
  _meta: keyedMetadata,
});
export const CoreChatScopeImportResultSchema = z.strictObject({
  outcome,
  refusal,
  importedChatIds: chatIds,
  importedArchiveIds: chatIds,
});

const copiedChat = z.strictObject({
  chatId: id,
  /** Defaults to `chatId`. */
  destinationChatId: id.optional(),
});

/**
 * A pure copy by id: whole chats and archive entries, unchanged. Forking,
 * clone rules and path or attachment rewrites belong to the commands that
 * call it, never to a mode of copy.
 */
export const CoreChatScopeCopyParamsSchema = z
  .strictObject({
    source: CoreChatScopeSchema,
    destination: CoreChatScopeSchema,
    chats: z.array(copiedChat).max(1000),
    archives: z.array(copiedChat).max(1000).optional(),
    /** Then remove the copied chats from the source scope, making it a move. */
    removeFromSource: z.boolean().optional(),
    activateChatId: id.optional(),
    _meta: keyedMetadata,
  })
  .superRefine((params, context) => {
    const { source: from, destination: to } = params;
    if (from.projectId === to.projectId && from.worktreeId === to.worktreeId)
      context.addIssue({
        code: 'custom',
        path: ['destination'],
        message: 'Copy needs a destination scope other than the source.',
      });
    for (const key of ['chats', 'archives'] as const) {
      const seen = new Set<string>();
      for (const [index, entry] of (params[key] ?? []).entries()) {
        const target = entry.destinationChatId ?? entry.chatId;
        if (seen.has(target))
          context.addIssue({
            code: 'custom',
            path: [key, index],
            message: `Duplicate destination id ${target}.`,
          });
        seen.add(target);
      }
    }
  });
export const CoreChatScopeCopyResultSchema = z.strictObject({
  outcome,
  refusal,
  copiedChatIds: chatIds,
  copiedArchiveIds: chatIds,
});

export const CoreChatScopeDeletionBeginParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  /**
   * `service` closes chat command admission and waits for admitted work;
   * `storage` also closes repository writes for the fence's lifetime.
   */
  fence: z.enum(['service', 'storage']),
  ttlMs,
  _meta: keyedMetadata,
});
export const CoreChatScopeDeletionBeginResultSchema = z.strictObject({
  fenceId: id,
  expiresAt,
});

export const CoreChatScopeDeletionCompleteParamsSchema = z.strictObject({
  fenceId: id,
  /** Remove every chat, archive and storage file of the scope first. */
  wipe: z.boolean(),
  _meta: keyedMetadata,
});
export const CoreChatScopeDeletionCompleteResultSchema = z.strictObject({
  outcome,
  refusal,
  removedChatIds: chatIds,
});

export const CoreChatScopeDeletionAbortParamsSchema = z.strictObject({
  fenceId: id,
  _meta: keyedMetadata,
});
export const CoreChatScopeDeletionAbortResultSchema = z.strictObject({
  released: z.literal(true),
});

const SCOPE_CODES = [
  'core.chat.scopeReadOnly',
  'core.chat.scope.deleting',
  'core.chat.scope.fenceNotFound',
  'core.chat.scope.leaseExpired',
  'core.chat.scope.locationNotFound',
  'core.chat.scope.importInvalid',
  'core.chat.scope.tooLarge',
  'core.chat.notFound',
  // CAN-9199 S27a: the daemon could not resolve the scope's storage, so it
  // admitted, fenced and counted nothing (kind unavailable, retry never).
  'core.chat.scope.storageUnresolved',
  // CAN-9199 CQ-2c-0: a deletion's queue discard did not reach chat storage
  // and was rolled back, so the complete failed definitely (kind internal,
  // retry never); the same key answers it again.
  'core.chat.scope.queueNotDiscarded',
] as const;

export const CORE_CHAT_SCOPE_GRANTS = {
  /**
   * Flush's own grant (CAN-9176 S15). It changes no chat, but it is not
   * core.chat.write either: a holder of this grant reaches flush and no
   * other chat write, and core.chat.write never admits flush.
   */
  flush: 'core.chat.flush',
  /**
   * Every operation here but flush rewrites or removes whole chat scopes.
   * Only the trusted local desktop caller and the daemon's launching desktop
   * peer hold it, never a window, the renderer relay, Remote Control or the
   * CLI; core.chat.write never admits these.
   */
  host: 'core.chat.host',
} as const;

export const CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.scope.flush': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.flush],
      params: CoreChatScopeFlushParamsSchema,
      result: CoreChatScopeFlushResultSchema,
      error: inherentOperationErrorSchema([
        'core.chat.scope.deleting',
        'core.chat.scope.fenceNotFound',
        'core.chat.scope.leaseExpired',
        'core.chat.scope.storageUnresolved',
      ]),
    }),
    'core.chat.scope.capture': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeCaptureParamsSchema,
      result: CoreChatScopeCaptureResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
    'core.chat.scope.import': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeImportParamsSchema,
      result: CoreChatScopeImportResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
    'core.chat.scope.copy': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeCopyParamsSchema,
      result: CoreChatScopeCopyResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
    'core.chat.scope.deletion.begin': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeDeletionBeginParamsSchema,
      result: CoreChatScopeDeletionBeginResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
    'core.chat.scope.deletion.complete': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeDeletionCompleteParamsSchema,
      result: CoreChatScopeDeletionCompleteResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
    'core.chat.scope.deletion.abort': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeDeletionAbortParamsSchema,
      result: CoreChatScopeDeletionAbortResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
  });
