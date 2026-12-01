import { z } from 'zod';
import type { ConversationAcceptedTurn } from '@/lib/cloud/conversation-v2-wire';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { CloudChatActorInputError } from '@/lib/cloud/cloud-chat-actor';
import { createCloudChatForActor } from '@/lib/cloud/cloud-chat-create-for-actor';
import { sendCloudConversationTurnForActor } from '@/lib/cloud/cloud-conversation-turn-for-actor';
import { CloudBillingError } from '@/lib/cloud/cloud-billing';
import {
  CloudAccountProvisioningError,
  CloudConversationV2UnavailableError,
  CloudInvalidModelError,
  CloudNotFoundError,
  CloudWorkspaceProvisioningError,
  deriveChatTitle,
  getOwnedChat,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { definitivelyRejectedProvisioning } from '@/lib/cloud/provisioning-outcome';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { prisma } from '@/lib/prisma';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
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
import type { ManagedHostRoute } from '../../host-tool';
import { type ToolServiceOutcome } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  hostTaskChatCreateResultSchema,
  type HostTaskChatCreateInput,
  type HostTaskChatCreateResult,
} from '../../host-wire/task-chat';
import { derivedCloudId, mapCloudReadError } from './common';
import { resolveCloudApiActor } from './cloud-actor';
import { managedTaskChatBinding, managedTaskChatSettings } from './create-chat';
import {
  applyCreateSettings,
  preflightCreateSettings,
  managedCreateSettingsStateSchema,
} from './create-settings';
import { managedWriteReceipt } from './write-receipt';
import { releaseRemoteWriteClaim } from '../remote/remote-write';
import {
  parseManagedWriteScope,
  readManagedWriteReceipt,
  resolveManagedWriteProject,
} from './lifecycle-write';
import {
  resolveCloudTask,
  type ResolvedCloudTaskData,
} from './task-identities';
import { reconcileCloudTurnIntent } from './turn-intent';
import {
  markCloudTurnProvenanceAccepted,
  moveCloudTurnProvenanceSession,
  recordCloudTurnProvenance,
} from './turn-provenance';

const TOOL_NAME = 'task_chat_create';
const NOT_FOUND_MESSAGE = 'This task could not be found.';
const UNAVAILABLE_MESSAGE = 'The chat could not be created.';

/** Settings progress is private to this route; keep the shared scope strict. */
const createPendingProgressSchema = z.strictObject({
  operation: z.literal(TOOL_NAME),
  projectId: z.string(),
  taskId: z.string(),
  chatId: z.string(),
  settingsState: managedCreateSettingsStateSchema.optional(),
});

function parseCreateWriteScope(value: unknown) {
  const parsed = createPendingProgressSchema.safeParse(value);
  if (!parsed.success) return null;
  const scope = Object.fromEntries(
    Object.entries(parsed.data).filter(([key]) => key !== 'settingsState'),
  );
  return parseManagedWriteScope(scope, TOOL_NAME);
}

type ResolvedTask = ResolvedCloudTaskData;
type AuthorizedTask =
  | { readonly ok: true; readonly value: ResolvedTask }
  | { readonly ok: false; readonly error: ToolError };

type TaskChatCreateArguments = {
  readonly organizationId: string | null;
  readonly taskId: string;
  readonly prompt?: HostTaskChatCreateInput['prompt'];
  readonly settings?: HostTaskChatCreateInput['settings'];
};

function unavailable(): ToolError {
  return toolError('unavailable', UNAVAILABLE_MESSAGE, {
    keyedMutation: true,
  });
}

function outcomeUnknown(): ToolError {
  return toolError(
    'host_outcome_unknown',
    'The chat may have been created. Read task activity, then retry with the same idempotency key.',
  );
}

function createError(error: unknown): ToolError {
  if (error instanceof CloudBillingError) {
    return toolError(
      'insufficient_credits',
      'There are not enough credits to create this chat.',
    );
  }
  if (error instanceof WorkOwnerRefusedError) {
    return toolError(
      'organization_policy_denied',
      'This organization does not allow this chat write.',
    );
  }
  if (error instanceof CloudNotFoundError) {
    return toolError('not_found', NOT_FOUND_MESSAGE);
  }
  if (error instanceof CloudConversationV2UnavailableError)
    return unavailable();
  if (error instanceof CloudInvalidModelError) {
    return toolError(
      'invalid_argument',
      'The requested model is not available.',
    );
  }
  if (error instanceof ModelPolicyDeniedError) {
    return toolError(
      'organization_policy_denied',
      'This organization does not allow the requested model.',
    );
  }
  if (error instanceof CloudChatActorInputError) {
    return error.status === 404
      ? toolError('not_found', NOT_FOUND_MESSAGE)
      : toolError('invalid_argument', 'The chat request is not valid.');
  }
  if (
    error instanceof CloudAccountProvisioningError ||
    error instanceof CloudWorkspaceProvisioningError ||
    error instanceof CoreApiError
  ) {
    return unavailable();
  }
  try {
    return mapCloudReadError(error, {
      notFound: NOT_FOUND_MESSAGE,
      unavailable: UNAVAILABLE_MESSAGE,
    });
  } catch {
    return unavailable();
  }
}

function isDefiniteCreateRefusal(error: unknown): boolean {
  return (
    error instanceof CloudBillingError ||
    error instanceof WorkOwnerRefusedError ||
    error instanceof CloudNotFoundError ||
    error instanceof CloudConversationV2UnavailableError ||
    error instanceof CloudInvalidModelError ||
    error instanceof ModelPolicyDeniedError ||
    error instanceof CloudChatActorInputError ||
    definitivelyRejectedProvisioning(error)
  );
}

function inputRefusal(input: HostTaskChatCreateInput): ToolError | null {
  if (input.prompt !== undefined && input.prompt.trim().length === 0) {
    return toolError('invalid_argument', 'A chat instruction cannot be blank.');
  }
  const settings = managedTaskChatSettings(input.settings);
  return settings.ok ? null : settings.error;
}

function canonicalArguments(
  input: HostTaskChatCreateInput,
  organizationId: string | null,
): TaskChatCreateArguments {
  return {
    organizationId,
    taskId: input.taskId,
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.settings === undefined ? {} : { settings: input.settings }),
  };
}

async function resolveTaskForCreate(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  includeArchived = false,
): Promise<AuthorizedTask> {
  try {
    const resolved = await resolveCloudTask(
      context,
      { taskId: input.taskId },
      { mode: 'write', ...(includeArchived ? { includeArchived: true } : {}) },
    );
    return resolved.ok
      ? { ok: true, value: resolved }
      : { ok: false, error: resolved.error };
  } catch (error) {
    try {
      return {
        ok: false,
        error: mapCloudReadError(error, {
          notFound: NOT_FOUND_MESSAGE,
          unavailable: UNAVAILABLE_MESSAGE,
        }),
      };
    } catch {
      return { ok: false, error: unavailable() };
    }
  }
}

function storedResult(
  result: unknown,
): ToolServiceOutcome<HostTaskChatCreateResult> {
  const parsed = hostTaskChatCreateResultSchema.safeParse(result);
  return parsed.success
    ? {
        ok: true,
        output: parsed.data,
        text: `Created chat ${parsed.data.chatId} in task ${parsed.data.taskId}.`,
      }
    : { ok: false, error: unavailable() };
}

function receiptConflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different chat creation request.',
  );
}

async function readCompletedReceipt(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
  row: NonNullable<Awaited<ReturnType<typeof readManagedWriteReceipt>>>,
): Promise<ToolServiceOutcome<HostTaskChatCreateResult>> {
  const saved = storedResult(row.resultJson);
  if (!saved.ok) return saved;
  const projectId = saved.output.receipt.projectId;
  if (projectId === null) return { ok: false, error: unavailable() };
  const project = await resolveManagedWriteProject(context, projectId);
  if (!project.ok) return project;
  if (
    row.argumentsHash !==
    cloudWriteArgumentsHash(
      canonicalArguments(input, project.organization.externalId),
    )
  ) {
    return { ok: false, error: receiptConflict() };
  }
  return saved;
}

type ReceiptInspection =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'pending';
      readonly scope: NonNullable<ReturnType<typeof parseManagedWriteScope>>;
      readonly argumentsHash: string;
    }
  | { readonly kind: 'pending-invalid' }
  | {
      readonly kind: 'return';
      readonly outcome: ToolServiceOutcome<HostTaskChatCreateResult>;
    };

async function inspectReceipt(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ReceiptInspection> {
  let row: Awaited<ReturnType<typeof readManagedWriteReceipt>>;
  try {
    row = await readManagedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
    });
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  if (row === null) return { kind: 'none' };
  if (row.status === 'PENDING') {
    const scope = parseCreateWriteScope(row.resultJson);
    if (scope === null) return { kind: 'pending-invalid' };
    try {
      const authorized = await resolveManagedWriteProject(
        context,
        scope.projectId,
      );
      if (!authorized.ok) {
        return { kind: 'return', outcome: authorized };
      }
      const argumentsHash = cloudWriteArgumentsHash(
        canonicalArguments(input, authorized.organization.externalId),
      );
      const expectedChatId = deterministicCloudWriteId(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        purpose: 'chat',
      });
      if (
        scope.taskId !== input.taskId ||
        scope.chatId !== expectedChatId ||
        row.argumentsHash !== argumentsHash
      ) {
        return {
          kind: 'return',
          outcome: { ok: false, error: receiptConflict() },
        };
      }
      return {
        kind: 'pending',
        scope,
        argumentsHash,
      };
    } catch {
      return { kind: 'return', outcome: { ok: false, error: unavailable() } };
    }
  }
  if (row.status !== 'COMPLETED' || row.resultJson === null) {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  try {
    return {
      kind: 'return',
      outcome: await readCompletedReceipt(input, context, row),
    };
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
}

async function releaseResumedClaim(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
): Promise<void> {
  await releaseRemoteWriteClaim(context, {
    toolName: TOOL_NAME,
    operationKey,
    claimToken,
  }).catch(() => undefined);
}

async function prepareManaged(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') {
    return inspection.outcome.ok
      ? {
          ok: true,
          resolvedTargets: [
            { resourceKind: 'task', displayName: safeDisplayName('Task') },
          ],
        }
      : { ok: false, error: inspection.outcome.error };
  }
  if (inspection.kind === 'pending-invalid') {
    return { ok: false, error: unavailable() };
  }
  if (inspection.kind === 'pending') {
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'task', displayName: safeDisplayName('Task') },
      ],
    };
  }
  const resolved = await resolveTaskForCreate(input, context);
  if (!resolved.ok) return resolved;
  const refusal = inputRefusal(input);
  if (refusal !== null) return { ok: false, error: refusal };
  const settings = await preflightCreateSettings(
    input,
    context,
    resolved.value,
  );
  if (!settings.ok) return settings;
  return {
    ok: true,
    resolvedTargets: [
      { resourceKind: 'task', displayName: safeDisplayName('Task') },
    ],
  };
}

async function authorizeManaged(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly error: ToolError }
> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') {
    return inspection.outcome.ok
      ? { ok: true }
      : { ok: false, error: inspection.outcome.error };
  }
  if (inspection.kind === 'pending-invalid') {
    return { ok: false, error: unavailable() };
  }
  if (inspection.kind === 'pending') {
    return { ok: true };
  }
  const resolved = await resolveTaskForCreate(input, context);
  if (!resolved.ok) return resolved;
  const refusal = inputRefusal(input);
  return refusal === null ? { ok: true } : { ok: false, error: refusal };
}

async function reconcileManaged(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') {
    return inspection.outcome.ok
      ? toolSuccessResult(inspection.outcome.output, inspection.outcome.text)
      : toolErrorResult(inspection.outcome.error);
  }
  if (inspection.kind === 'pending-invalid') {
    return toolErrorResult(unavailable());
  }
  if (inspection.kind === 'pending') {
    return null;
  }
  const resolved = await resolveTaskForCreate(input, context);
  if (!resolved.ok) return toolErrorResult(resolved.error);
  const refusal = inputRefusal(input);
  if (refusal !== null) return toolErrorResult(refusal);
  const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (row === null || row.status !== 'COMPLETED' || row.resultJson === null) {
    return null;
  }
  if (
    row.argumentsHash !==
    cloudWriteArgumentsHash(
      canonicalArguments(
        input,
        resolved.value.organization?.externalId ?? null,
      ),
    )
  ) {
    return toolErrorResult(
      toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat creation request.',
      ),
    );
  }
  const output = storedResult(row.resultJson);
  return output.ok
    ? toolSuccessResult(output.output, output.text)
    : toolErrorResult(output.error);
}

function sendDelivery(
  accepted: ConversationAcceptedTurn,
): 'started' | 'queued' {
  return accepted.turn.status === 'QUEUED' ? 'queued' : 'started';
}

async function runManaged(
  input: HostTaskChatCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatCreateResult>> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') return inspection.outcome;
  if (inspection.kind === 'pending-invalid') {
    return { ok: false, error: unavailable() };
  }
  const pending = inspection.kind === 'pending';
  let target: ResolvedTask | undefined;
  let initialSettingsState:
    | Extract<
        Awaited<ReturnType<typeof preflightCreateSettings>>,
        { ok: true }
      >['state']
    | undefined;
  let argumentsHash: string;
  if (pending) {
    argumentsHash = inspection.argumentsHash;
  } else {
    const refusal = inputRefusal(input);
    if (refusal !== null) return { ok: false, error: refusal };
    const resolved = await resolveTaskForCreate(input, context);
    if (!resolved.ok) return resolved;
    if (!context.openFeatureGates.has('cloud:agents')) {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'Agent chats are not available.',
        ),
      };
    }
    target = resolved.value;
    const preflight = await preflightCreateSettings(input, context, target);
    if (!preflight.ok) return preflight;
    if (
      input.settings?.model !== undefined ||
      input.settings?.auto === true ||
      input.settings?.plugins !== undefined
    ) {
      initialSettingsState = preflight.state;
    }
    const organizationId = target.organization?.externalId ?? null;
    argumentsHash = cloudWriteArgumentsHash(
      canonicalArguments(input, organizationId),
    );
  }
  const operationKey = input.idempotencyKey;
  const chatExternalId = pending
    ? inspection.scope.chatId
    : deterministicCloudWriteId(context, {
        toolName: TOOL_NAME,
        operationKey,
        purpose: 'chat',
      });
  const clientRequestId = deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey,
    purpose: 'opening-turn',
  });

  let claim: CloudWriteClaim;
  try {
    claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey,
      argumentsHash,
    });
  } catch {
    return { ok: false, error: unavailable() };
  }
  if (claim.kind === 'conflict') {
    return {
      ok: false,
      error: toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat creation request.',
      ),
    };
  }
  if (claim.kind === 'replay') {
    const latest = await inspectReceipt(input, context);
    return latest.kind === 'return'
      ? latest.outcome
      : { ok: false, error: unavailable() };
  }
  if (claim.kind === 'in_progress') {
    return {
      ok: false,
      error: toolError(
        'host_in_progress',
        'This request is still being processed. Retry with the same idempotency key.',
        { details: { task_id: input.taskId } },
      ),
    };
  }
  const claimToken = claim.claimToken;

  const admission = await admitCloudTask(context, {
    toolName: TOOL_NAME,
    operationKey,
  });
  if (!admission.ok) {
    if (claim.kind === 'new') {
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
    } else {
      await releaseResumedClaim(context, operationKey, claimToken);
    }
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

  const ceilingRefusal = creditCeilingRefusal(context);
  if (ceilingRefusal !== null) {
    if (claim.kind === 'new') {
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
    } else {
      await releaseResumedClaim(context, operationKey, claimToken);
    }
    return { ok: false, error: ceilingRefusal };
  }

  const resumedClaim = claim.kind === 'resume';
  if (resumedClaim) {
    let rawProgress: unknown | null;
    try {
      rawProgress = await readCloudWriteReceiptProgress(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
    } catch {
      await releaseResumedClaim(context, operationKey, claimToken);
      return { ok: false, error: outcomeUnknown() };
    }
    const scope = parseCreateWriteScope(rawProgress);
    if (
      scope === null ||
      scope.taskId !== input.taskId ||
      scope.chatId !== chatExternalId ||
      (pending && scope.projectId !== inspection.scope.projectId)
    ) {
      await releaseResumedClaim(context, operationKey, claimToken);
      return { ok: false, error: unavailable() };
    }
    const authorized = await resolveManagedWriteProject(
      context,
      scope.projectId,
    );
    if (!authorized.ok) {
      await releaseResumedClaim(context, operationKey, claimToken);
      return authorized;
    }
    if (
      cloudWriteArgumentsHash(
        canonicalArguments(input, authorized.organization.externalId),
      ) !== argumentsHash
    ) {
      await releaseResumedClaim(context, operationKey, claimToken);
      return { ok: false, error: receiptConflict() };
    }
    if (target === undefined) {
      const resolved = await resolveTaskForCreate(input, context);
      if (
        !resolved.ok ||
        resolved.value.workspace.externalId !== scope.projectId
      ) {
        await releaseResumedClaim(context, operationKey, claimToken);
        return { ok: false, error: outcomeUnknown() };
      }
      target = resolved.value;
    }
  }
  if (target === undefined) {
    await releaseResumedClaim(context, operationKey, claimToken);
    return { ok: false, error: unavailable() };
  }
  if (!context.openFeatureGates.has('cloud:agents')) {
    if (claim.kind === 'new') {
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
    } else {
      await releaseResumedClaim(context, operationKey, claimToken);
    }
    return {
      ok: false,
      error: toolError('capability_missing', 'Agent chats are not available.'),
    };
  }
  const refusal = inputRefusal(input);
  if (refusal !== null) {
    if (claim.kind === 'new') {
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
    } else {
      await releaseResumedClaim(context, operationKey, claimToken);
    }
    return { ok: false, error: refusal };
  }
  const settings = managedTaskChatSettings(input.settings);
  if (!settings.ok) {
    if (claim.kind === 'new') {
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
    } else {
      await releaseResumedClaim(context, operationKey, claimToken);
    }
    return settings;
  }

  if (!resumedClaim) {
    try {
      await writeCloudWriteReceiptProgress(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
        progress: {
          operation: TOOL_NAME,
          projectId: target.workspace.externalId,
          taskId: input.taskId,
          chatId: chatExternalId,
          ...(initialSettingsState === undefined
            ? {}
            : { settingsState: initialSettingsState }),
        },
      });
    } catch {
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
      return { ok: false, error: unavailable() };
    }
  }

  const actorResult = await resolveCloudApiActor(context);
  if (!actorResult.ok) {
    if (claim.kind === 'new') {
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
    } else {
      await releaseResumedClaim(context, operationKey, claimToken);
    }
    return actorResult;
  }

  let effectOccurred =
    (await getOwnedChat(context.user.id, chatExternalId)) !== null;
  let chat: OwnedChat | null = null;
  try {
    const taskBinding = await managedTaskChatBinding(
      target.task,
      context.db ?? prisma,
    );
    const created = await createCloudChatForActor(
      actorResult.actor,
      {
        workspaceId: target.workspace.externalId,
        externalId: chatExternalId,
        title:
          input.prompt === undefined
            ? 'New chat'
            : (deriveChatTitle(input.prompt) ?? 'New chat'),
        // Provision on the preflighted model, not a possibly blocked default;
        // the receipted model step then finds it already applied.
        ...(settings.settings.modelDefinitionId === undefined
          ? {}
          : { modelDefinitionId: settings.settings.modelDefinitionId }),
        ...(settings.settings.thinkingLevel === undefined
          ? {}
          : { thinkingLevel: settings.settings.thinkingLevel }),
        ...(settings.settings.fastMode === undefined
          ? {}
          : { fastMode: settings.settings.fastMode }),
        ...taskBinding,
        requireConversationV2: true,
        requireExternalId: true,
      },
      {
        onEffect: () => {
          effectOccurred = true;
        },
      },
    );
    if (created.kind !== 'created') {
      if (effectOccurred) return { ok: false, error: outcomeUnknown() };
      if (claim.kind === 'new') {
        await releaseCloudTaskAdmission(context, admission.admissionId);
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
        });
      } else {
        await releaseResumedClaim(context, operationKey, claimToken);
      }
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          'The task could not be authorized for a new chat.',
        ),
      };
    }
    if (
      created.chat.externalId !== chatExternalId ||
      (target.task.kind === 'worktree' &&
        created.chat.worktreeId !== target.task.row.externalId) ||
      (target.task.kind === 'work_entry' &&
        created.chat.taskChatExternalId !==
          target.task.row.ownerChat.externalId)
    ) {
      return { ok: false, error: outcomeUnknown() };
    }
    effectOccurred = true;
    chat = await getOwnedChat(context.user.id, chatExternalId);
    if (chat === null) return { ok: false, error: outcomeUnknown() };
    if (chat.workspaceId !== target.workspace.externalId) {
      return {
        ok: false,
        error: toolError(
          'conflict',
          'The chat is bound to a different project.',
        ),
      };
    }
    if (chat.protocolVersion !== 2) {
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          'This chat uses a format these tools do not support.',
        ),
      };
    }

    const settingsError = await applyCreateSettings(
      input,
      context,
      {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      },
      chatExternalId,
    );
    if (settingsError !== null) {
      await releaseResumedClaim(context, operationKey, claimToken);
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          'The chat was created, but its settings could not be applied. The opening message was not sent.',
          { details: { task_id: input.taskId, chat_id: chatExternalId } },
        ),
      };
    }

    if (
      input.settings?.model !== undefined ||
      input.settings?.auto === true ||
      input.settings?.plugins !== undefined
    ) {
      // Use the updated model and capability bundle for the opening turn.
      chat = await getOwnedChat(context.user.id, chatExternalId);
      if (chat === null) return { ok: false, error: outcomeUnknown() };
    }

    const intent = await recordCloudTurnProvenance(context, {
      chatExternalId,
      clientRequestId,
      kind: 'CREATE',
      coreSessionId: chat.coreAgentSessionId,
    });
    let accepted: ConversationAcceptedTurn | null = null;
    if (input.prompt !== undefined) {
      const standing = await reconcileCloudTurnIntent(context, {
        chat,
        clientRequestId,
        recordedSessionId: intent.coreSessionId,
      });
      if (standing.kind === 'unknown') {
        return { ok: false, error: outcomeUnknown() };
      }
      accepted =
        standing.kind === 'accepted'
          ? standing.receipt
          : await sendCloudConversationTurnForActor(actorResult.actor, {
              access: {
                chat,
                actor: {
                  userId: context.user.id,
                  isOwner: true,
                  capabilities: ['VIEW', 'PROMPT'],
                },
              },
              clientRequestId,
              content: input.prompt,
              ...(settings.settings.thinkingLevel === undefined
                ? {}
                : { thinkingEffort: settings.settings.thinkingLevel }),
              ...(settings.settings.fastMode === undefined
                ? {}
                : { fastMode: settings.settings.fastMode }),
              agentSender: intent.sender,
              retryUncertain: true,
              expectedCoreSessionId: chat.coreAgentSessionId,
              onSessionContinued: (move) =>
                moveCloudTurnProvenanceSession(context, {
                  chatExternalId,
                  clientRequestId,
                  ...move,
                }),
            });
    }

    const turnId =
      accepted === null
        ? null
        : derivedCloudId('turn', chatExternalId, accepted.turn.turnId);
    const messageId =
      accepted === null
        ? null
        : derivedCloudId('message', chatExternalId, accepted.message.id);
    const output: HostTaskChatCreateResult = {
      host: 'linux-managed',
      taskId: input.taskId,
      chatId: chatExternalId,
      ...(accepted === null ? {} : { delivery: sendDelivery(accepted) }),
      receipt: managedWriteReceipt(context, {
        operation: TOOL_NAME,
        operationKey,
        projectId: target.workspace.externalId,
        taskId: input.taskId,
        chatId: chatExternalId,
        messageId,
        turnId,
        status: accepted === null ? 'completed' : 'accepted',
      }),
    };
    try {
      if (accepted !== null) {
        await markCloudTurnProvenanceAccepted(context, {
          chatExternalId,
          clientRequestId,
          coreTurnId: accepted.turn.turnId,
        });
      }
      const completed = await completeCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
        result: output,
      });
      return storedResult(completed);
    } catch {
      return storedResult(output);
    }
  } catch (error) {
    if (error instanceof CloudWriteClaimLostError) {
      return { ok: false, error: outcomeUnknown() };
    }
    if (!effectOccurred && isDefiniteCreateRefusal(error)) {
      if (claim.kind === 'new') {
        await releaseCloudTaskAdmission(context, admission.admissionId);
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
        });
      } else {
        await releaseResumedClaim(context, operationKey, claimToken);
      }
      return { ok: false, error: createError(error) };
    }
    if (effectOccurred && isDefiniteCreateRefusal(error)) {
      return { ok: false, error: createError(error) };
    }
    return { ok: false, error: outcomeUnknown() };
  }
}

export const managedTaskChatCreateRoute: ManagedHostRoute<
  HostTaskChatCreateInput,
  HostTaskChatCreateResult
> = {
  managed: runManaged,
  managedPrepare: prepareManaged,
  managedReconcile: reconcileManaged,
  managedAuthorizeCollection: authorizeManaged,
};
