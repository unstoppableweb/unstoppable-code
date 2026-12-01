import { createHash } from 'node:crypto';
import { type ChatSettings } from '@canopy/protocol/portable-tasks';
import type {
  AgentProject,
  RemoteControlAgentReadService,
} from '@/lib/mcp-server/remotes/reads';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import {
  parseRemoteControlCommandType,
  remoteControlCommandTypeSpellings,
  type RemoteControlCommandType,
} from '@canopy/protocol/remote-control/shell';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { selectedRemoteProjectIds, resolveProjectIdentity } from './projection';
import type { RemoteWriteCommandResult } from './remote-write';
import {
  releaseRemoteWriteClaim,
  runRemoteWriteCommandStep,
  type RemoteWriteCommandStepInput,
} from './remote-write';
import {
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import { remoteAgentReads } from './target';

export const CONNECTED_WRITE_DEADLINE_MS = 25_000;
export const TASK_CREATE_CHAT_FAILURE_MESSAGE =
  'The task was created, but its first message could not be delivered. Call task_chat_create on this task to add a chat.';
export const TASK_CREATE_SETUP_FAILURE_MESSAGE =
  'Task setup failed, and the host removed the task.';
export const TASK_CREATE_TITLE_FAILURE_MESSAGE =
  'The task was created, but its title could not be set.';

export type StoredCreateFailure = {
  kind: 'connected_task_create_failure';
  reason: 'first_message_not_delivered' | 'setup_failed' | 'title_not_set';
  taskId: string;
};

export type ConnectedProjectTarget = {
  localWorkspaceId: string;
  project: AgentProject;
};

export type ConnectedCommandEnvelopeSnapshot = {
  type: RemoteControlCommandType;
  target?: unknown;
  payloadSha256: string;
};

type SavedConnectedCommandEnvelopes = {
  version: 1;
  steps: Record<string, ConnectedCommandEnvelopeSnapshot>;
};

type ConnectedCommandCandidate = Pick<
  RemoteWriteCommandStepInput,
  'type' | 'target' | 'payload'
>;

/** Raised before dispatch when a resumed candidate differs from its snapshot. */
export class ConnectedCommandEnvelopeConflictError extends Error {
  constructor() {
    super('The saved connected command does not match this request.');
    this.name = 'ConnectedCommandEnvelopeConflictError';
  }
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (isRecord(value)) {
    const fields = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${fields.join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new TypeError('Connected command payload is not JSON serializable.');
  }
  return encoded;
}

function connectedCommandEnvelopeDigest(
  candidate: ConnectedCommandCandidate,
  typeSpelling: string,
): string {
  const envelope = {
    type: typeSpelling,
    ...(candidate.target === undefined ? {} : { target: candidate.target }),
    payload: candidate.payload,
  };
  return createHash('sha256')
    .update(canonicalJson(envelope), 'utf8')
    .digest('hex');
}

/** Encode without retaining any payload fields, including caller-provided text. */
export function encodeConnectedCommandEnvelope(
  candidate: ConnectedCommandCandidate,
): ConnectedCommandEnvelopeSnapshot {
  return {
    type: candidate.type,
    ...(candidate.target === undefined ? {} : { target: candidate.target }),
    payloadSha256: connectedCommandEnvelopeDigest(candidate, candidate.type),
  };
}

/**
 * Rebuild from validated input and saved IDs, then verify the complete digest.
 * The saved type is already normalized by its reader. Its digest covers the
 * type string, so while command types move from `portal.` to
 * `remote_control.` (CAN-7297) the digest may match under either spelling;
 * the target and payload must still match exactly.
 */
export function verifyConnectedCommandEnvelope(
  snapshot: ConnectedCommandEnvelopeSnapshot,
  candidate: ConnectedCommandCandidate,
): boolean {
  const snapshotHasTarget = Object.prototype.hasOwnProperty.call(
    snapshot,
    'target',
  );
  const candidateHasTarget = candidate.target !== undefined;
  return (
    parseRemoteControlCommandType(snapshot.type) === candidate.type &&
    snapshotHasTarget === candidateHasTarget &&
    (!snapshotHasTarget ||
      canonicalJson(snapshot.target) === canonicalJson(candidate.target)) &&
    remoteControlCommandTypeSpellings(candidate.type).some(
      (spelling) =>
        snapshot.payloadSha256 ===
        connectedCommandEnvelopeDigest(candidate, spelling),
    )
  );
}

function readConnectedCommandEnvelopes(
  progress: unknown,
): SavedConnectedCommandEnvelopes | null {
  if (!isRecord(progress)) return null;
  const saved = progress.connectedCommandEnvelopes;
  if (saved === undefined) return { version: 1, steps: {} };
  if (!isRecord(saved) || saved.version !== 1 || !isRecord(saved.steps)) {
    throw new ConnectedCommandEnvelopeConflictError();
  }
  const steps: Record<string, ConnectedCommandEnvelopeSnapshot> = {};
  for (const [stepKey, candidate] of Object.entries(saved.steps)) {
    if (
      !isRecord(candidate) ||
      typeof candidate.payloadSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(candidate.payloadSha256)
    ) {
      throw new ConnectedCommandEnvelopeConflictError();
    }
    // Either prefix spelling reads as the writer's literal (CAN-7297).
    const type = parseRemoteControlCommandType(candidate.type);
    if (type === null) {
      throw new ConnectedCommandEnvelopeConflictError();
    }
    steps[stepKey] = {
      type,
      ...(Object.prototype.hasOwnProperty.call(candidate, 'target')
        ? { target: candidate.target }
        : {}),
      payloadSha256: candidate.payloadSha256,
    };
  }
  return { version: 1, steps };
}

/** Persist and reuse the exact Portal command envelope before any submit. */
export async function runConnectedWriteCommandStep(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: RemoteWriteCommandStepInput,
): Promise<RemoteWriteCommandResult> {
  const current = await readCloudWriteReceiptProgress(context, {
    toolName: input.toolName,
    operationKey: input.operationKey,
    claimToken: input.claimToken,
  });
  const root = isRecord(current) ? { ...current } : {};
  const saved = readConnectedCommandEnvelopes(root) ?? {
    version: 1 as const,
    steps: {},
  };
  const existing = saved.steps[input.stepKey];
  const step = isRecord(root.steps) ? root.steps[input.stepKey] : undefined;
  if (step !== undefined && existing === undefined) {
    throw new ConnectedCommandEnvelopeConflictError();
  }
  if (
    step !== undefined &&
    (!isRecord(step) ||
      (parseRemoteControlCommandType(step.type) ?? step.type) !==
        existing?.type ||
      (step.status !== 'prepared' &&
        step.status !== 'submitted' &&
        step.status !== 'pending' &&
        step.status !== 'completed' &&
        step.status !== 'failed'))
  ) {
    throw new ConnectedCommandEnvelopeConflictError();
  }
  const candidate: ConnectedCommandCandidate = {
    type: input.type,
    ...(input.target === undefined ? {} : { target: input.target }),
    payload: input.payload,
  };
  if (
    existing !== undefined &&
    !verifyConnectedCommandEnvelope(existing, candidate)
  ) {
    throw new ConnectedCommandEnvelopeConflictError();
  }
  if (existing === undefined) {
    const next: SavedConnectedCommandEnvelopes = {
      version: 1,
      steps: {
        ...saved.steps,
        [input.stepKey]: encodeConnectedCommandEnvelope(candidate),
      },
    };
    await writeCloudWriteReceiptProgress(context, {
      toolName: input.toolName,
      operationKey: input.operationKey,
      claimToken: input.claimToken,
      progress: { ...root, connectedCommandEnvelopes: next },
    });
  }
  const stepInput = { ...input };
  delete stepInput.retryFailedAttempts;
  return runRemoteWriteCommandStep(context, remote, stepInput);
}

export async function loadConnectedProject(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  service: RemoteControlAgentReadService,
  projectId: string,
): Promise<
  { ok: true; value: ConnectedProjectTarget } | { ok: false; error: ToolError }
> {
  const localWorkspaceId = await resolveProjectIdentity(
    context,
    remote,
    projectId,
  );
  if (localWorkspaceId === null) {
    return {
      ok: false,
      error: toolError('not_found', 'The project could not be found.'),
    };
  }
  const selectedProjects = selectedRemoteProjectIds(context, remote);
  if (selectedProjects !== null && !selectedProjects.has(projectId)) {
    return {
      ok: false,
      error: toolError('not_found', 'The project could not be found.'),
    };
  }
  const read = await service.getProject({
    sessionId: remote.sessionId,
    localWorkspaceId,
  });
  if (!read.ok) return { ok: false, error: read.error };
  const project = read.value.project;
  if (project === null || project.localWorkspaceId !== localWorkspaceId) {
    return {
      ok: false,
      error: toolError('not_found', 'The project could not be found.'),
    };
  }
  return { ok: true, value: { localWorkspaceId, project } };
}

export async function readConnectedProject(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  projectId: string,
): ReturnType<typeof loadConnectedProject> {
  return loadConnectedProject(
    context,
    remote,
    remoteAgentReads(remote),
    projectId,
  );
}

/**
 * Whether a direct create carries a chat setting it cannot apply: only the
 * model, plan mode and plugins reach a new chat on a computer connected for
 * agents (plugins through `chat.create_tab`'s `pluginSelections`, CAN-7445).
 */
export function unsupportedSettings(
  settings: ChatSettings | undefined,
): boolean {
  if (settings === undefined) return false;
  return Object.keys(settings).some(
    (key) => key !== 'model' && key !== 'planMode' && key !== 'plugins',
  );
}

export function remoteStepFailureCode(
  result: RemoteWriteCommandResult,
): 'host_in_progress' | 'host_outcome_unknown' | 'unavailable' {
  if (
    result.kind === 'pending' &&
    result.delivered &&
    result.outcomeUnknown !== true &&
    result.sessionChanged !== true
  ) {
    return 'host_in_progress';
  }
  return result.kind === 'failed' ? 'unavailable' : 'host_outcome_unknown';
}

export function remoteStepFailure(
  result: RemoteWriteCommandResult,
  receiptId: string,
  taskId?: string,
): ToolError {
  const code = remoteStepFailureCode(result);
  const message =
    code === 'host_in_progress'
      ? 'The host is still working on this request. Try again with the same idempotency key.'
      : code === 'host_outcome_unknown'
        ? 'The host may have accepted this request. Try again with the same idempotency key.'
        : 'The host could not complete this request.';
  const error = toolError(code, message, {
    keyedMutation: true,
    ...(taskId === undefined ? {} : { details: { task_id: taskId } }),
  });
  error.receiptId = receiptId;
  return error;
}

export function toolFailure<T>(error: ToolError): ToolServiceOutcome<T> {
  return { ok: false, error };
}

export async function releasePendingClaim(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; operationKey: string; claimToken: string },
  result: RemoteWriteCommandResult,
): Promise<void> {
  if (result.kind !== 'pending') return;
  await releaseRemoteWriteClaim(context, input);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readString(
  value: Record<string, unknown>,
  key: string,
): string | null {
  return typeof value[key] === 'string' && value[key].length > 0
    ? value[key]
    : null;
}

/** Resolve the single Work Entry represented by a standalone-create response. */
export function workEntryLocalTaskId(
  response: Record<string, unknown>,
  expectedChatId: string,
): string | null {
  if (readString(response, 'chatId') !== expectedChatId) return null;
  return readString(response, 'workEntryId') ?? expectedChatId;
}

export function deliveryFromResult(
  result: Readonly<Record<string, unknown>>,
): 'started' | 'queued' {
  return result.delivery === 'queued' || result.queued === true
    ? 'queued'
    : 'started';
}

/**
 * A send's delivery. A direct send reports a turn only with the host's
 * delivery evidence; an older host's reply without it is not a started turn.
 */
export function sendDelivery(
  remote: ResolvedRemote,
  result: Readonly<Record<string, unknown>>,
): 'started' | 'queued' | undefined {
  if (result.delivery !== 'accepted' && result.delivery !== 'queued') {
    return undefined;
  }
  return deliveryFromResult(result);
}

/** Adds a known chat ID to a partial-failure error. */
export function withChatId(error: ToolError, chatId?: string): ToolError {
  return chatId === undefined
    ? error
    : { ...error, details: { ...error.details, chat_id: chatId } };
}

/** Decode durable task-create failures for immediate and replay responses. */
export function taskCreateStoredFailure(value: unknown): ToolError | null {
  if (
    !isRecord(value) ||
    value.kind !== 'connected_task_create_failure' ||
    typeof value.taskId !== 'string' ||
    !isCanonicalUuid(value.taskId)
  ) {
    return null;
  }
  if (value.reason === 'first_message_not_delivered') {
    return toolError('failed_precondition', TASK_CREATE_CHAT_FAILURE_MESSAGE, {
      details: { task_id: value.taskId },
    });
  }
  if (value.reason === 'setup_failed') {
    return toolError('failed_precondition', TASK_CREATE_SETUP_FAILURE_MESSAGE, {
      details: { task_id: value.taskId },
    });
  }
  if (value.reason === 'title_not_set') {
    return toolError('failed_precondition', TASK_CREATE_TITLE_FAILURE_MESSAGE, {
      details: { task_id: value.taskId },
    });
  }
  return null;
}
