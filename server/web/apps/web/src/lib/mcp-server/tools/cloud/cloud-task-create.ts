import type { ConversationAcceptedTurn } from '@/lib/cloud/conversation-v2-wire';
import { isSidebarItemGroupColor } from '@canopy/protocol/sidebar';
import { CloudItemGroupConflictError } from '@/lib/cloud/cloud-item-group-model';
import {
  createCloudChatForActor,
  type CreateCloudChatForActorInput,
} from '@/lib/cloud/cloud-chat-create-for-actor';
import { sendCloudConversationTurnForActor } from '@/lib/cloud/cloud-conversation-turn-for-actor';
import {
  assignManagedItemToNamedGroup,
  readManagedItemGroup,
} from '@/lib/cloud/managed-setters';
import {
  deriveChatTitle,
  getOwnedChat,
  getOwnedWorkspace,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { prisma } from '@/lib/prisma';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';
import { z } from 'zod';
import {
  CloudWriteClaimLostError,
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  deterministicCloudWriteId,
  readCloudWriteReceiptProgress,
  type CloudWriteClaim,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import {
  admitCloudTask,
  creditCeilingRefusal,
  releaseCloudTaskAdmission,
} from '../../limits/connection-limits';
import type { ManagedHostRoute } from '../../host-tool';
import { type ToolServiceOutcome } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import { runReceiptedFieldStep } from './receipted-field-steps';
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
  hostTaskCreateResultSchema,
  type HostTaskCreateInput,
  type HostTaskCreateResult,
} from '../../host-wire/task-chat';
import {
  derivedCloudId,
  cloudProjectOrganizationId,
  mapCloudReadError,
  projectNotSelected,
  resolveCloudOrganization,
  selectedCloudProjectIds,
} from './common';
import { resolveCloudApiActor } from './cloud-actor';
import { createError, isDefiniteCreateRefusal } from './create-refusals';
import { managedWriteReceipt } from './write-receipt';
import {
  cloudTaskCreateSettingsInputError,
  mapCloudTaskCreateSettings,
} from './cloud-task-create-settings';
import { runManagedWorktreeTaskCreate } from './cloud-task-create-worktree';
import { mintCloudWorkEntryTaskIds } from './task-identities';
import { reconcileCloudTurnIntent } from './turn-intent';
import {
  markCloudTurnProvenanceAccepted,
  moveCloudTurnProvenanceSession,
  recordCloudTurnProvenance,
} from './turn-provenance';

const TOOL_NAME = 'task_create';
const NOT_FOUND_MESSAGE = 'This project could not be found.';
const UNAVAILABLE_MESSAGE = 'The task could not be created.';
const V2_REQUIRED_MESSAGE =
  "This task uses an older format these tools don't support. Use a new idempotency key to start another task.";

type CreateTarget = {
  readonly projectId: string;
  readonly organizationId: string;
  readonly workspace: Awaited<ReturnType<typeof getOwnedWorkspace>>;
};

type ResolvedCreateTarget =
  | { readonly ok: true; readonly target: CreateTarget }
  | { readonly ok: false; readonly error: ToolError };

type TaskCreateArguments = {
  readonly organizationId: string;
  readonly projectId: string;
  readonly title?: HostTaskCreateInput['title'];
  readonly from: NonNullable<HostTaskCreateInput['from']>;
  readonly group?: HostTaskCreateInput['group'];
  readonly chat?: HostTaskCreateInput['chat'];
};

const taskCreateProgressSchema = z.strictObject({
  version: z.literal(1),
  target: z.strictObject({
    projectId: z.string().min(1),
    ownerChatExternalId: z.string().min(1),
  }),
  observations: z.strictObject({
    group: z.strictObject({
      groupId: z.string().nullable(),
      available: z.boolean(),
    }),
  }),
  fields: z.strictObject({
    group: z.enum(['applied', 'failed']).optional(),
  }),
});
type TaskCreateProgress = z.infer<typeof taskCreateProgressSchema>;

function unavailable(): ToolError {
  return toolError('unavailable', UNAVAILABLE_MESSAGE, {
    keyedMutation: true,
  });
}

function outcomeUnknown(): ToolError {
  return toolError(
    'host_outcome_unknown',
    'The task may have been created. Read its details, then retry with the same idempotency key.',
  );
}

function inputRefusal(
  input: HostTaskCreateInput,
  executionKind: CreateTarget['workspace']['executionKind'],
): ToolError | null {
  if (
    executionKind === 'COWORK' &&
    input.from !== undefined &&
    input.from.kind !== 'default'
  ) {
    return toolError(
      'invalid_argument',
      'Cowork tasks accept only the default task source.',
    );
  }
  if (input.title !== undefined && input.title.trim().length === 0) {
    return toolError('invalid_argument', 'A task title cannot be blank.');
  }
  if (input.title !== undefined && input.title.length > 256) {
    return toolError(
      'invalid_argument',
      'The task title cannot exceed 256 characters.',
    );
  }
  if (
    input.group?.color !== undefined &&
    !isSidebarItemGroupColor(input.group.color)
  ) {
    return toolError('invalid_argument', 'The task group color is not valid.');
  }
  const settingsError = cloudTaskCreateSettingsInputError(input.chat?.settings);
  if (settingsError !== null) return settingsError;
  if (input.chat?.prompt.trim().length === 0) {
    return toolError(
      'invalid_argument',
      'The opening instruction cannot be blank.',
    );
  }
  return null;
}

function canonicalArguments(
  input: HostTaskCreateInput,
  target: CreateTarget,
): TaskCreateArguments {
  return {
    organizationId: target.organizationId,
    projectId: target.projectId,
    ...(input.title === undefined ? {} : { title: input.title }),
    from: input.from ?? { kind: 'default' },
    ...(input.group === undefined ? {} : { group: input.group }),
    ...(input.chat === undefined ? {} : { chat: input.chat }),
  };
}

async function resolveCreateTarget(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ResolvedCreateTarget> {
  let workspace: Awaited<ReturnType<typeof getOwnedWorkspace>>;
  try {
    workspace = await getOwnedWorkspace(context.user.id, input.projectId);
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

  const owningOrganizationId = await cloudProjectOrganizationId(
    context,
    workspace.ownerOrganization,
  );
  if (
    owningOrganizationId === null ||
    (input.organizationId !== undefined &&
      input.organizationId !== owningOrganizationId)
  ) {
    return { ok: false, error: toolError('not_found', NOT_FOUND_MESSAGE) };
  }
  const organization = await resolveCloudOrganization(
    context,
    owningOrganizationId,
    'write',
  );
  if (!organization.ok) return organization;
  if (selectedCloudProjectIds(context)?.has(workspace.externalId) === false) {
    return { ok: false, error: projectNotSelected().error };
  }

  // Project kind is resolved before any create-specific validation or writes.
  if (
    workspace.executionKind !== 'COWORK' &&
    workspace.executionKind !== 'REPOSITORY'
  ) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Creating tasks is not available for this project type yet.',
      ),
    };
  }

  const refusal = inputRefusal(input, workspace.executionKind);
  if (refusal !== null) return { ok: false, error: refusal };
  return {
    ok: true,
    target: {
      projectId: workspace.externalId,
      organizationId: organization.organization.externalId,
      workspace,
    },
  };
}

function storedResult(
  result: unknown,
): ToolServiceOutcome<HostTaskCreateResult> {
  const parsed = hostTaskCreateResultSchema.safeParse(result);
  return parsed.success
    ? {
        ok: true,
        output: parsed.data,
        text: `Created task ${parsed.data.taskId}.`,
      }
    : { ok: false, error: unavailable() };
}

async function prepareManaged(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const resolved = await resolveCreateTarget(input, context);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: [
      { resourceKind: 'project', displayName: safeDisplayName('Project') },
    ],
  };
}

async function authorizeManaged(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly error: ToolError }
> {
  const resolved = await resolveCreateTarget(input, context);
  return resolved.ok ? { ok: true } : resolved;
}

async function reconcileManaged(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  const resolved = await resolveCreateTarget(input, context);
  if (!resolved.ok) return toolErrorResult(resolved.error);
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
    cloudWriteArgumentsHash(canonicalArguments(input, resolved.target))
  ) {
    return toolErrorResult(
      toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different task creation request.',
      ),
    );
  }
  const output = storedResult(row.resultJson);
  return output.ok
    ? toolSuccessResult(output.output, output.text)
    : toolErrorResult(output.error);
}

function sendDelivery(turn: ConversationAcceptedTurn): 'started' | 'queued' {
  return turn.turn.status === 'QUEUED' ? 'queued' : 'started';
}

function parseTaskCreateProgress(
  value: unknown,
  target: CreateTarget,
  ownerChatExternalId: string,
): TaskCreateProgress | null {
  const parsed = taskCreateProgressSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.target.projectId !== target.projectId ||
    parsed.data.target.ownerChatExternalId !== ownerChatExternalId
  ) {
    return null;
  }
  return parsed.data;
}

async function applyTaskGroup(
  input: HostTaskCreateInput,
  target: CreateTarget,
  context: ServerAuthorizedToolContext,
  ownerChatExternalId: string,
  claimToken: string,
): Promise<
  | { readonly ok: true; readonly group?: HostTaskCreateResult['group'] }
  | { readonly ok: false }
> {
  const requestedGroup = input.group;
  if (requestedGroup === undefined) return { ok: true };

  const progressInput = {
    toolName: TOOL_NAME,
    operationKey: input.idempotencyKey,
    claimToken,
  };
  const stored = await readCloudWriteReceiptProgress(context, progressInput);
  let progress: TaskCreateProgress;
  if (stored === null) {
    let observation: TaskCreateProgress['observations']['group'];
    try {
      const group = await prisma.$transaction((tx) =>
        readManagedItemGroup(tx, {
          userId: context.user.id,
          workspaceExternalId: target.projectId,
          itemId: ownerChatExternalId,
        }),
      );
      observation = {
        groupId: group?.groupId ?? null,
        available: group !== null,
      };
    } catch (error) {
      if (!(error instanceof CloudItemGroupConflictError)) throw error;
      observation = { groupId: null, available: false };
    }
    progress = taskCreateProgressSchema.parse({
      version: 1,
      target: { projectId: target.projectId, ownerChatExternalId },
      observations: { group: observation },
      fields: {},
    });
    await writeCloudWriteReceiptProgress(context, {
      ...progressInput,
      progress,
    });
  } else {
    const parsed = parseTaskCreateProgress(stored, target, ownerChatExternalId);
    if (parsed === null) return { ok: false };
    progress = parsed;
  }

  if (progress.fields.group === undefined) {
    const fieldProgress = progress;
    progress = await runReceiptedFieldStep(context, {
      ...progressInput,
      progress: fieldProgress,
      field: 'group',
      commit: async (tx) => {
        const observation = fieldProgress.observations.group;
        if (!observation.available) return 'failed';
        if (
          requestedGroup.color !== undefined &&
          !isSidebarItemGroupColor(requestedGroup.color)
        ) {
          return 'failed';
        }
        try {
          const result = await assignManagedItemToNamedGroup(tx, {
            userId: context.user.id,
            workspaceExternalId: target.projectId,
            itemId: ownerChatExternalId,
            name: requestedGroup.name,
            expectedGroupId: observation.groupId,
            ...(requestedGroup.color === undefined
              ? {}
              : { color: requestedGroup.color }),
          });
          return result.status === 'applied' ? 'applied' : 'failed';
        } catch (error) {
          if (error instanceof CloudItemGroupConflictError) return 'failed';
          throw error;
        }
      },
      withOutcome: (current, field, outcome) =>
        field === 'group'
          ? {
              ...current,
              fields: { ...current.fields, group: outcome },
            }
          : current,
    });
  }

  const outcome = progress.fields.group;
  return outcome === undefined
    ? { ok: false }
    : { ok: true, group: { name: requestedGroup.name, outcome } };
}

async function runManaged(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskCreateResult>> {
  const resolved = await resolveCreateTarget(input, context);
  if (!resolved.ok) return resolved;
  if (!context.openFeatureGates.has('cloud:agents')) {
    return {
      ok: false,
      error: toolError('capability_missing', 'Agent tasks are not available.'),
    };
  }
  const { target } = resolved;
  if (target.workspace.executionKind === 'REPOSITORY') {
    return runManagedWorktreeTaskCreate(input, context, {
      projectId: target.projectId,
      organizationId: target.organizationId,
      workspace: target.workspace,
    });
  }
  const operationKey = input.idempotencyKey;
  const argumentsHash = cloudWriteArgumentsHash(
    canonicalArguments(input, target),
  );
  const ownerChatExternalId = deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey,
    purpose: 'owner-chat',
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
        'This idempotency key was used for a different task creation request.',
      ),
    };
  }
  if (claim.kind === 'replay') return storedResult(claim.result);
  if (claim.kind === 'in_progress') {
    return {
      ok: false,
      error: toolError(
        'host_in_progress',
        'This request is still being processed. Retry with the same idempotency key.',
      ),
    };
  }
  const claimToken = claim.claimToken;

  const ceilingRefusal = creditCeilingRefusal(context);
  if (ceilingRefusal !== null) {
    await abandonCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey,
      claimToken,
    });
    return { ok: false, error: ceilingRefusal };
  }

  const admission = await admitCloudTask(context, {
    toolName: TOOL_NAME,
    operationKey,
  });
  if (!admission.ok) {
    if (admission.error.code === 'task_rate_limited') {
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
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

  const actorResult = await resolveCloudApiActor(context);
  if (!actorResult.ok) {
    await releaseCloudTaskAdmission(context, admission.admissionId);
    await abandonCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey,
      claimToken,
    });
    return actorResult;
  }

  let effectOccurred =
    (await getOwnedChat(context.user.id, ownerChatExternalId)) !== null;
  let chatRowExists = effectOccurred;
  if (!effectOccurred) {
    const existing = await (context.db ?? prisma).cloudChat.findUnique({
      where: { externalId: ownerChatExternalId },
      select: { archivedAt: true, expiresAt: true, purgedAt: true },
    });
    if (
      existing !== null &&
      (existing.archivedAt !== null ||
        existing.expiresAt !== null ||
        existing.purgedAt !== null)
    ) {
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          'The task for this idempotency key was archived or removed. Use a new key to start another task.',
        ),
      };
    }
    chatRowExists = existing !== null;
  }

  // A retry adopts the existing chat, so settings are resolved only before it
  // exists; a refusal after its claim started is not definitive.
  let firstChatSettings: Pick<
    CreateCloudChatForActorInput,
    | 'modelDefinitionId'
    | 'modelSelectionMode'
    | 'thinkingLevel'
    | 'fastMode'
    | 'pluginSelections'
  > = {};
  if (!effectOccurred) {
    let mappedSettings;
    try {
      mappedSettings = await mapCloudTaskCreateSettings({
        context,
        owner: verifiedWorkOwnerForWorkspace(
          target.workspace.ownerOrganization,
        ),
        catalogBrand:
          actorResult.actor.kind === 'api'
            ? actorResult.actor.catalogBrand
            : undefined,
        settings: input.chat?.settings,
      });
    } catch {
      mappedSettings = null;
    }
    if (mappedSettings === null || !mappedSettings.ok) {
      if (chatRowExists) return { ok: false, error: outcomeUnknown() };
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
      return {
        ok: false,
        error: mappedSettings === null ? unavailable() : mappedSettings.error,
      };
    }
    const { firstChat } = mappedSettings;
    firstChatSettings = {
      ...(firstChat.modelDefinitionId === undefined
        ? {}
        : { modelDefinitionId: firstChat.modelDefinitionId }),
      ...(firstChat.modelSelectionMode === undefined
        ? {}
        : { modelSelectionMode: firstChat.modelSelectionMode }),
      ...(firstChat.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: firstChat.thinkingLevel }),
      ...(firstChat.fastMode === undefined
        ? {}
        : { fastMode: firstChat.fastMode }),
      ...(firstChat.pluginSelections === undefined
        ? {}
        : { pluginSelections: firstChat.pluginSelections }),
    };
  }

  let chat: OwnedChat | null = null;
  try {
    const created = await createCloudChatForActor(
      actorResult.actor,
      {
        workspaceId: target.projectId,
        externalId: ownerChatExternalId,
        title:
          input.title ??
          (input.chat === undefined
            ? 'New task'
            : (deriveChatTitle(input.chat.prompt) ?? 'New task')),
        ...firstChatSettings,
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
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          'The task owner could not be authorized to start a task.',
        ),
      };
    }
    if (
      created.chat.externalId !== ownerChatExternalId ||
      created.chat.taskChatExternalId !== null
    ) {
      return { ok: false, error: outcomeUnknown() };
    }
    effectOccurred = true;
    chat = await getOwnedChat(context.user.id, created.chat.externalId);
    if (chat === null) return { ok: false, error: outcomeUnknown() };
    if (chat.workspaceId !== target.projectId) {
      return {
        ok: false,
        error: toolError(
          'conflict',
          'The task is bound to a different project.',
        ),
      };
    }
    if (chat.protocolVersion !== 2) {
      return {
        ok: false,
        error: toolError('failed_precondition', V2_REQUIRED_MESSAGE),
      };
    }

    const groupResult = await applyTaskGroup(
      input,
      target,
      context,
      ownerChatExternalId,
      claimToken,
    );
    if (!groupResult.ok) return { ok: false, error: outcomeUnknown() };

    const taskIds = await mintCloudWorkEntryTaskIds(context, [
      ownerChatExternalId,
    ]);
    const taskId = taskIds.get(ownerChatExternalId);
    if (taskId === undefined) return { ok: false, error: outcomeUnknown() };

    const intent = await recordCloudTurnProvenance(context, {
      chatExternalId: ownerChatExternalId,
      clientRequestId,
      kind: 'CREATE',
      coreSessionId: chat.coreAgentSessionId,
    });

    let accepted: ConversationAcceptedTurn | null = null;
    if (input.chat !== undefined) {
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
              content: input.chat.prompt,
              agentSender: intent.sender,
              retryUncertain: true,
              expectedCoreSessionId: chat.coreAgentSessionId,
              onSessionContinued: (move) =>
                moveCloudTurnProvenanceSession(context, {
                  chatExternalId: ownerChatExternalId,
                  clientRequestId,
                  ...move,
                }),
            });
    }

    const turnId =
      accepted === null
        ? null
        : derivedCloudId('turn', ownerChatExternalId, accepted.turn.turnId);
    const messageId =
      accepted === null
        ? null
        : derivedCloudId('message', ownerChatExternalId, accepted.message.id);
    const output: HostTaskCreateResult = {
      host: 'linux-managed',
      taskId,
      chatId: accepted === null ? null : chat.chatId,
      setup: null,
      ...(accepted === null ? {} : { delivery: sendDelivery(accepted) }),
      ...(groupResult.group === undefined ? {} : { group: groupResult.group }),
      receipt: managedWriteReceipt(context, {
        operation: TOOL_NAME,
        operationKey,
        projectId: target.projectId,
        taskId,
        chatId: accepted === null ? null : chat.chatId,
        messageId,
        turnId,
        status: accepted === null ? 'completed' : 'accepted',
      }),
    };
    try {
      if (accepted !== null) {
        await markCloudTurnProvenanceAccepted(context, {
          chatExternalId: ownerChatExternalId,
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
    } catch (error) {
      if (error instanceof CloudWriteClaimLostError) {
        return storedResult(output);
      }
      // The task and any accepted first turn are known; the keyed retry adopts them.
      return storedResult(output);
    }
  } catch (error) {
    if (error instanceof CloudWriteClaimLostError) {
      return { ok: false, error: outcomeUnknown() };
    }
    if (!effectOccurred && isDefiniteCreateRefusal(error)) {
      await releaseCloudTaskAdmission(context, admission.admissionId);
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      });
      return { ok: false, error: createError(error) };
    }
    if (effectOccurred && isDefiniteCreateRefusal(error)) {
      return { ok: false, error: createError(error) };
    }
    return { ok: false, error: outcomeUnknown() };
  }
}

export const managedTaskCreateRoute: ManagedHostRoute<
  HostTaskCreateInput,
  HostTaskCreateResult
> = {
  managed: runManaged,
  managedPrepare: prepareManaged,
  managedReconcile: reconcileManaged,
  managedAuthorizeCollection: authorizeManaged,
};
