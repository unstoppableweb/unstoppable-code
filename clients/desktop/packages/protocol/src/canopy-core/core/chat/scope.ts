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

/**
 * A deletion fence's lifetime. A flush that names the caller's own fence
 * renews it for another `ttlMs` (CAN-9908: a worktree removal holds its
 * fence for its whole callback this way); nothing else extends it.
 */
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

/**
 * The most tabs, and serialized bytes of them, one `core.chat.scope.importTabs`
 * call carries. A larger import is sent as several calls, each its own
 * transaction; a single tab over the byte cap cannot be imported.
 */
export const CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS = 200;
export const CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES = 64 * 1024 * 1024;
/** The most messages one imported tab carries. */
export const CORE_CHAT_SCOPE_IMPORT_TABS_MAX_MESSAGES = 100_000;

const encoder = new TextEncoder();
/** UTF-8 bytes of a value's JSON, as the import tabs byte cap counts them. */
export function coreChatScopeImportTabsBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value) ?? '').byteLength;
}

/**
 * One prepared chat tab, as a compatibility tabs file stores it. Only its
 * identity is typed here; the host's chat state reducer owns the rest of the
 * shape. A Primary role is never imported: the host drops `role`.
 */
const importedTab = z.looseObject({
  id,
  title: z.string(),
  createdAt: z.string(),
  messages: z
    .array(z.looseObject({ id }))
    .max(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_MESSAGES),
});

/**
 * CAN-9908: write tabs a caller already prepared (an external project
 * import) into a chat scope the host serves, in one transaction. It never
 * overwrites: a tab id the scope already holds, live or archived, refuses
 * with `already_exists` and nothing is written.
 */
export const CoreChatScopeImportTabsParamsSchema = z
  .strictObject({
    scope: CoreChatScopeSchema,
    tabs: z.array(importedTab).min(1).max(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS),
    /**
     * Defaults to the scope's active chat, or the first imported tab when the
     * scope has none.
     */
    activeTabId: id.optional(),
    _meta: keyedMetadata,
  })
  .superRefine((params, context) => {
    const seen = new Set<string>();
    for (const [index, tab] of params.tabs.entries()) {
      if (seen.has(tab.id))
        context.addIssue({
          code: 'custom',
          path: ['tabs', index, 'id'],
          message: `Duplicate tab id ${tab.id}.`,
        });
      seen.add(tab.id);
    }
    if (params.activeTabId !== undefined && !seen.has(params.activeTabId))
      context.addIssue({
        code: 'custom',
        path: ['activeTabId'],
        message: 'The active tab must be one of the imported tabs.',
      });
    if (
      coreChatScopeImportTabsBytes(params.tabs) >
      CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES
    )
      context.addIssue({
        code: 'custom',
        path: ['tabs'],
        message: `The tabs are larger than ${CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES} bytes.`,
      });
  });
export const CoreChatScopeImportTabsResultSchema = z.strictObject({
  outcome,
  refusal,
  importedChatIds: z.array(id).max(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS),
});

export const CORE_CHAT_SCOPE_SPLIT_MAX_TARGETS = 256;
export const CORE_CHAT_SCOPE_SPLIT_MAX_ATTACHMENTS = 10_000;
export const CORE_CHAT_SCOPE_SPLIT_MAX_BYTES = 16 * 1024 * 1024;

const splitRewriteString = z.string().min(1).max(4096);
const splitAttachmentName = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (name) =>
      name !== '.' &&
      name !== '..' &&
      !name.includes('/') &&
      !name.includes('\\') &&
      !name.includes('\0'),
    'Attachment name must be a single file name.',
  );
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const splitRecoveryLocation = z.strictObject({
  kind: z.literal('splitRecovery'),
  projectId: storageId,
  recoveryId: storageId,
});
const splitDestination = z.strictObject({
  destination: CoreChatScopeSchema,
  chatIds: chatIds.optional(),
  archiveIds: chatIds.optional(),
  /** Pure string prefix rewrite for migrated file tabs' `filePath` (no host I/O). */
  checkoutPathRewrite: z
    .strictObject({
      fromPrefix: splitRewriteString,
      toPrefix: splitRewriteString,
    })
    .optional(),
  /** Attachment file names whose references move with this destination. */
  attachmentNames: z
    .array(splitAttachmentName)
    .max(CORE_CHAT_SCOPE_SPLIT_MAX_ATTACHMENTS)
    .optional(),
  /** Pure string directory rewrite for paths naming `attachmentNames` (no host I/O). */
  attachmentDirRewrite: z
    .strictObject({ fromDir: splitRewriteString, toDir: splitRewriteString })
    .optional(),
});
const splitChatBaseline = z.strictObject({
  chatId: id,
  tabSha256: sha256Hex,
  questionsSha256: sha256Hex,
});
const splitArchiveBaseline = z.strictObject({
  chatId: id,
  entrySha256: sha256Hex,
});
const splitMigratedDestination = z.strictObject({
  destination: CoreChatScopeSchema,
  migratedChatIds: chatIds,
  migratedArchiveIds: chatIds,
  chatBaselines: z.array(splitChatBaseline).max(CORE_CHAT_SCOPE_MAX_ENTRIES),
  archiveBaselines: z
    .array(splitArchiveBaseline)
    .max(CORE_CHAT_SCOPE_MAX_ENTRIES)
    .optional(),
});

function checkUniqueSplitIds(
  ids: readonly string[] | undefined,
  seen: Set<string>,
  context: z.RefinementCtx,
  basePath: (string | number)[],
  label: string,
): number {
  for (const [index, entry] of (ids ?? []).entries()) {
    if (seen.has(entry))
      context.addIssue({
        code: 'custom',
        path: [...basePath, index],
        message: `Duplicate or conflicting ${label} ${entry}.`,
      });
    seen.add(entry);
  }
  return ids?.length ?? 0;
}

function checkSplitDestinations(
  source: CoreChatScope,
  items: readonly { readonly destination: CoreChatScope }[],
  context: z.RefinementCtx,
  field: 'targets' | 'destinations',
): void {
  const seen = new Set<string>();
  for (const [index, { destination: dest }] of items.entries()) {
    if (
      dest.projectId === source.projectId &&
      dest.worktreeId === source.worktreeId
    )
      context.addIssue({
        code: 'custom',
        path: [field, index, 'destination'],
        message: 'Split needs a destination scope other than the source.',
      });
    const key = `${dest.projectId}\0${dest.worktreeId}`;
    if (seen.has(key))
      context.addIssue({
        code: 'custom',
        path: [field, index, 'destination'],
        message: 'Duplicate split destination scope.',
      });
    seen.add(key);
  }
}

/**
 * CAN-9908: snapshot a source scope to `splitRecovery`, copy and rewrite
 * selected chats and archives into each destination scope, and remove moved
 * and hard-deleted entries from the source scope.
 */
export const CoreChatScopeSplitParamsSchema = z
  .strictObject({
    source: CoreChatScopeSchema,
    targets: z.array(splitDestination).max(CORE_CHAT_SCOPE_SPLIT_MAX_TARGETS),
    hardDeleteChatIds: chatIds.optional(),
    hardDeleteArchiveIds: chatIds.optional(),
    _meta: keyedMetadata,
  })
  .superRefine((params, context) => {
    if (coreChatScopeImportTabsBytes(params) > CORE_CHAT_SCOPE_SPLIT_MAX_BYTES)
      context.addIssue({
        code: 'custom',
        path: ['targets'],
        message: `The split request is larger than ${CORE_CHAT_SCOPE_SPLIT_MAX_BYTES} bytes.`,
      });
    checkSplitDestinations(params.source, params.targets, context, 'targets');
    const seenChats = new Set<string>();
    const seenArchives = new Set<string>();
    let total = 0;
    for (const [index, target] of params.targets.entries()) {
      total += checkUniqueSplitIds(
        target.chatIds,
        seenChats,
        context,
        ['targets', index, 'chatIds'],
        'split chat id',
      );
      total += checkUniqueSplitIds(
        target.archiveIds,
        seenArchives,
        context,
        ['targets', index, 'archiveIds'],
        'split archive id',
      );
    }
    total += checkUniqueSplitIds(
      params.hardDeleteChatIds,
      seenChats,
      context,
      ['hardDeleteChatIds'],
      'chat id',
    );
    total += checkUniqueSplitIds(
      params.hardDeleteArchiveIds,
      seenArchives,
      context,
      ['hardDeleteArchiveIds'],
      'archive id',
    );
    if (total > CORE_CHAT_SCOPE_MAX_ENTRIES)
      context.addIssue({
        code: 'custom',
        path: ['targets'],
        message: `Split exceeds ${CORE_CHAT_SCOPE_MAX_ENTRIES} total chat and archive entries.`,
      });
  });
export const CoreChatScopeSplitResultSchema = z.strictObject({
  outcome,
  refusal,
  recoveryLocation: splitRecoveryLocation.optional(),
  destinations: z
    .array(splitMigratedDestination)
    .max(CORE_CHAT_SCOPE_SPLIT_MAX_TARGETS),
  removedSourceChatIds: chatIds,
  removedSourceArchiveIds: chatIds,
});

/**
 * CAN-9908: restore a split's source scope from its `splitRecovery` copy,
 * prune unchanged migrated destination entries, and discard the recovery copy
 * on full undo or split finalization.
 */
export const CoreChatScopeSplitUndoParamsSchema = z
  .strictObject({
    source: CoreChatScopeSchema,
    recoveryLocation: splitRecoveryLocation,
    mode: z.enum(['restore', 'discard']).optional(),
    restoreChatIds: chatIds.optional(),
    restoreArchiveIds: chatIds.optional(),
    destinations: z
      .array(splitMigratedDestination)
      .max(CORE_CHAT_SCOPE_SPLIT_MAX_TARGETS)
      .optional(),
    discardRecovery: z.boolean().optional(),
    _meta: keyedMetadata,
  })
  .superRefine((params, context) => {
    if (coreChatScopeImportTabsBytes(params) > CORE_CHAT_SCOPE_SPLIT_MAX_BYTES)
      context.addIssue({
        code: 'custom',
        path: ['destinations'],
        message: `The split undo request is larger than ${CORE_CHAT_SCOPE_SPLIT_MAX_BYTES} bytes.`,
      });
    if (params.mode === 'discard') {
      if (
        params.restoreChatIds !== undefined ||
        params.restoreArchiveIds !== undefined ||
        (params.destinations?.length ?? 0) > 0
      )
        context.addIssue({
          code: 'custom',
          path: ['mode'],
          message:
            'Discard mode does not accept restore selections or destinations.',
        });
      return;
    }
    const destinations = params.destinations ?? [];
    checkSplitDestinations(
      params.source,
      destinations,
      context,
      'destinations',
    );
    const distinctChats = new Set<string>(params.restoreChatIds ?? []);
    const distinctArchives = new Set<string>(params.restoreArchiveIds ?? []);
    for (const d of destinations) {
      for (const chatId of d.migratedChatIds) distinctChats.add(chatId);
      for (const archiveId of d.migratedArchiveIds)
        distinctArchives.add(archiveId);
    }
    if (
      distinctChats.size + distinctArchives.size >
      CORE_CHAT_SCOPE_MAX_ENTRIES
    )
      context.addIssue({
        code: 'custom',
        path: ['destinations'],
        message: `Split undo exceeds ${CORE_CHAT_SCOPE_MAX_ENTRIES} total chat and archive entries.`,
      });
  });
export const CoreChatScopeSplitUndoResultSchema = z.strictObject({
  outcome,
  refusal,
  restoredChatIds: chatIds,
  restoredArchiveIds: chatIds,
  prunedDestinations: z
    .array(
      z.strictObject({
        destination: CoreChatScopeSchema,
        removedChatIds: chatIds,
        removedArchiveIds: chatIds,
        preserved: z.boolean(),
      }),
    )
    .max(CORE_CHAT_SCOPE_SPLIT_MAX_TARGETS),
  preservedDestinations: z
    .array(CoreChatScopeSchema)
    .max(CORE_CHAT_SCOPE_SPLIT_MAX_TARGETS),
  discardedRecovery: z.boolean(),
  recoveryCleanupPending: z.literal(true).optional(),
});

export const CoreChatScopeDeletionBeginParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  /**
   * `service` closes chat command admission and waits for admitted work;
   * `storage` also closes repository writes for the fence's lifetime.
   */
  fence: z.enum(['service', 'storage']),
  ttlMs,
  /**
   * CAN-9908: after closing admission, stop the scope's live turns on the
   * host and wait for them to settle before the fence holds (a worktree
   * removal's owner-side teardown). Without it a live turn refuses the begin.
   */
  teardownLiveTurns: z.literal(true).optional(),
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

/**
 * CAN-6995: a workflow assistant Library scope (`wf-<uuid>`) archived into
 * its owner's legacy archive scope (`wf-legacy-<uuid>`). The scopes are
 * opaque ids under the workflow assistant chat root; their owner and
 * registry binding stay in Electron main's sealed workflow chat registry,
 * which checks both before it calls.
 */
const workflowLibraryScopeId = z
  .string()
  .regex(/^wf-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const workflowArchiveScopeId = z
  .string()
  .regex(
    /^wf-legacy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
/** A workflow attachment blob's name; never a path. */
const workflowAttachmentName = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.cwfblob$/,
  );
/** The most attachment names one workflow archive call carries. */
export const CORE_CHAT_SCOPE_WORKFLOW_ARCHIVE_MAX_ATTACHMENTS = 10_000;

export const CoreChatScopeWorkflowArchiveParamsSchema = z
  .strictObject({
    sourceScopeId: workflowLibraryScopeId,
    /**
     * Absent: a plan that writes nothing and names the attachments the
     * archive needs. Present: the archive write, once the caller copied
     * those attachments into this scope.
     */
    archiveScopeId: workflowArchiveScopeId.optional(),
    /** The attachments the caller copied into the archive scope. */
    attachmentNames: z
      .array(workflowAttachmentName)
      .max(CORE_CHAT_SCOPE_WORKFLOW_ARCHIVE_MAX_ATTACHMENTS)
      .optional(),
    _meta: keyedMetadata,
  })
  .superRefine((params, context) => {
    if (params.archiveScopeId === undefined && params.attachmentNames)
      context.addIssue({
        code: 'custom',
        path: ['attachmentNames'],
        message: 'Attachment names come only with an archive scope.',
      });
  });
export const CoreChatScopeWorkflowArchiveResultSchema = z.discriminatedUnion(
  'outcome',
  [
    /** The Library holds no chat to archive. */
    z.strictObject({ outcome: z.literal('empty') }),
    z.strictObject({
      outcome: z.literal('planned'),
      attachmentNames: z
        .array(workflowAttachmentName)
        .max(CORE_CHAT_SCOPE_WORKFLOW_ARCHIVE_MAX_ATTACHMENTS),
    }),
    z.strictObject({
      outcome: z.literal('applied'),
      archivedChatIds: z.array(id).max(CORE_CHAT_SCOPE_MAX_ENTRIES),
    }),
  ],
);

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
    'core.chat.scope.importTabs': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeImportTabsParamsSchema,
      result: CoreChatScopeImportTabsResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
    'core.chat.scope.split': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeSplitParamsSchema,
      result: CoreChatScopeSplitResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
    'core.chat.scope.split.undo': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeSplitUndoParamsSchema,
      result: CoreChatScopeSplitUndoResultSchema,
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
    'core.chat.scope.workflowArchive': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeWorkflowArchiveParamsSchema,
      result: CoreChatScopeWorkflowArchiveResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
  });
