import { z } from 'zod';

import { WatcherStoreBotFenceSchema } from '../initiatedWork/watcher-store';
import { boundedRecord } from '../../bounded-record';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CoreChatBundleMcpChoicesSchema } from './bundle';
import { PrimaryChatRefusalSchema } from './commands-lifecycle';

const id = z.string().min(1).max(512);
const storageId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: id,
});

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

export const CoreChatScopeCaptureDestinationSchema = z.discriminatedUnion(
  'kind',
  [
    archivedContainer,
    z.strictObject({ kind: z.literal('splitRecovery'), projectId: storageId }),
    z.strictObject({ kind: z.literal('staging'), projectId: storageId }),
  ],
);

export const CoreChatStorageLocationSchema = z.discriminatedUnion('kind', [
  archivedContainer,
  z.strictObject({
    kind: z.literal('splitRecovery'),
    projectId: storageId,
    recoveryId: storageId,
  }),
  z.strictObject({
    kind: z.literal('staging'),
    projectId: storageId,
    stagingId: storageId,
  }),
  z.strictObject({
    kind: z.literal('standaloneHistory'),
    projectId: storageId,
    chatId: storageId,
  }),
]);
export type CoreChatStorageLocation = z.output<
  typeof CoreChatStorageLocationSchema
>;

export const CORE_CHAT_SCOPE_MAX_ENTRIES = 10_000;
const chatIds = z.array(id).max(CORE_CHAT_SCOPE_MAX_ENTRIES);
const outcome = z.enum(['applied', 'rejected']);
const refusal = PrimaryChatRefusalSchema.optional();

export const CoreChatScopeFlushParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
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
  location: CoreChatStorageLocationSchema,
  capturedChatIds: chatIds,
  capturedArchiveIds: chatIds,
});

const workingDirectory = z.string().min(1).max(4096);

const returningChat = z
  .strictObject({
    chatId: id,
    readOnly: z.boolean().optional(),
    sdkSessionId: id.optional(),
    claudeForkSessionOnNextSend: z.literal(true).optional(),
    moved: z
      .strictObject({ from: workingDirectory, to: workingDirectory })
      .optional(),
  })
  .refine(
    (chat) =>
      chat.readOnly !== true ||
      (chat.sdkSessionId === undefined &&
        chat.claudeForkSessionOnNextSend === undefined),
    'A read-only chat resumes no session.',
  );
const returningChats = z.array(returningChat).max(CORE_CHAT_SCOPE_MAX_ENTRIES);

export const CoreChatScopeReturningSchema = z.strictObject({
  chats: returningChats,
  archives: returningChats,
  mcpChoices: CoreChatBundleMcpChoicesSchema.optional(),
});
export type CoreChatScopeReturning = z.output<
  typeof CoreChatScopeReturningSchema
>;

export const CoreChatScopeImportParamsSchema = z
  .strictObject({
    scope: CoreChatScopeSchema,
    source: CoreChatStorageLocationSchema,
    returning: CoreChatScopeReturningSchema.optional(),
    selection: z
      .strictObject({
        chatIds: chatIds.optional(),
        archiveIds: chatIds.optional(),
      })
      .optional(),
    merge: z.boolean().optional(),
    replaceEmptyStarter: z.boolean().optional(),
    activateChatId: id.optional(),
    dropApprovalState: z.boolean().optional(),
    _meta: keyedMetadata,
  })
  .superRefine((params, context) => {
    const { returning } = params;
    if (returning === undefined) return;
    const refuse = (path: (string | number)[], message: string): void => {
      context.addIssue({ code: 'custom', path, message });
    };
    if (params.source.kind !== 'archivedContainer')
      refuse(['returning'], 'Only an archived container has returning chats.');
    for (const option of [
      'selection',
      'merge',
      'replaceEmptyStarter',
      'activateChatId',
      'dropApprovalState',
    ] as const)
      if (params[option] !== undefined)
        refuse(
          [option],
          'Returning chats are imported whole, without options.',
        );
    const seen = new Set<string>();
    for (const list of ['chats', 'archives'] as const)
      for (const [index, { chatId }] of returning[list].entries()) {
        if (seen.has(chatId))
          refuse(['returning', list, index], `Duplicate chat id ${chatId}.`);
        seen.add(chatId);
      }
  });
export const CoreChatScopeImportResultSchema = z.strictObject({
  outcome,
  refusal,
  importedChatIds: chatIds,
  importedArchiveIds: chatIds,
});

const copiedChat = z.strictObject({
  chatId: id,
  destinationChatId: id.optional(),
});

export const CoreChatScopeCopyParamsSchema = z
  .strictObject({
    source: CoreChatScopeSchema,
    destination: CoreChatScopeSchema,
    chats: z.array(copiedChat).max(1000),
    archives: z.array(copiedChat).max(1000).optional(),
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

export const CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS = 200;
export const CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES = 64 * 1024 * 1024;
export const CORE_CHAT_SCOPE_IMPORT_TABS_MAX_MESSAGES = 100_000;
export const CORE_CHAT_SCOPE_IMPORT_TABS_MAX_ALIASES = 16;

const encoder = new TextEncoder();
export function coreChatScopeImportTabsBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value) ?? '').byteLength;
}

const importedTab = z.looseObject({
  id,
  title: z.string(),
  createdAt: z.string(),
  messages: z
    .array(z.looseObject({ id }))
    .max(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_MESSAGES),
});

export const CoreChatScopeImportTabsParamsSchema = z
  .strictObject({
    scope: CoreChatScopeSchema,
    tabs: z.array(importedTab).min(1).max(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS),
    activeTabId: id.optional(),
    aliasIdsByTabId: boundedRecord(
      z.record(
        id,
        z.array(id).min(1).max(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_ALIASES),
      ),
      CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS,
    ).optional(),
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
      if (tab.id === '__proto__')
        context.addIssue({
          code: 'custom',
          path: ['tabs', index, 'id'],
          message: 'The tab id __proto__ is reserved.',
        });
    }
    if (params.activeTabId !== undefined && !seen.has(params.activeTabId))
      context.addIssue({
        code: 'custom',
        path: ['activeTabId'],
        message: 'The active tab must be one of the imported tabs.',
      });
    if (params.aliasIdsByTabId !== undefined) {
      for (const tabId of Object.keys(params.aliasIdsByTabId)) {
        if (!seen.has(tabId))
          context.addIssue({
            code: 'custom',
            path: ['aliasIdsByTabId', tabId],
            message: 'Alias entries must name one of the imported tabs.',
          });
      }
    }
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
  checkoutPathRewrite: z
    .strictObject({
      fromPrefix: splitRewriteString,
      toPrefix: splitRewriteString,
    })
    .optional(),
  attachmentNames: z
    .array(splitAttachmentName)
    .max(CORE_CHAT_SCOPE_SPLIT_MAX_ATTACHMENTS)
    .optional(),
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

export const CoreChatScopeSplitParamsSchema = z
  .strictObject({
    source: CoreChatScopeSchema,
    targets: z.array(splitDestination).max(CORE_CHAT_SCOPE_SPLIT_MAX_TARGETS),
    hardDeleteChatIds: chatIds.optional(),
    hardDeleteArchiveIds: chatIds.optional(),
    requireIdleSource: z.literal(true).optional(),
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
  fence: z.enum(['service', 'storage']),
  ttlMs,
  teardownLiveTurns: z.literal(true).optional(),
  requireEmpty: z.literal(true).optional(),
  _meta: keyedMetadata,
});
export const CoreChatScopeDeletionBeginResultSchema = z.strictObject({
  fenceId: id,
  expiresAt,
});

export const CoreChatScopeDeletionCompleteParamsSchema = z.strictObject({
  fenceId: id,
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

const workflowLibraryScopeId = z
  .string()
  .regex(/^wf-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const workflowArchiveScopeId = z
  .string()
  .regex(
    /^wf-legacy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
const workflowAttachmentName = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.cwfblob$/,
  );
export const CORE_CHAT_SCOPE_WORKFLOW_ARCHIVE_MAX_ATTACHMENTS = 10_000;

export const CoreChatScopeWorkflowArchiveParamsSchema = z
  .strictObject({
    sourceScopeId: workflowLibraryScopeId,
    archiveScopeId: workflowArchiveScopeId.optional(),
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

export const CoreChatScopeFlatSplitParamsSchema = z.strictObject({
  projectId: id,
  step: z.enum(['copy', 'retire']),
  inUseChatIds: chatIds.optional(),
  _meta: keyedMetadata,
});
export const CoreChatScopeFlatSplitResultSchema = z.discriminatedUnion(
  'outcome',
  [
    z.strictObject({
      outcome: z.literal('copied'),
      entries: z
        .array(
          z.strictObject({
            chatId: id,
            entryId: id,
            entryChatId: id,
            createdAt: z.string().min(1).max(256),
          }),
        )
        .max(CORE_CHAT_SCOPE_MAX_ENTRIES),
      failedChatIds: chatIds,
    }),
    z.strictObject({
      outcome: z.literal('retired'),
      retiredChatIds: chatIds,
      keptChatIds: chatIds,
      failedChatIds: chatIds,
      withdrawnEntryIds: chatIds,
    }),
  ],
);

export const CoreChatScopeSetExecutionContextParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  chatId: id,
  executionContext: z.union([
    z.literal('personal'),
    z
      .string()
      .regex(
        /^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      ),
  ]),
  hookStart: z.literal(true).optional(),
  botFences: z
    .array(WatcherStoreBotFenceSchema.omit({ rowId: true }))
    .max(16)
    .optional(),
  _meta: keyedMetadata.required({ deadlineAt: true }),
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
  'core.chat.scope.storageUnresolved',
  'core.chat.scope.queueNotDiscarded',
  'core.chat.scope.notEmpty',
] as const;

export const CORE_CHAT_SCOPE_GRANTS = {
  flush: 'core.chat.flush',
  host: 'core.chat.host',
} as const;

export const CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.scope.setExecutionContext': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeSetExecutionContextParamsSchema,
      result: z.strictObject({ stored: z.literal(true) }),
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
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
    'core.chat.scope.flatSplit': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatScopeFlatSplitParamsSchema,
      result: CoreChatScopeFlatSplitResultSchema,
      error: keyedOperationErrorSchema(SCOPE_CODES),
    }),
  });
