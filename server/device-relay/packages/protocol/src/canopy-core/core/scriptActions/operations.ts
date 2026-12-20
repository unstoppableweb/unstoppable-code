import { z } from 'zod';

import {
  SCRIPT_ACTION_SOURCE_KINDS,
  SCRIPT_ACTIONS_REVIEW_BATCH_LIMIT,
} from '../../../script-actions';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

/*
 * `core.scriptActions.*` (CAN-9910): core-daemon is the sole writer and scanner
 * of workspace script review metadata (`<data>/workspaces/{id}/script-actions.json`),
 * personal shell-alias preferences (`<data>/script-aliases.json`), and add-scan
 * receipts. Operations are served only to the launching desktop's proven peer
 * holding `core.scriptActions.read` / `core.scriptActions.write`.
 */

export const CORE_SCRIPT_ACTIONS_GRANTS = {
  read: 'core.scriptActions.read',
  write: 'core.scriptActions.write',
} as const;

export const CORE_SCRIPT_ACTIONS_ERROR_CODES = [
  'core.scriptActions.invalidPayload',
  'core.scriptActions.invalidTarget',
  'core.scriptActions.notFound',
  'core.scriptActions.staleRevision',
  'core.scriptActions.approvalRequired',
  'core.scriptActions.shortcutConflict',
  'core.scriptActions.storageError',
  'core.scriptActions.mixedStores',
  'core.scriptActions.unsupported',
  'core.scriptActions.unavailable',
] as const;

export type CoreScriptActionsErrorCode =
  (typeof CORE_SCRIPT_ACTIONS_ERROR_CODES)[number];

const CoreScriptActionsQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_SCRIPT_ACTIONS_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const CoreScriptActionsInstructionErrorSchema = inherentOperationErrorSchema(
  CORE_SCRIPT_ACTIONS_ERROR_CODES,
);

const CONTEXT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,200}$/;
const NO_NUL_PATTERN = /^[^\0]+$/;
const RELATIVE_PATH_PATTERN = /^[^\\\0:]*$/;

const contextId = z.string().regex(CONTEXT_ID_PATTERN);
const boundedString = (max = 4096): z.ZodString =>
  z.string().min(1).max(max).regex(NO_NUL_PATTERN);

const CoreScriptActionTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('repository'),
    repoId: boundedString(200),
  }),
  z.strictObject({ kind: z.literal('workspace-root') }),
  z.strictObject({ kind: z.literal('selected-repository') }),
]);

const CoreScriptActionSourceSchema = z.strictObject({
  kind: z.enum(SCRIPT_ACTION_SOURCE_KINDS),
  file: boundedString(4096),
  entry: boundedString(4096),
  line: z.number().int().positive().nullable(),
});

export const CoreScriptActionSchema = z.strictObject({
  id: boundedString(4096),
  kind: z.enum(['tracked', 'detected', 'alias']),
  name: boundedString(4096),
  command: boundedString(1024 * 1024),
  multiline: z.boolean(),
  repoId: boundedString(200).nullable(),
  repoName: boundedString(4096).nullable(),
  packagePath: z.string().max(4096).regex(RELATIVE_PATH_PATTERN).nullable(),
  target: CoreScriptActionTargetSchema,
  source: CoreScriptActionSourceSchema,
  revision: boundedString(256),
  status: z.enum(['approved', 'pending', 'dismissed']),
  shortcut: boundedString(100).nullable(),
  pinned: z.boolean(),
  unavailableReason: boundedString(4096).optional(),
  shortcutConflict: boundedString(4096).optional(),
});

export const CoreScriptActionDiagnosticSchema = z.strictObject({
  source: boundedString(4096),
  code: z.enum([
    'unreadable',
    'malformed',
    'truncated',
    'unsupported',
    'outside-root',
  ]),
  message: boundedString(4096),
});

export const CoreScriptActionsShortcutContextSchema = z.strictObject({
  platform: z.enum(['darwin', 'win32', 'linux']),
  reserved: z
    .array(
      z.strictObject({
        accelerator: boundedString(100),
        title: boundedString(4096),
      }),
    )
    .max(1000),
});

export const CoreScriptActionsSnapshotSchema = z.strictObject({
  actions: z.array(CoreScriptActionSchema).max(100_000),
  pendingCount: z.number().int().nonnegative(),
  shellAliasScanEnabled: z.boolean(),
  scanStatus: z.enum(['idle', 'scanning', 'complete', 'incomplete', 'failed']),
  scannedAt: z.string().max(128).nullable(),
  diagnostics: z.array(CoreScriptActionDiagnosticSchema).max(10_000),
  shortcutContext: CoreScriptActionsShortcutContextSchema.optional(),
});

export type CoreScriptActionsSnapshot = z.output<
  typeof CoreScriptActionsSnapshotSchema
>;

export const CoreScriptActionsAddReceiptSchema = z.strictObject({
  projectId: contextId,
  worktreeId: contextId.nullable(),
  operationId: boundedString(200),
  repoIds: z.array(boundedString(200)).max(200),
  status: z.enum(['scanning', 'complete', 'failed']),
  pendingCount: z.number().int().nonnegative(),
  completedAt: z.string().max(128).nullable(),
});

export type CoreScriptActionsAddReceipt = z.output<
  typeof CoreScriptActionsAddReceiptSchema
>;

export const CoreScriptActionsShellSchema = z.enum([
  'sh',
  'bash',
  'zsh',
  'fish',
  'powershell',
  'cmd',
]);

export type CoreScriptActionsShell = z.output<
  typeof CoreScriptActionsShellSchema
>;

export const CoreScriptActionsContextParamsSchema = z.strictObject({
  projectId: contextId,
  worktreeId: contextId,
  shell: CoreScriptActionsShellSchema.optional(),
});

export type CoreScriptActionsContextParams = z.output<
  typeof CoreScriptActionsContextParamsSchema
>;

export const CoreScriptActionsListParamsSchema = z.strictObject({
  projectId: contextId,
  worktreeId: contextId,
  includeDismissed: z.boolean().optional(),
  shell: CoreScriptActionsShellSchema.optional(),
});

export type CoreScriptActionsListParams = z.output<
  typeof CoreScriptActionsListParamsSchema
>;

export const CoreScriptActionsReviewEntrySchema = z.strictObject({
  id: boundedString(4096),
  revision: boundedString(256),
});

export const CoreScriptActionsReviewParamsSchema = z.strictObject({
  projectId: contextId,
  worktreeId: contextId,
  entries: z
    .array(CoreScriptActionsReviewEntrySchema)
    .min(1)
    .max(SCRIPT_ACTIONS_REVIEW_BATCH_LIMIT),
  decision: z.enum(['approve', 'dismiss', 'reset']),
  shell: CoreScriptActionsShellSchema.optional(),
});

export type CoreScriptActionsReviewParams = z.output<
  typeof CoreScriptActionsReviewParamsSchema
>;

export const CoreScriptActionsSetShortcutParamsSchema = z.strictObject({
  projectId: contextId,
  worktreeId: contextId,
  id: boundedString(4096),
  accelerator: boundedString(100).nullable(),
  shell: CoreScriptActionsShellSchema.optional(),
});

export type CoreScriptActionsSetShortcutParams = z.output<
  typeof CoreScriptActionsSetShortcutParamsSchema
>;

export const CoreScriptActionsSetPinnedParamsSchema = z.strictObject({
  projectId: contextId,
  worktreeId: contextId,
  id: boundedString(4096),
  pinned: z.boolean(),
  shell: CoreScriptActionsShellSchema.optional(),
});

export type CoreScriptActionsSetPinnedParams = z.output<
  typeof CoreScriptActionsSetPinnedParamsSchema
>;

export const CoreScriptActionsReceiptParamsSchema = z.strictObject({
  projectId: contextId,
  worktreeId: contextId.optional(),
  operationId: boundedString(200),
});

export type CoreScriptActionsReceiptParams = z.output<
  typeof CoreScriptActionsReceiptParamsSchema
>;

export const CoreScriptActionsReceiptResultSchema = z.strictObject({
  receipt: CoreScriptActionsAddReceiptSchema.nullable(),
});

export type CoreScriptActionsReceiptResult = z.output<
  typeof CoreScriptActionsReceiptResultSchema
>;

export const CoreScriptActionsRepositoryAddedParamsSchema = z.strictObject({
  projectId: contextId,
  repoIds: z.array(boundedString(200)).max(200),
  operationId: boundedString(200),
  shell: CoreScriptActionsShellSchema.optional(),
});

export type CoreScriptActionsRepositoryAddedParams = z.output<
  typeof CoreScriptActionsRepositoryAddedParamsSchema
>;

export const CoreScriptActionsRepositoryAddedResultSchema = z.strictObject({
  accepted: z.literal(true),
});

export const CoreScriptActionsTargetClosedResultSchema = z.strictObject({
  closed: z.literal(true),
});

export const CoreScriptActionsEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export const CoreScriptActionsEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CoreScriptActionsEventsItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('changed'),
    projectId: contextId,
    worktreeId: contextId,
  }),
  z.strictObject({
    kind: z.literal('found'),
    receipt: CoreScriptActionsAddReceiptSchema,
  }),
]);

export type CoreScriptActionsEventsItem = z.output<
  typeof CoreScriptActionsEventsItemSchema
>;

export const CoreScriptActionsEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CoreScriptActionsQueryErrorSchema.nullable(),
});

const common = {
  plane: 'core' as const,
  domain: 'scriptActions' as const,
  version: 1,
  placement: 'core-only' as const,
  idempotency: 'inherent' as const,
};

/** Daemon-only queries; never in the desktop in-process registry. */
export const CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.scriptActions.list': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.read],
      params: CoreScriptActionsListParamsSchema,
      result: CoreScriptActionsSnapshotSchema,
      error: CoreScriptActionsQueryErrorSchema,
    }),
    'core.scriptActions.receipt': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.read],
      params: CoreScriptActionsReceiptParamsSchema,
      result: CoreScriptActionsReceiptResultSchema,
      error: CoreScriptActionsQueryErrorSchema,
    }),
  },
);

/** Daemon-only instructions; never in the desktop in-process registry. */
export const CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.scriptActions.rescan': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.write],
      params: CoreScriptActionsContextParamsSchema,
      result: CoreScriptActionsSnapshotSchema,
      error: CoreScriptActionsInstructionErrorSchema,
    }),
    'core.scriptActions.review': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.write],
      params: CoreScriptActionsReviewParamsSchema,
      result: CoreScriptActionsSnapshotSchema,
      error: CoreScriptActionsInstructionErrorSchema,
    }),
    'core.scriptActions.setShortcut': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.write],
      params: CoreScriptActionsSetShortcutParamsSchema,
      result: CoreScriptActionsSnapshotSchema,
      error: CoreScriptActionsInstructionErrorSchema,
    }),
    'core.scriptActions.setPinned': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.write],
      params: CoreScriptActionsSetPinnedParamsSchema,
      result: CoreScriptActionsSnapshotSchema,
      error: CoreScriptActionsInstructionErrorSchema,
    }),
    'core.scriptActions.enableShellAliasScan': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.write],
      params: CoreScriptActionsContextParamsSchema,
      result: CoreScriptActionsSnapshotSchema,
      error: CoreScriptActionsInstructionErrorSchema,
    }),
    'core.scriptActions.repositoryAdded': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.write],
      params: CoreScriptActionsRepositoryAddedParamsSchema,
      result: CoreScriptActionsRepositoryAddedResultSchema,
      error: CoreScriptActionsInstructionErrorSchema,
    }),
    'core.scriptActions.targetClosed': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.write],
      params: CoreScriptActionsContextParamsSchema,
      result: CoreScriptActionsTargetClosedResultSchema,
      error: CoreScriptActionsInstructionErrorSchema,
    }),
  });

/** Daemon-only event stream bridging `script-actions:changed` and `script-actions:found`. */
export const CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.scriptActions.events': defineCanopyStream({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_ACTIONS_GRANTS.read],
      params: CoreScriptActionsEventsParamsSchema,
      openResult: CoreScriptActionsEventsOpenResultSchema,
      item: CoreScriptActionsEventsItemSchema,
      end: CoreScriptActionsEventsEndSchema,
      error: CoreScriptActionsQueryErrorSchema,
    }),
  });
