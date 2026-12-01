import {
  REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN,
  REMOTE_CONTROL_CAPABILITY_QUEUE_EDIT_LOCK_OWNERSHIP,
  parseRemoteControlCommandType,
  type RemoteControlCommandType,
} from '@canopy/protocol/remote-control/shell';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  CHAT_INPUT_REFUSALS,
  readChatInputRefusal,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import type { Receipt } from '@canopy/protocol/portable-tasks';
import { prisma } from '@/lib/prisma';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import {
  mintRemoteEntityIds,
  resolveRemoteEntity,
} from '../../remotes/entity-identities';
import type { RemoteEntityKind, ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  toolError,
  toolErrorResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import { connectedOrganizationError } from './connected-organization';
import {
  authorizeRemoteProjectWrite,
  releaseRemoteWriteClaim,
  resolveActiveRemoteForWrite,
  runRemoteWriteCommandStep,
  type RemoteWriteCommandStepInput,
} from './remote-write';
import { chatChildNamespace, loadConnectedChat } from './projection';
import {
  refreshConnectedChat,
  type LoadedConnectedChat,
} from './connected-loaders';
import { connectedReceipt } from './connected-receipt';
import {
  ConnectedCommandEnvelopeConflictError,
  encodeConnectedCommandEnvelope,
  verifyConnectedCommandEnvelope,
  type ConnectedCommandEnvelopeSnapshot,
} from './create-support';
import { remoteAgentReads } from './target';

export type ConnectedChatWriteOperation =
  | 'task_chat_create'
  | 'task_chat_send'
  | 'task_chat_update'
  | 'task_chat_queue_update'
  | 'task_chat_cancel'
  | 'task_chat_respond'
  | 'task_chat_archive';

export type ConnectedChatWriteTarget = {
  remote: ResolvedRemote;
  loaded: LoadedConnectedChat;
};

export type ConnectedChatAddress = {
  target: Record<string, string>;
  payload: Record<string, string>;
};

export type ConnectedWriteStep =
  | { kind: 'completed'; response: unknown; commandId: string }
  | { kind: 'pending'; outcomeUnknown: boolean }
  | { kind: 'undelivered'; response: unknown }
  | { kind: 'failed'; response: unknown; delivered: boolean };

export async function resolveConnectedChatWriteTarget(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: { taskId: string; chatId: string; organizationId?: string },
): Promise<
  | { ok: true; target: ConnectedChatWriteTarget }
  | { ok: false; error: ToolError }
> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  const active = resolveActiveRemoteForWrite(remote);
  if (!active.ok) return active;
  const loaded = await loadConnectedChat(
    context,
    active.remote,
    remoteAgentReads(active.remote),
    input.taskId,
    input.chatId,
    false,
  );
  if (!loaded.ok) return loaded;
  const authorization = await authorizeRemoteProjectWrite(
    context,
    loaded.value.project,
  );
  if (!authorization.ok) return authorization;
  return {
    ok: true,
    target: { remote: active.remote, loaded: loaded.value },
  };
}

export function connectedChatOrganizationReconcile(
  input: object,
): McpToolResult | null {
  const error = connectedOrganizationError(input);
  return error === null ? null : toolErrorResult(error);
}

/** Work Entry IDs occupy the same host routing field as worktree IDs. */
export function connectedChatAddress(
  loaded: LoadedConnectedChat,
): ConnectedChatAddress | null {
  const local = loaded.local;
  const worktreeId =
    local.kind === 'worktree'
      ? local.localWorktreeId
      : (local.localWorkEntryId ?? local.localChatId);
  if (
    local.localWorkspaceId === null ||
    local.localWorkspaceId.length === 0 ||
    worktreeId === null ||
    worktreeId.length === 0
  ) {
    return null;
  }
  return {
    target: {
      workspaceLocalId: local.localWorkspaceId,
      worktreeLocalId: worktreeId,
      chatLocalId: local.localChatId,
    },
    payload: {
      projectId: local.localWorkspaceId,
      worktreeId,
      chatId: local.localChatId,
    },
  };
}

/** One live read: the chat's own snapshot, on the target's resolved task. */
export async function refreshConnectedChatWriteTarget(
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
  chatId: string,
  deadline: Date,
) {
  return refreshConnectedChat(
    context,
    target.remote,
    remoteAgentReads(target.remote),
    target.loaded,
    chatId,
    deadline,
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate saved, resolver-produced selection refs before rebuilding a step. */
export function readConnectedChatWritePluginSelections(
  value: unknown,
): RemoteControlChatTabPluginSelections | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.collectionIds) ||
    !value.collectionIds.every((entry) => typeof entry === 'string') ||
    !Array.isArray(value.skillRefs) ||
    !Array.isArray(value.pluginRefs) ||
    !Array.isArray(value.mcpServerRefs)
  ) {
    return null;
  }
  const skillRefs: RemoteControlChatTabPluginSelections['skillRefs'] = [];
  for (const entry of value.skillRefs) {
    if (
      !isRecord(entry) ||
      typeof entry.sourceId !== 'string' ||
      typeof entry.skillName !== 'string'
    ) {
      return null;
    }
    skillRefs.push({ sourceId: entry.sourceId, skillName: entry.skillName });
  }
  const pluginRefs: RemoteControlChatTabPluginSelections['pluginRefs'] = [];
  for (const entry of value.pluginRefs) {
    if (
      !isRecord(entry) ||
      typeof entry.marketplaceId !== 'string' ||
      typeof entry.pluginName !== 'string'
    ) {
      return null;
    }
    pluginRefs.push({
      marketplaceId: entry.marketplaceId,
      pluginName: entry.pluginName,
    });
  }
  const mcpServerRefs: NonNullable<
    RemoteControlChatTabPluginSelections['mcpServerRefs']
  > = [];
  for (const entry of value.mcpServerRefs) {
    if (
      !isRecord(entry) ||
      typeof entry.serverId !== 'string' ||
      typeof entry.configId !== 'string'
    ) {
      return null;
    }
    mcpServerRefs.push({ serverId: entry.serverId, configId: entry.configId });
  }
  const collectionIds: string[] = [];
  for (const entry of value.collectionIds) {
    if (typeof entry !== 'string') return null;
    collectionIds.push(entry);
  }
  return { collectionIds, skillRefs, pluginRefs, mcpServerRefs };
}

export type ConnectedChatWritePreparation = {
  projectId: string;
  stepKey: string;
  type: string;
  target: Record<string, string>;
};

export type ConnectedChatWriteCommandEnvelope = {
  projectId: string;
  stepKey: string;
  type: RemoteControlCommandType;
  target: Record<string, string>;
  payload: Record<string, unknown>;
  /** Only minted/live-derived values needed to rebuild payloads on resume. */
  derived?: Record<string, unknown>;
};

export type ConnectedChatWriteCommandEnvelopeSnapshot = {
  projectId: string;
  stepKey: string;
  snapshot: ConnectedCommandEnvelopeSnapshot & {
    target: Record<string, string>;
  };
  derived: Record<string, unknown>;
};

export type ConnectedChatWriteCommandPlan = {
  version: 1;
  projectId: string;
  envelopes: Record<string, ConnectedChatWriteCommandEnvelopeSnapshot>;
  metadata: Record<string, unknown>;
};

export type ConnectedChatWriteCommandPlanRead =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'saved'; plan: ConnectedChatWriteCommandPlan };

export type ConnectedChatWriteStepProgress =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | {
      kind: 'saved';
      status: 'prepared' | 'submitted' | 'pending' | 'completed' | 'failed';
      delivered: boolean;
    };

type StoredConnectedChatWriteProgress = {
  version: 1;
  preparation?: ConnectedChatWritePreparation;
  commandPlan?: ConnectedChatWriteCommandPlan;
};

function readStringRecord(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') return null;
    result[key] = entry;
  }
  return result;
}

function readWritePreparation(
  value: unknown,
): ConnectedChatWritePreparation | null {
  if (
    !isRecord(value) ||
    typeof value.projectId !== 'string' ||
    value.projectId.length === 0 ||
    typeof value.stepKey !== 'string' ||
    value.stepKey.length === 0 ||
    typeof value.type !== 'string' ||
    value.type.length === 0
  ) {
    return null;
  }
  const target = readStringRecord(value.target);
  return target === null
    ? null
    : {
        projectId: value.projectId,
        stepKey: value.stepKey,
        // Either prefix spelling reads as the writer's literal (CAN-7297);
        // an unrecognized value passes through so the caller still rejects it.
        type: parseRemoteControlCommandType(value.type) ?? value.type,
        target,
      };
}

function readCommandEnvelope(
  value: unknown,
): ConnectedChatWriteCommandEnvelopeSnapshot | null {
  if (
    !isRecord(value) ||
    typeof value.projectId !== 'string' ||
    value.projectId.length === 0 ||
    typeof value.stepKey !== 'string' ||
    value.stepKey.length === 0
  ) {
    return null;
  }
  const rawSnapshot = value.snapshot;
  if (!isRecord(rawSnapshot)) {
    return null;
  }
  // Either prefix spelling reads as the writer's literal (CAN-7297).
  const type = parseRemoteControlCommandType(rawSnapshot.type);
  const target = readStringRecord(rawSnapshot.target);
  const digest = rawSnapshot.payloadSha256;
  const derived =
    value.derived === undefined
      ? {}
      : isRecord(value.derived)
        ? value.derived
        : null;
  if (
    type === null ||
    target === null ||
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(digest) ||
    derived === null
  ) {
    return null;
  }
  return {
    projectId: value.projectId,
    stepKey: value.stepKey,
    snapshot: { type, target, payloadSha256: digest },
    derived,
  };
}

function readCommandPlan(value: unknown): ConnectedChatWriteCommandPlan | null {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.projectId !== 'string' ||
    value.projectId.length === 0 ||
    !isRecord(value.envelopes) ||
    !isRecord(value.metadata)
  ) {
    return null;
  }
  const envelopes: Record<string, ConnectedChatWriteCommandEnvelopeSnapshot> =
    {};
  for (const [stepKey, entry] of Object.entries(value.envelopes)) {
    const envelope = readCommandEnvelope(entry);
    if (
      envelope === null ||
      envelope.stepKey !== stepKey ||
      envelope.projectId !== value.projectId
    ) {
      return null;
    }
    envelopes[stepKey] = envelope;
  }
  return {
    version: 1,
    projectId: value.projectId,
    envelopes,
    metadata: value.metadata,
  };
}

export async function readConnectedChatWriteCommandPlan(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  claimToken: string,
): Promise<ConnectedChatWriteCommandPlanRead> {
  const progress = await readCloudWriteReceiptProgress(context, {
    toolName: operation,
    operationKey,
    claimToken,
  });
  if (progress === null) return { kind: 'missing' };
  if (!isRecord(progress)) return { kind: 'invalid' };
  if (progress.connectedChatWrite === undefined) return { kind: 'missing' };
  if (!isRecord(progress.connectedChatWrite)) return { kind: 'invalid' };
  const connected = progress.connectedChatWrite;
  if (connected.commandPlan === undefined) return { kind: 'missing' };
  const plan = readCommandPlan(connected.commandPlan);
  return plan === null ? { kind: 'invalid' } : { kind: 'saved', plan };
}

/**
 * Persist an input-bound hash, target IDs and explicit live-derived values
 * before dispatch. Caller text/settings are rebuilt from validated input and
 * never copied into receipt progress.
 */
export async function writeConnectedChatWriteCommandPlan(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  claimToken: string,
  input: {
    projectId: string;
    envelopes: readonly ConnectedChatWriteCommandEnvelope[];
    metadata: Record<string, unknown>;
  },
): Promise<ConnectedChatWriteCommandPlan | null> {
  const current = await readCloudWriteReceiptProgress(context, {
    toolName: operation,
    operationKey,
    claimToken,
  });
  const root = isRecord(current) ? current : {};
  const existing = isRecord(root.connectedChatWrite)
    ? root.connectedChatWrite
    : {};
  const existingPlan =
    existing.commandPlan === undefined
      ? null
      : readCommandPlan(existing.commandPlan);
  if (existing.commandPlan !== undefined && existingPlan === null) return null;
  if (existingPlan !== null && existingPlan.projectId !== input.projectId) {
    return null;
  }

  const envelopes: Record<string, ConnectedChatWriteCommandEnvelopeSnapshot> = {
    ...(existingPlan?.envelopes ?? {}),
  };
  const stepProgress = isRecord(root.steps) ? root.steps : {};
  for (const envelope of input.envelopes) {
    if (
      envelope.projectId !== input.projectId ||
      envelope.stepKey.length === 0
    ) {
      return null;
    }
    const candidate = {
      type: envelope.type,
      target: envelope.target,
      payload: envelope.payload,
    };
    const savedEnvelope = envelopes[envelope.stepKey];
    if (savedEnvelope !== undefined) {
      if (!verifyConnectedCommandEnvelope(savedEnvelope.snapshot, candidate)) {
        throw new ConnectedCommandEnvelopeConflictError();
      }
      continue;
    }
    if (savedEnvelope === undefined) {
      // A saved command ledger without its exact envelope cannot be safely
      // reconstructed from refreshed host state, even if it is still marked
      // prepared. Fail closed rather than binding that command ID to new data.
      if (stepProgress[envelope.stepKey] !== undefined) return null;
      const snapshot = encodeConnectedCommandEnvelope(candidate);
      const target = readStringRecord(snapshot.target);
      if (target === null) return null;
      envelopes[envelope.stepKey] = {
        projectId: envelope.projectId,
        stepKey: envelope.stepKey,
        snapshot: { ...snapshot, target },
        derived: envelope.derived ?? {},
      };
    }
  }
  const plan: ConnectedChatWriteCommandPlan = existingPlan ?? {
    version: 1,
    projectId: input.projectId,
    envelopes,
    metadata: input.metadata,
  };
  if (existingPlan !== null && input.envelopes.length > 0) {
    for (const envelope of input.envelopes) {
      if (existingPlan.envelopes[envelope.stepKey] !== undefined) continue;
      const savedEnvelope = envelopes[envelope.stepKey];
      if (savedEnvelope === undefined) return null;
      plan.envelopes[envelope.stepKey] = savedEnvelope;
    }
  }
  await writeCloudWriteReceiptProgress(context, {
    toolName: operation,
    operationKey,
    claimToken,
    progress: {
      ...root,
      connectedChatWrite: {
        ...existing,
        version: 1,
        commandPlan: plan,
      } satisfies StoredConnectedChatWriteProgress,
    },
  });
  return plan;
}

export async function readConnectedChatWritePreparation(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  claimToken: string,
): Promise<ConnectedChatWritePreparation | null> {
  const progress = await readCloudWriteReceiptProgress(context, {
    toolName: operation,
    operationKey,
    claimToken,
  });
  if (!isRecord(progress) || !isRecord(progress.connectedChatWrite))
    return null;
  const saved = progress.connectedChatWrite;
  return saved.version === 1 ? readWritePreparation(saved.preparation) : null;
}

export async function readConnectedChatWriteStepProgress(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  claimToken: string,
  stepKey: string,
): Promise<ConnectedChatWriteStepProgress> {
  const progress = await readCloudWriteReceiptProgress(context, {
    toolName: operation,
    operationKey,
    claimToken,
  });
  if (progress === null) return { kind: 'missing' };
  if (!isRecord(progress)) return { kind: 'invalid' };
  if (progress.steps === undefined) return { kind: 'missing' };
  if (!isRecord(progress.steps)) return { kind: 'invalid' };
  const step = progress.steps[stepKey];
  if (step === undefined) return { kind: 'missing' };
  if (
    !isRecord(step) ||
    typeof step.delivered !== 'boolean' ||
    (step.status !== 'prepared' &&
      step.status !== 'submitted' &&
      step.status !== 'pending' &&
      step.status !== 'completed' &&
      step.status !== 'failed')
  ) {
    return { kind: 'invalid' };
  }
  return { kind: 'saved', status: step.status, delivered: step.delivered };
}

export async function writeConnectedChatWritePreparation(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  claimToken: string,
  preparation: ConnectedChatWritePreparation,
): Promise<void> {
  const current = await readCloudWriteReceiptProgress(context, {
    toolName: operation,
    operationKey,
    claimToken,
  });
  const root = isRecord(current) ? current : {};
  const existing = isRecord(root.connectedChatWrite)
    ? root.connectedChatWrite
    : {};
  const saved: StoredConnectedChatWriteProgress = {
    version: 1,
    preparation,
  };
  await writeCloudWriteReceiptProgress(context, {
    toolName: operation,
    operationKey,
    claimToken,
    progress: {
      ...root,
      connectedChatWrite: { ...existing, ...saved },
    },
  });
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

export function connectedQueueRows(
  loaded: LoadedConnectedChat,
): Record<string, unknown>[] {
  const rows = loaded.local.statusInputs.queuedMessages;
  return Array.isArray(rows) ? rows.filter(isRecord) : [];
}

export function connectedQueueRowById(
  loaded: LoadedConnectedChat,
  localMessageId: string,
): Record<string, unknown> | null {
  return (
    connectedQueueRows(loaded).find((row) => row.id === localMessageId) ?? null
  );
}

export function connectedQueueRowBySupersededMessage(
  loaded: LoadedConnectedChat,
  localMessageId: string,
): Record<string, unknown> | null {
  return (
    connectedQueueRows(loaded).find(
      (row) => row.supersedesUserMessageId === localMessageId,
    ) ?? null
  );
}

export function connectedQueueRowIsBeingEdited(
  loaded: LoadedConnectedChat,
  row: Record<string, unknown>,
): boolean {
  if (row.editLocked === true || row.state === 'editing') return true;
  const delivery = loaded.local.statusInputs.inputDelivery;
  if (!Array.isArray(delivery)) return false;
  return delivery.some(
    (entry) =>
      isRecord(entry) && entry.id === row.id && entry.state === 'editing',
  );
}

export async function resolveConnectedChatEntityLocalId(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  loaded: LoadedConnectedChat,
  entityKind: Extract<RemoteEntityKind, 'MESSAGE' | 'QUESTION' | 'TURN'>,
  externalId: string,
): Promise<string | null> {
  const identity = await resolveRemoteEntity(context, remote, {
    entityKind,
    externalId,
  });
  return identity !== null &&
    identity.parentNamespace === chatChildNamespace(loaded.local)
    ? identity.localId
    : null;
}

export async function mintConnectedChatEntityId(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  loaded: {
    local: Pick<
      LoadedConnectedChat['local'],
      'kind' | 'localWorkspaceId' | 'localWorktreeId' | 'localChatId'
    >;
  },
  entityKind: 'MESSAGE' | 'TURN' | 'QUESTION',
  localId: string,
): Promise<string | null> {
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind,
    parentNamespace: chatChildNamespace(loaded.local),
    localIds: [localId],
  });
  return ids.get(localId) ?? null;
}

export function connectedChatWriteReceiptId(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
): string {
  return connectedReceipt(context, { operation, operationKey }).receiptId;
}

export function connectedChatWriteUnknownError(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
): ToolError {
  const error = toolError(
    'host_outcome_unknown',
    'The chat operation outcome is not yet known. Retry with the same idempotency key.',
  );
  error.receiptId = connectedChatWriteReceiptId(
    context,
    operation,
    operationKey,
  );
  return error;
}

export function connectedChatWriteInProgressError(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  taskId: string,
): ToolError {
  const error = toolError('host_in_progress', undefined, {
    details: { task_id: taskId },
  });
  error.receiptId = connectedChatWriteReceiptId(
    context,
    operation,
    operationKey,
  );
  return error;
}

export function connectedChatWriteIdempotencyConflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different chat operation.',
  );
}

export function connectedChatCapabilityError(
  remote: ResolvedRemote,
  capability:
    | typeof REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN
    | typeof REMOTE_CONTROL_CAPABILITY_QUEUE_EDIT_LOCK_OWNERSHIP,
): ToolError | null {
  return remote.capabilities.includes(capability)
    ? null
    : toolError(
        'capability_missing',
        capability === REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN
          ? 'This host cannot stop one exact chat turn.'
          : 'This host does not support safe queued-message editing.',
      );
}

export async function claimConnectedChatWrite(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  argumentsValue: unknown,
) {
  return claimCloudWriteReceipt(context, {
    toolName: operation,
    operationKey,
    argumentsHash: cloudWriteArgumentsHash(argumentsValue),
  });
}

export async function completeConnectedChatWrite(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  claimToken: string,
  output: unknown,
): Promise<unknown> {
  return completeCloudWriteReceipt(context, {
    toolName: operation,
    operationKey,
    claimToken,
    result: output,
  });
}

export async function abandonConnectedChatWrite(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  claimToken: string,
): Promise<void> {
  await abandonCloudWriteReceipt(context, {
    toolName: operation,
    operationKey,
    claimToken,
  });
}

export async function releaseConnectedChatWriteClaim(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  claimToken: string,
): Promise<void> {
  await releaseRemoteWriteClaim(context, {
    toolName: operation,
    operationKey,
    claimToken,
  });
}

export async function connectedChatWriteStep(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: Omit<
    RemoteWriteCommandStepInput,
    'toolName' | 'operationKey' | 'claimToken'
  > & {
    operation: ConnectedChatWriteOperation;
    operationKey: string;
    claimToken: string;
  },
): Promise<ConnectedWriteStep> {
  const result = await runRemoteWriteCommandStep(context, remote, {
    toolName: input.operation,
    operationKey: input.operationKey,
    claimToken: input.claimToken,
    stepKey: input.stepKey,
    type: input.type,
    ...(input.target === undefined ? {} : { target: input.target }),
    payload: input.payload,
    ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
    ...(input.retryFailedAttempts === undefined
      ? {}
      : { retryFailedAttempts: input.retryFailedAttempts }),
    ...(input.reconcileOnly === undefined
      ? {}
      : { reconcileOnly: input.reconcileOnly }),
  });
  switch (result.kind) {
    case 'completed':
      return {
        kind: 'completed',
        response: result.response,
        commandId: result.commandId,
      };
    case 'pending':
      return {
        kind: 'pending',
        outcomeUnknown:
          ('outcomeUnknown' in result && result.outcomeUnknown === true) ||
          result.delivered === false ||
          result.sessionChanged === true,
      };
    case 'undelivered':
      return { kind: 'undelivered', response: result.response };
    case 'failed':
      return {
        kind: 'failed',
        response: result.response,
        delivered: result.delivered,
      };
  }
}

export async function reconcileConnectedChatWrite(
  context: ServerAuthorizedToolContext,
  operation: ConnectedChatWriteOperation,
  operationKey: string,
  argumentsHash: string,
): Promise<
  | { kind: 'missing' | 'pending' }
  | { kind: 'completed'; result: unknown }
  | { kind: 'conflict' }
> {
  const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: operation,
      operationKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (row === null) return { kind: 'missing' };
  if (row.argumentsHash !== argumentsHash) return { kind: 'conflict' };
  if (row.status !== 'COMPLETED') return { kind: 'pending' };
  return row.resultJson === null
    ? { kind: 'completed', result: undefined }
    : { kind: 'completed', result: row.resultJson };
}

export function connectedChatRefusal(value: unknown) {
  if (typeof value === 'string') {
    const fixedRefusal = Object.entries(CHAT_INPUT_REFUSALS).find(
      ([, fixedSummary]) => fixedSummary === value,
    );
    return fixedRefusal === undefined
      ? undefined
      : readChatInputRefusal({ code: fixedRefusal[0] });
  }
  if (isRecord(value)) {
    const refusal =
      readChatInputRefusal(value.refusal) ??
      readChatInputRefusal(value.steerRefusal) ??
      readChatInputRefusal(value.error);
    if (refusal !== undefined) return refusal;
    const summary =
      nonEmptyString(value.reason) ?? nonEmptyString(value.message);
    if (summary !== null) {
      const fixedRefusal = Object.entries(CHAT_INPUT_REFUSALS).find(
        ([, fixedSummary]) => fixedSummary === summary,
      );
      if (fixedRefusal !== undefined) {
        return readChatInputRefusal({ code: fixedRefusal[0] });
      }
    }
  }
  return readChatInputRefusal(value);
}

export type ConnectedQueueRefusal = ReturnType<typeof connectedChatRefusal>;
export type ConnectedChatReceipt = Receipt;
