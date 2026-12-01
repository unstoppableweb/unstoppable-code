import { z } from 'zod';
import {
  SIDEBAR_ITEM_GROUP_COLORS,
  isSidebarItemGroupId,
} from '@canopy/protocol/sidebar';
import { fromSchema } from '@canopy/protocol/portable-tasks';
import type {
  CloudWorktreeCreateRequest,
  CloudWorktreeCreateResult,
} from '@/lib/cloud/cloud-worktree-contracts';
import { CloudLifecycleConflictError } from '@/lib/cloud/cloud-errors';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import {
  isCoreThinkingLevel,
  type CoreThinkingUpdate,
} from '@/lib/cloud/thinking';
import {
  getOwnedChat,
  getOwnedRepositoryWorkspace,
  getOwnedWorkspace,
  deriveChatTitle,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-service';
import {
  createCloudWorktree,
  getCloudWorktreeCreation,
} from '@/lib/cloud/cloud-worktrees';
import type { CloudWorktreeFirstChatInput } from '@/lib/cloud/cloud-worktrees';
import type { CloudWorktreeFirstMessageOrigin } from '@/lib/cloud/cloud-worktree-server-create';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';
import { prisma } from '@/lib/prisma';
import { CloudItemGroupConflictError } from '@/lib/cloud/cloud-item-group-model';
import {
  assignManagedItemToNamedGroup,
  readManagedItemGroup,
} from '@/lib/cloud/managed-setters';
import {
  CloudWriteClaimLostError,
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  deterministicCloudWriteId,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
  type CloudWriteClaim,
} from '../../cloud-write-receipts';
import {
  admitCloudTask,
  creditCeilingRefusal,
  releaseCloudTaskAdmission,
} from '../../limits/connection-limits';
import type { ToolServiceOutcome } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import {
  hostTaskCreateResultSchemaForInput,
  type HostTaskCreateInput,
  type HostTaskCreateResult,
} from '../../host-wire/task-chat';
import type { ServerAuthorizedToolContext } from '../../types';
import { resolveCloudApiActor } from './cloud-actor';
import { mapCloudTaskCreateSettings } from './cloud-task-create-settings';
import { resolveCloudTaskCreateSource } from './cloud-task-create-source';
import { managedWriteReceipt } from './write-receipt';
import { resolveCloudTask } from './task-identities';
import { derivedCloudId } from './common';
import { recordCloudTurnProvenance } from './turn-provenance';
import { runReceiptedFieldStep } from './receipted-field-steps';
import { releaseRemoteWriteClaim } from '../remote/remote-write';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import { createError, isDefiniteCreateRefusal } from './create-refusals';

const TOOL_NAME = 'task_create';
const UNAVAILABLE_MESSAGE = 'The task could not be created.';

const pluginRefSchema = z.strictObject({
  sourceId: z.string().min(1).max(256),
  skillName: z.string().min(1).max(256),
});
const pluginSelectionSchema = z.strictObject({
  unresolvedCapabilities: z
    .array(
      z.strictObject({
        kind: z.enum(['plugin', 'mcp', 'skill']),
        sourceId: z.string().min(1).max(256),
        catalogId: z.string().min(1).max(256),
        name: z.string().min(1).max(256),
      }),
    )
    .optional(),
  collectionIds: z.array(z.string().min(1).max(256)),
  bundleIds: z.array(z.string().min(1).max(256)).optional(),
  skillRefs: z.array(pluginRefSchema),
  pluginRefs: z.array(
    z.strictObject({
      marketplaceId: z.string().min(1).max(256),
      pluginName: z.string().min(1).max(256),
    }),
  ),
  mcpServerRefs: z
    .array(
      z.strictObject({
        serverId: z.string().min(1).max(256),
        configId: z.string().min(1).max(256),
      }),
    )
    .optional(),
  mcpHttpAuthPreferences: z
    .array(
      z.strictObject({
        target: z.discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('standalone'),
            serverId: z.string().min(1).max(256),
            configId: z.string().min(1).max(256),
          }),
          z.strictObject({
            kind: z.literal('plugin'),
            marketplaceId: z.string().min(1).max(256),
            pluginName: z.string().min(1).max(256),
            serverName: z.string().min(1).max(256),
          }),
        ]),
        handler: z.enum(['canopy', 'provider', 'account']),
      }),
    )
    .optional(),
});

const checkoutSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('new-branch'),
    branchName: z.string().min(1).max(255).optional(),
    baseBranch: z.string().min(1).max(255).optional(),
  }),
  z.strictObject({
    kind: z.literal('existing-branch'),
    branchName: z.string().min(1).max(255),
  }),
]);
const originSchema = z.strictObject({
  kind: z.literal('external_agent'),
  connectionExternalId: z.string().min(1),
  userId: z.number().int().positive(),
  clientName: z.string(),
  clientVerified: z.boolean(),
  requestId: z.string().min(1),
});
const firstChatSchema = z.strictObject({
  externalId: z.uuid(),
  title: z.string().max(256).optional(),
  modelDefinitionId: z.string().min(1).max(256).optional(),
  modelSelectionMode: z.literal('auto').optional(),
  thinkingLevel: z
    .custom<CoreThinkingUpdate>(
      (value): value is CoreThinkingUpdate =>
        value === null || isCoreThinkingLevel(value),
    )
    .optional(),
  fastMode: z.boolean().optional(),
  sidebarItemGroupId: z
    .string()
    .max(80)
    .refine(isSidebarItemGroupId)
    .optional(),
  pluginSelections: pluginSelectionSchema.optional(),
  catalogBrand: z.string().min(1).max(128).optional(),
});
const preparedSchema = z.strictObject({
  taskId: z.uuid(),
  worktreeExternalId: z.uuid(),
  projectId: z.uuid(),
  organizationId: z.uuid(),
  rootChatExternalId: z.uuid(),
  clientRequestId: z.uuid(),
  title: z.string().min(1).max(256),
  source: fromSchema,
  checkout: checkoutSchema,
  expectedRootHeadSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  chatDefaults: firstChatSchema,
  openingMessage: z
    .strictObject({ text: z.string().min(1), clientRequestId: z.uuid() })
    .optional(),
  origin: originSchema,
  group: z
    .strictObject({
      id: z.string().min(5).max(80).refine(isSidebarItemGroupId),
      name: z.string().min(1).max(128),
      color: z.enum(SIDEBAR_ITEM_GROUP_COLORS).optional(),
    })
    .optional(),
});
const progressSchema = z.strictObject({
  version: z.literal(1),
  prepared: preparedSchema,
  service: z
    .strictObject({
      status: z.enum(['pending', 'ready']),
    })
    .optional(),
  groupObservation: z
    .strictObject({
      name: z.string().min(1).max(128),
      available: z.boolean(),
      groupId: z.string().nullable(),
    })
    .optional(),
  group: z
    .strictObject({
      name: z.string().min(1).max(128),
      outcome: z.enum(['applied', 'failed']),
      observedRevision: z.number().int().nonnegative().nullable(),
    })
    .optional(),
});
const portableReceiptErrorSchema = z.strictObject({
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(500),
});

type PreparedCreate = z.infer<typeof preparedSchema>;
type CreateProgress = z.infer<typeof progressSchema>;
type CreateTarget = {
  readonly projectId: string;
  readonly organizationId: string;
  readonly workspace: Awaited<ReturnType<typeof getOwnedWorkspace>>;
};
type Preparation =
  | { readonly ok: true; readonly prepared: PreparedCreate }
  | { readonly ok: false; readonly error: ToolError };

function unavailable(): ToolError {
  return toolError('unavailable', UNAVAILABLE_MESSAGE, { keyedMutation: true });
}

function taskInProgress(taskId: string): ToolError {
  return toolError(
    'host_in_progress',
    'The task is still being prepared. Retry with the same idempotency key.',
    { details: { task_id: taskId } },
  );
}

function canonicalArguments(input: HostTaskCreateInput, target: CreateTarget) {
  return {
    organizationId: target.organizationId,
    projectId: target.projectId,
    ...(input.title === undefined ? {} : { title: input.title }),
    from: input.from ?? { kind: 'default' as const },
    ...(input.group === undefined ? {} : { group: input.group }),
    ...(input.chat === undefined ? {} : { chat: input.chat }),
  };
}

function mappedPreparationError(error: unknown): ToolError {
  if (error instanceof CloudNotFoundError) {
    return toolError(
      'not_found',
      'This project or repository could not be found.',
    );
  }
  if (error instanceof CloudWorktreeError) {
    if (error.code === 'cloud-worktree-branch-invalid') {
      return toolError(
        'invalid_argument',
        'The selected branch is not available.',
      );
    }
    if (error.code === 'cloud-worktree-branch-checked-out') {
      return toolError(
        'branch_checked_out',
        'The branch is already checked out.',
      );
    }
    if (error.code === 'cloud-worktree-branch-moved') {
      return toolError(
        'conflict',
        'The selected branch moved before the task could be created.',
      );
    }
    if (error.code === 'cloud-worktree-capacity') {
      return toolError(
        'rate_limited',
        'Task creation is temporarily limited.',
        error.retryAfterSeconds === null
          ? {}
          : { retryAfterSeconds: error.retryAfterSeconds },
      );
    }
    return toolError(
      'failed_precondition',
      'The requested worktree cannot be created.',
    );
  }
  return unavailable();
}

/** As on a paired desktop, name the task holding the branch when the caller can see it. */
async function preparationError(
  context: ServerAuthorizedToolContext,
  error: unknown,
): Promise<ToolError> {
  const mapped = mappedPreparationError(error);
  const existingTaskId =
    error instanceof CloudWorktreeError &&
    error.code === 'cloud-worktree-branch-checked-out'
      ? error.details?.existingWorktreeId
      : undefined;
  if (existingTaskId === undefined) return mapped;
  try {
    const visible = await resolveCloudTask(context, { taskId: existingTaskId });
    return visible.ok
      ? { ...mapped, details: { existing_task_id: existingTaskId } }
      : mapped;
  } catch {
    return mapped;
  }
}

const TASK_REMOVED_MESSAGE =
  'The task for this idempotency key was archived or removed. Use a new key to start another task.';

/**
 * The task's worktree row: provably absent, unreadable (which cannot prove
 * that nothing was created), or present with any final outcome its
 * lifecycle already decides for a still-pending create.
 */
async function readWorktreeRow(
  context: ServerAuthorizedToolContext,
  prepared: PreparedCreate,
): Promise<'absent' | 'unknown' | { readonly terminal: ToolError | null }> {
  let row;
  try {
    row = await (context.db ?? prisma).cloudWorktree.findUnique({
      where: { externalId: prepared.worktreeExternalId },
      select: {
        archivedAt: true,
        purgedAt: true,
        cloudWorkspace: { select: { externalId: true } },
      },
    });
  } catch {
    return 'unknown';
  }
  if (row === null) return 'absent';
  if (row.archivedAt !== null || row.purgedAt !== null) {
    return { terminal: toolError('failed_precondition', TASK_REMOVED_MESSAGE) };
  }
  if (row.cloudWorkspace.externalId !== prepared.projectId) {
    return {
      terminal: toolError(
        'conflict',
        'The task moved to another project. Use a new key to start another task.',
      ),
    };
  }
  return { terminal: null };
}

function normalizeTaskTitle(value: string): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 256)
    .trim();
  return normalized.length === 0 ? 'New task' : normalized;
}

async function prepareCreate(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
  target: CreateTarget,
  ids: {
    readonly taskId: string;
    readonly worktreeExternalId: string;
    readonly rootChatExternalId: string;
    readonly clientRequestId: string;
    readonly groupId: string;
  },
): Promise<Preparation> {
  if (target.workspace.executionKind !== 'REPOSITORY') {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Worktree tasks are not available for this project.',
      ),
    };
  }
  const actorResult = await resolveCloudApiActor(context);
  if (!actorResult.ok) return actorResult;
  if (actorResult.actor.kind !== 'api') {
    return { ok: false, error: unavailable() };
  }

  let repositoryResult: Awaited<ReturnType<typeof getOwnedRepositoryWorkspace>>;
  try {
    repositoryResult = await getOwnedRepositoryWorkspace(
      context.user.id,
      target.projectId,
    );
  } catch (error) {
    return { ok: false, error: await preparationError(context, error) };
  }
  const repository = repositoryResult.repository;
  if (
    repository === null ||
    repositoryResult.workspace.externalId !== target.projectId
  ) {
    return {
      ok: false,
      error: toolError(
        'failed_precondition',
        'This project does not have an available repository.',
      ),
    };
  }

  const from = input.from ?? { kind: 'default' as const };
  const source = await resolveCloudTaskCreateSource({
    from,
    userId: context.user.id,
    workspaceExternalId: target.projectId,
    projectRepository: {
      owner: repository.ownerLogin,
      repo: repository.repoName,
    },
  });
  if (!source.ok) return source;

  const settings = await mapCloudTaskCreateSettings({
    context,
    owner: verifiedWorkOwnerForWorkspace(target.workspace.ownerOrganization),
    catalogBrand: actorResult.actor.catalogBrand,
    settings: input.chat?.settings,
  });
  if (!settings.ok) return settings;

  const requestedTitle =
    input.title ??
    (input.chat === undefined
      ? 'New task'
      : (deriveChatTitle(input.chat.prompt) ?? 'New task'));
  const title = normalizeTaskTitle(requestedTitle);
  const origin: CloudWorktreeFirstMessageOrigin = {
    kind: 'external_agent',
    connectionExternalId: context.connection.externalId,
    userId: context.user.id,
    clientName: context.connection.clientName,
    clientVerified: context.connection.verified,
    requestId: ids.clientRequestId,
  };
  const group =
    input.group === undefined
      ? undefined
      : {
          id: ids.groupId,
          name: input.group.name,
          ...(input.group.color === undefined
            ? {}
            : { color: input.group.color }),
        };
  const prepared = preparedSchema.safeParse({
    taskId: ids.taskId,
    worktreeExternalId: ids.worktreeExternalId,
    projectId: target.projectId,
    organizationId: target.organizationId,
    rootChatExternalId: ids.rootChatExternalId,
    clientRequestId: ids.clientRequestId,
    title,
    source: from,
    checkout: source.checkout,
    ...(source.expectedRootHeadSha === undefined
      ? {}
      : { expectedRootHeadSha: source.expectedRootHeadSha }),
    chatDefaults: {
      ...settings.firstChat,
      externalId: ids.rootChatExternalId,
      title,
    } satisfies Omit<CloudWorktreeFirstChatInput, 'externalId' | 'title'> & {
      externalId: string;
      title: string;
    },
    ...(input.chat === undefined
      ? {}
      : {
          openingMessage: {
            text: input.chat.prompt,
            clientRequestId: ids.clientRequestId,
          },
        }),
    origin,
    ...(group === undefined ? {} : { group }),
  });
  return prepared.success
    ? { ok: true, prepared: prepared.data }
    : { ok: false, error: unavailable() };
}

function storedResult(
  input: HostTaskCreateInput,
  result: unknown,
): ToolServiceOutcome<HostTaskCreateResult> {
  const parsed = hostTaskCreateResultSchemaForInput(input).safeParse(result);
  return parsed.success
    ? {
        ok: true,
        output: parsed.data,
        text:
          parsed.data.receipt.status === 'failed'
            ? 'Task creation failed.'
            : `Created task ${parsed.data.taskId}.`,
      }
    : { ok: false, error: unavailable() };
}

function resultReceipt(
  context: ServerAuthorizedToolContext,
  prepared: PreparedCreate,
  input: HostTaskCreateInput,
  values: {
    readonly chatId: string | null;
    readonly messageId?: string | null;
    readonly delivery?: 'started' | 'queued';
    readonly setup: 'pending' | 'ready' | 'failed' | null;
    readonly groupOutcome?: 'applied' | 'failed';
    readonly error?: ToolError;
  },
): HostTaskCreateResult {
  const receipt = {
    ...managedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
      projectId: input.projectId,
      taskId: prepared.taskId,
      chatId: values.chatId,
      messageId: values.messageId ?? null,
      status:
        values.error === undefined
          ? values.delivery === undefined
            ? 'completed'
            : 'accepted'
          : 'failed',
    }),
    ...(values.error === undefined
      ? {}
      : {
          error: portableReceiptErrorSchema.parse({
            code: values.error.code,
            message: values.error.message,
          }),
        }),
  };
  return {
    host: input.host,
    taskId: prepared.taskId,
    chatId: values.chatId,
    setup: values.setup,
    ...(values.delivery === undefined ? {} : { delivery: values.delivery }),
    ...(prepared.group === undefined
      ? {}
      : {
          group: {
            name: prepared.group.name,
            outcome: values.groupOutcome ?? 'failed',
          },
        }),
    receipt,
  };
}

async function releaseAdmission(
  context: ServerAuthorizedToolContext,
  admissionId: string,
): Promise<void> {
  try {
    await releaseCloudTaskAdmission(context, admissionId);
  } catch {
    // The admission's own lease is the fallback cleanup if the database is unavailable.
  }
}

async function abandonRefusal(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  admissionId?: string,
): Promise<void> {
  if (admissionId !== undefined) await releaseAdmission(context, admissionId);
  try {
    await abandonCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey,
      claimToken,
    });
  } catch {
    // The original refusal remains definitive; a stale pending claim can be retried.
  }
}

async function persistProgress(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  progress: CreateProgress,
): Promise<void> {
  await writeCloudWriteReceiptProgress(context, {
    toolName: TOOL_NAME,
    operationKey,
    claimToken,
    progress,
  });
}

async function applyTaskGroup(
  context: ServerAuthorizedToolContext,
  target: CreateTarget,
  prepared: PreparedCreate,
  operationKey: string,
  claimToken: string,
  initialProgress: CreateProgress,
): Promise<{
  readonly outcome: 'applied' | 'failed';
  readonly progress: CreateProgress;
}> {
  const requested = prepared.group;
  if (requested === undefined)
    return { outcome: 'applied', progress: initialProgress };
  let progress = initialProgress;
  if (progress.groupObservation === undefined) {
    let observation: NonNullable<CreateProgress['groupObservation']>;
    try {
      const group = await prisma.$transaction((tx) =>
        readManagedItemGroup(tx, {
          userId: context.user.id,
          workspaceExternalId: target.projectId,
          itemId: prepared.rootChatExternalId,
        }),
      );
      observation = {
        name: requested.name,
        available: group !== null,
        groupId: group?.groupId ?? null,
      };
    } catch (error) {
      if (!(error instanceof CloudItemGroupConflictError)) throw error;
      observation = { name: requested.name, available: false, groupId: null };
    }
    progress = { ...progress, groupObservation: observation };
    await persistProgress(context, operationKey, claimToken, progress);
  }
  if (progress.group !== undefined)
    return { outcome: progress.group.outcome, progress };
  const observedProgress = progress;
  progress = await runReceiptedFieldStep(context, {
    toolName: TOOL_NAME,
    operationKey,
    claimToken,
    progress: observedProgress,
    field: 'group',
    commit: async (tx) => {
      const observation = observedProgress.groupObservation;
      if (observation === undefined || !observation.available) return 'failed';
      try {
        const result = await assignManagedItemToNamedGroup(tx, {
          userId: context.user.id,
          workspaceExternalId: target.projectId,
          itemId: prepared.rootChatExternalId,
          name: requested.name,
          expectedGroupId: observation.groupId,
          ...(requested.color === undefined ? {} : { color: requested.color }),
        });
        return result.status === 'applied' ? 'applied' : 'failed';
      } catch (error) {
        if (error instanceof CloudItemGroupConflictError) return 'failed';
        throw error;
      }
    },
    withOutcome: (current, _field, outcome) => ({
      ...current,
      group: { name: requested.name, outcome, observedRevision: null },
    }),
  });
  const group = progress.group;
  if (group === undefined) {
    throw new Error('Receipted group setter did not persist its outcome.');
  }
  return { outcome: group.outcome, progress };
}

async function complete(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  output: HostTaskCreateResult,
): Promise<ToolServiceOutcome<HostTaskCreateResult>> {
  try {
    return storedResult(
      input,
      await completeCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
        result: output,
      }),
    );
  } catch (error) {
    if (error instanceof CloudWriteClaimLostError)
      return storedResult(input, output);
    // Effects are receipted and replay-safe; the same key adopts their outcome.
    return storedResult(input, output);
  }
}

function setupState(
  worktree: Awaited<ReturnType<typeof getCloudWorktreeCreation>>['worktree'],
): 'pending' | 'ready' | 'failed' {
  if (worktree.state === 'FAILED') return 'failed';
  return worktree.state === 'CREATING' ? 'pending' : 'ready';
}

function preparedMatchesRequest(
  progress: CreateProgress,
  context: ServerAuthorizedToolContext,
  target: CreateTarget,
  ids: {
    readonly taskId: string;
    readonly worktreeExternalId: string;
    readonly rootChatExternalId: string;
    readonly clientRequestId: string;
    readonly groupId: string;
  },
): boolean {
  const prepared = progress.prepared;
  return (
    prepared.taskId === prepared.worktreeExternalId &&
    prepared.taskId === ids.taskId &&
    prepared.worktreeExternalId === ids.worktreeExternalId &&
    prepared.projectId === target.projectId &&
    prepared.organizationId === target.organizationId &&
    prepared.rootChatExternalId === ids.rootChatExternalId &&
    prepared.clientRequestId === ids.clientRequestId &&
    prepared.chatDefaults.externalId === ids.rootChatExternalId &&
    prepared.origin.requestId === ids.clientRequestId &&
    prepared.origin.userId === context.user.id &&
    prepared.origin.connectionExternalId === context.connection.externalId &&
    (prepared.group === undefined || prepared.group.id === ids.groupId) &&
    (progress.groupObservation === undefined ||
      prepared.group?.name === progress.groupObservation.name) &&
    (progress.group === undefined ||
      prepared.group?.name === progress.group.name)
  );
}

async function releaseClaim(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
): Promise<void> {
  try {
    await releaseRemoteWriteClaim(context, {
      toolName: TOOL_NAME,
      operationKey,
      claimToken,
    });
  } catch {
    // The receipt lease remains the fallback if the database is unavailable.
  }
}

export async function runManagedWorktreeTaskCreate(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
  target: {
    readonly projectId: string;
    readonly organizationId: string;
    readonly workspace: Awaited<ReturnType<typeof getOwnedWorkspace>>;
  },
): Promise<ToolServiceOutcome<HostTaskCreateResult>> {
  const operationKey = input.idempotencyKey;
  const argsHash = cloudWriteArgumentsHash(canonicalArguments(input, target));
  const taskId = deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey,
    purpose: 'worktree',
  });
  const worktreeExternalId = taskId;
  const rootChatExternalId = deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey,
    purpose: 'root-chat',
  });
  const clientRequestId = deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey,
    purpose: 'opening-turn',
  });
  const groupId = `grp-${deterministicCloudWriteId(context, { toolName: TOOL_NAME, operationKey, purpose: 'sidebar-group' }).replaceAll('-', '')}`;

  let claim: CloudWriteClaim;
  try {
    claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey,
      argumentsHash: argsHash,
    });
  } catch {
    return { ok: false, error: unavailable() };
  }
  if (claim.kind === 'conflict') {
    return {
      ok: false,
      error: toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different task creation request.',
      ),
    };
  }
  if (claim.kind === 'replay') return storedResult(input, claim.result);
  if (claim.kind === 'in_progress')
    return { ok: false, error: taskInProgress(taskId) };

  const claimToken = claim.claimToken;
  const ceilingRefusal = creditCeilingRefusal(context);
  if (ceilingRefusal !== null) {
    await releaseClaim(context, operationKey, claimToken);
    return { ok: false, error: ceilingRefusal };
  }
  const admission = await admitCloudTask(context, {
    toolName: TOOL_NAME,
    operationKey,
  });
  if (!admission.ok) {
    await releaseClaim(context, operationKey, claimToken);
    return {
      ok: false,
      error:
        admission.error.code === 'unavailable'
          ? toolError('unavailable', admission.error.message, {
              keyedMutation: true,
            })
          : admission.error,
    };
  }

  let progress: CreateProgress;
  try {
    const rawProgress = await readCloudWriteReceiptProgress(context, {
      toolName: TOOL_NAME,
      operationKey,
      claimToken,
    });
    if (rawProgress === null) {
      const prepared = await prepareCreate(input, context, target, {
        taskId,
        worktreeExternalId,
        rootChatExternalId,
        clientRequestId,
        groupId,
      });
      if (!prepared.ok) {
        // No frozen preparation or worktree effect exists on this path.
        await abandonRefusal(
          context,
          operationKey,
          claimToken,
          admission.admissionId,
        );
        return prepared;
      }
      progress = { version: 1, prepared: prepared.prepared };
      await persistProgress(context, operationKey, claimToken, progress);
    } else {
      const parsed = progressSchema.safeParse(rawProgress);
      if (
        !parsed.success ||
        !preparedMatchesRequest(parsed.data, context, target, {
          taskId,
          worktreeExternalId,
          rootChatExternalId,
          clientRequestId,
          groupId,
        })
      ) {
        await releaseClaim(context, operationKey, claimToken);
        return { ok: false, error: unavailable() };
      }
      progress = parsed.data;
    }
  } catch {
    await releaseClaim(context, operationKey, claimToken);
    return {
      ok: false,
      error: toolError(
        'host_outcome_unknown',
        'The task preparation may have been saved. Retry with the same idempotency key.',
      ),
    };
  }

  const prepared = progress.prepared;

  let createResult: CloudWorktreeCreateResult | null = null;
  if (progress.service?.status !== 'ready') {
    const request: CloudWorktreeCreateRequest = {
      externalId: prepared.worktreeExternalId,
      label: prepared.title,
      checkout: prepared.checkout,
    };
    const firstMessage = prepared.openingMessage;
    const firstMessageOrigin: CloudWorktreeFirstMessageOrigin = prepared.origin;
    try {
      const actorUser = await getCanopyApiUserById(context.user.id);
      if (
        actorUser === null ||
        actorUser.externalId !== context.user.externalId
      ) {
        await releaseClaim(context, operationKey, claimToken);
        return {
          ok: false,
          error: toolError('not_found', 'The task owner could not be found.'),
        };
      }
      createResult = await createCloudWorktree(
        actorUser,
        target.projectId,
        request,
        prepared.chatDefaults satisfies CloudWorktreeFirstChatInput,
        firstMessage,
        {
          requireConversationV2: true,
          ...(firstMessage === undefined ? {} : { firstMessageOrigin }),
          ...(prepared.expectedRootHeadSha === undefined
            ? {}
            : { expectedRootHeadSha: prepared.expectedRootHeadSha }),
        },
      );
      progress = {
        ...progress,
        service: { status: createResult.pending ? 'pending' : 'ready' },
      };
      await persistProgress(context, operationKey, claimToken, progress);
    } catch (error) {
      if (
        error instanceof CloudWorktreeError &&
        error.code === 'cloud-worktree-provisioning-in-progress'
      ) {
        progress = { ...progress, service: { status: 'pending' } };
        try {
          await persistProgress(context, operationKey, claimToken, progress);
        } catch {
          /* The frozen preparation remains authoritative. */
        }
      } else if (
        error instanceof CloudWorktreeError &&
        error.code === 'cloud-worktree-provisioning-failed'
      ) {
        // First-chat preconditions can fail after a READY worktree was
        // published. Only the durable DTO decides whether setup failed.
        progress = { ...progress, service: { status: 'pending' } };
        try {
          await persistProgress(context, operationKey, claimToken, progress);
        } catch {
          /* The service's own claim remains replayable. */
        }
      } else if (
        error instanceof CloudLifecycleConflictError ||
        (error instanceof CloudWorktreeError &&
          (error.code === 'cloud-worktree-archived' ||
            error.code === 'cloud-worktree-archiving' ||
            error.code === 'cloud-worktree-archive-pending'))
      ) {
        const lifecycleError = toolError(
          'failed_precondition',
          TASK_REMOVED_MESSAGE,
        );
        if ((await readWorktreeRow(context, prepared)) === 'absent') {
          await abandonRefusal(
            context,
            operationKey,
            claimToken,
            admission.admissionId,
          );
          return { ok: false, error: lifecycleError };
        }
        return complete(
          input,
          context,
          operationKey,
          claimToken,
          resultReceipt(context, prepared, input, {
            chatId: null,
            setup: null,
            error: lifecycleError,
          }),
        );
      } else if (
        // A non-retryable worktree refusal is definite; the row check below
        // decides whether it happened before anything was created.
        (error instanceof CloudWorktreeError && !error.retryable) ||
        isDefiniteCreateRefusal(error)
      ) {
        if ((await readWorktreeRow(context, prepared)) === 'absent') {
          await abandonRefusal(
            context,
            operationKey,
            claimToken,
            admission.admissionId,
          );
          return {
            ok: false,
            error:
              error instanceof CloudWorktreeError
                ? await preparationError(context, error)
                : createError(error),
          };
        }
        progress = { ...progress, service: { status: 'pending' } };
        try {
          await persistProgress(context, operationKey, claimToken, progress);
        } catch {
          /* The service's own claim remains replayable. */
        }
      } else {
        await releaseClaim(context, operationKey, claimToken);
        return { ok: false, error: taskInProgress(prepared.taskId) };
      }
    }
  }

  // A pending create whose worktree was archived, purged or moved since will
  // never finish; settle it instead of reporting progress on every retry.
  const row = await readWorktreeRow(context, prepared);
  if (typeof row === 'object' && row.terminal !== null) {
    return complete(
      input,
      context,
      operationKey,
      claimToken,
      resultReceipt(context, prepared, input, {
        chatId: null,
        setup: null,
        error: row.terminal,
      }),
    );
  }

  let creation: Awaited<ReturnType<typeof getCloudWorktreeCreation>>;
  try {
    creation = await getCloudWorktreeCreation(
      context.user.id,
      prepared.worktreeExternalId,
    );
  } catch {
    await releaseClaim(context, operationKey, claimToken);
    return { ok: false, error: taskInProgress(prepared.taskId) };
  }
  const setup = setupState(creation.worktree);
  const firstMessageStatus = creation.worktree.firstMessage?.status;
  if (
    setup !== 'failed' &&
    (creation.creation.pending ||
      setup === 'pending' ||
      firstMessageStatus === 'held' ||
      firstMessageStatus === 'sending' ||
      (prepared.openingMessage !== undefined &&
        firstMessageStatus === undefined) ||
      (firstMessageStatus === 'sent' &&
        creation.worktree.firstMessage?.messageId === undefined))
  ) {
    progress = { ...progress, service: { status: 'pending' } };
    try {
      await persistProgress(context, operationKey, claimToken, progress);
    } catch {
      /* Replay of the worktree create is safe. */
    }
    await releaseClaim(context, operationKey, claimToken);
    return { ok: false, error: taskInProgress(prepared.taskId) };
  }

  const messageError =
    firstMessageStatus === 'withdrawn'
      ? toolError(
          'failed_precondition',
          'The opening instruction was withdrawn before delivery.',
        )
      : firstMessageStatus === 'failed'
        ? toolError(
            'unavailable',
            'The opening instruction could not be delivered.',
          )
        : undefined;
  const completionError =
    setup === 'failed'
      ? toolError('failed_precondition', 'The task setup failed.')
      : messageError;
  let rootChat: Awaited<ReturnType<typeof getOwnedChat>> = null;
  try {
    rootChat = await getOwnedChat(context.user.id, prepared.rootChatExternalId);
  } catch {
    await releaseClaim(context, operationKey, claimToken);
    return { ok: false, error: taskInProgress(prepared.taskId) };
  }
  const rootIsReady = creation.worktree.state === 'READY' && rootChat !== null;
  if (
    creation.worktree.state === 'READY' &&
    creation.creation.chat !== null &&
    rootChat === null
  ) {
    await releaseClaim(context, operationKey, claimToken);
    return { ok: false, error: taskInProgress(prepared.taskId) };
  }
  if (
    rootIsReady &&
    rootChat !== null &&
    prepared.openingMessage === undefined
  ) {
    try {
      await recordCloudTurnProvenance(context, {
        chatExternalId: prepared.rootChatExternalId,
        clientRequestId: prepared.clientRequestId,
        kind: 'CREATE',
        coreSessionId: rootChat.coreAgentSessionId,
      });
    } catch {
      await releaseClaim(context, operationKey, claimToken);
      return { ok: false, error: taskInProgress(prepared.taskId) };
    }
  }

  let groupOutcome: 'applied' | 'failed' | undefined;
  if (prepared.group !== undefined && rootIsReady && rootChat !== null) {
    try {
      const observed = await applyTaskGroup(
        context,
        target,
        prepared,
        operationKey,
        claimToken,
        progress,
      );
      groupOutcome = observed.outcome;
      progress = observed.progress;
    } catch {
      await releaseClaim(context, operationKey, claimToken);
      return {
        ok: false,
        error: toolError(
          'host_outcome_unknown',
          'The group update may have been applied. Retry with the same idempotency key.',
        ),
      };
    }
  }

  const terminalFailure =
    completionError ??
    (creation.worktree.state !== 'READY' || creation.creation.chat === null
      ? toolError(
          'failed_precondition',
          'The task root chat could not be created.',
        )
      : undefined);
  const resultChatId =
    prepared.openingMessage === undefined ? null : (rootChat?.chatId ?? null);
  if (terminalFailure !== undefined) {
    const output = resultReceipt(context, prepared, input, {
      chatId: resultChatId,
      setup:
        setup === 'failed' || creation.worktree.state === 'FAILED'
          ? 'failed'
          : setup,
      ...(groupOutcome === undefined ? {} : { groupOutcome }),
      error: terminalFailure,
    });
    return complete(input, context, operationKey, claimToken, output);
  }
  if (rootChat === null) {
    await releaseClaim(context, operationKey, claimToken);
    return { ok: false, error: taskInProgress(prepared.taskId) };
  }

  const sentMessageId =
    firstMessageStatus === 'sent' &&
    creation.worktree.firstMessage?.messageId !== undefined
      ? derivedCloudId(
          'message',
          prepared.rootChatExternalId,
          creation.worktree.firstMessage.messageId,
        )
      : null;
  const output = resultReceipt(context, prepared, input, {
    chatId: resultChatId,
    messageId: sentMessageId,
    ...(sentMessageId === null ? {} : { delivery: 'started' as const }),
    setup: 'ready',
    ...(groupOutcome === undefined ? {} : { groupOutcome }),
  });
  return complete(input, context, operationKey, claimToken, output);
}
