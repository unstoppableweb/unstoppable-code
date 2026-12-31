import {
  cloudWriteArgumentsHash,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import { safeDisplayName } from '../../display-name';
import type { ConnectedHostRoute } from '../../host-tool';
import {
  hostTaskChatArchiveResultSchema,
  type HostTaskChatArchiveInput,
  type HostTaskChatArchiveResult,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  abandonConnectedChatWrite,
  claimConnectedChatWrite,
  completeConnectedChatWrite,
  connectedChatAddress,
  connectedChatOrganizationReconcile,
  connectedChatWriteIdempotencyConflict,
  connectedChatWriteInProgressError,
  connectedChatWriteStep,
  connectedChatWriteUnknownError,
  isRecord,
  reconcileConnectedChatWrite,
  releaseConnectedChatWriteClaim,
  resolveConnectedChatWriteTarget,
  type ConnectedChatWriteTarget,
} from './chat-write-support';
import { authorizeConnectedChatCollection } from './collection-authorization';
import type { LoadedConnectedChat } from './connected-loaders';
import { connectedReceipt } from './connected-receipt';
import { CONNECTED_WRITE_DEADLINE_MS } from './create-support';
import { DIRECT_STATUS, directReadError } from './direct-reads';
import { loadConnectedChat } from './projection';
import { resolveActiveRemoteForWrite } from './remote-write';
import { remoteAgentReads } from './target';

const OPERATION = 'task_chat_archive';
const STEP_KEY = 'archive_chat';
const SUCCESS_TEXT = 'Archived the chat.';

const MAIN_CHAT_REFUSAL = 'Use task_delete to close the task’s main chat.';
const ARCHIVE_REFUSED =
  "The computer didn't archive the chat. It may have work in progress. Wait for it to finish, or stop it, then try again.";
const ARCHIVE_NOT_APPLIED =
  "The computer didn't archive the chat. It may have work in progress. Wait for it to finish, or stop it, then try again with a new idempotency key.";
const CHAT_BUSY =
  'This chat has work in progress. Wait for it to finish, or stop it, then archive it.';

type ChatRunResult =
  | { ok: true; output: HostTaskChatArchiveResult; text: string }
  | { ok: false; error: ToolError };

function canonicalArguments(
  input: HostTaskChatArchiveInput,
  remote: ResolvedRemote,
) {
  return {
    remoteId: remote.remoteId,
    taskId: input.taskId,
    chatId: input.chatId,
  };
}

function refusalFor(loaded: LoadedConnectedChat): ToolError | null {
  if (loaded.local.kind !== 'worktree')
    return toolError('invalid_argument', MAIN_CHAT_REFUSAL);
  const status = loaded.chat.activity.status;
  if (status === 'active' || status === 'blocked' || loaded.queue.length > 0)
    return toolError('failed_precondition', CHAT_BUSY);
  return null;
}

function storedResult(value: unknown): HostTaskChatArchiveResult | null {
  const parsed = hostTaskChatArchiveResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function outputFor(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
  projectId: string,
): HostTaskChatArchiveResult | null {
  return storedResult({
    host: input.host,
    chatId: input.chatId,
    lifecycle: 'archived',
    receipt: connectedReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
      projectId,
      taskId: input.taskId,
      chatId: input.chatId,
      status: 'completed',
    }),
  });
}

function savedProjectId(progress: unknown): string | null {
  if (!isRecord(progress) || !isRecord(progress.connectedChatArchive))
    return null;
  const projectId = progress.connectedChatArchive.projectId;
  return typeof projectId === 'string' && projectId.length > 0
    ? projectId
    : null;
}

function stepWasSubmitted(progress: unknown): boolean {
  if (!isRecord(progress) || !isRecord(progress.directSteps)) return false;
  const step = progress.directSteps[STEP_KEY];
  return isRecord(step) && step.status === 'submitted';
}

function confirmationTargets(target: ConnectedChatWriteTarget) {
  return [
    {
      resourceKind: 'remote_task' as const,
      displayName: safeDisplayName(target.loaded.task.title),
    },
    {
      resourceKind: 'remote_task_chat' as const,
      displayName: safeDisplayName(target.loaded.chat.title),
    },
  ];
}

async function prepare(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const authorization = await authorizeConnectedChatCollection(
    input,
    context,
    remote,
  );
  if (!authorization.ok) return authorization;
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    input.idempotencyKey,
    cloudWriteArgumentsHash(canonicalArguments(input, remote)),
  );
  if (receipt.kind === 'conflict') {
    return { ok: false, error: connectedChatWriteIdempotencyConflict() };
  }
  if (receipt.kind === 'completed' || receipt.kind === 'pending') {
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'remote_task', displayName: 'Task' },
        { resourceKind: 'remote_task_chat', displayName: 'Chat' },
      ],
    };
  }
  const resolved = await resolveConnectedChatWriteTarget(
    context,
    remote,
    input,
  );
  if (!resolved.ok) return resolved;
  const refusal = refusalFor(resolved.target.loaded);
  if (refusal !== null) return { ok: false, error: refusal };
  return { ok: true, resolvedTargets: confirmationTargets(resolved.target) };
}

async function reconcile(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const organizationResult = connectedChatOrganizationReconcile(input);
  if (organizationResult !== null) return organizationResult;
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    input.idempotencyKey,
    cloudWriteArgumentsHash(canonicalArguments(input, remote)),
  );
  if (receipt.kind === 'conflict') {
    return toolErrorResult(connectedChatWriteIdempotencyConflict());
  }
  if (receipt.kind !== 'completed') return null;
  const output = storedResult(receipt.result);
  return output === null
    ? toolErrorResult(
        connectedChatWriteUnknownError(
          context,
          OPERATION,
          input.idempotencyKey,
        ),
      )
    : toolSuccessResult(output, SUCCESS_TEXT);
}

async function run(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ChatRunResult> {
  const operationKey = input.idempotencyKey;
  const unknownError = (): ToolError =>
    connectedChatWriteUnknownError(context, OPERATION, operationKey);
  const unknown = (): ChatRunResult => ({ ok: false, error: unknownError() });
  let claimToken: string | null = null;
  const release = async (error: ToolError): Promise<ChatRunResult> => {
    const token = claimToken;
    claimToken = null;
    if (token === null) return { ok: false, error };
    try {
      await releaseConnectedChatWriteClaim(
        context,
        OPERATION,
        operationKey,
        token,
      );
      return { ok: false, error };
    } catch {
      return unknown();
    }
  };
  const abandon = async (error: ToolError): Promise<ChatRunResult> => {
    const token = claimToken;
    claimToken = null;
    if (token === null) return { ok: false, error };
    try {
      await abandonConnectedChatWrite(context, OPERATION, operationKey, token);
      return { ok: false, error };
    } catch {
      return unknown();
    }
  };
  const complete = async (projectId: string): Promise<ChatRunResult> => {
    const token = claimToken;
    const output = outputFor(input, context, projectId);
    if (token === null || output === null) return release(unknownError());
    try {
      const stored = storedResult(
        await completeConnectedChatWrite(
          context,
          OPERATION,
          operationKey,
          token,
          output,
        ),
      );
      claimToken = null;
      return stored === null
        ? unknown()
        : { ok: true, output: stored, text: SUCCESS_TEXT };
    } catch {
      return release(unknownError());
    }
  };
  try {
    const authorization = await authorizeConnectedChatCollection(
      input,
      context,
      remote,
    );
    if (!authorization.ok) return authorization;
    const claim = await claimConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      canonicalArguments(input, remote),
    );
    if (claim.kind === 'conflict') {
      return { ok: false, error: connectedChatWriteIdempotencyConflict() };
    }
    if (claim.kind === 'replay') {
      const output = storedResult(claim.result);
      return output === null
        ? unknown()
        : { ok: true, output, text: SUCCESS_TEXT };
    }
    if (claim.kind === 'in_progress') {
      return {
        ok: false,
        error: connectedChatWriteInProgressError(
          context,
          OPERATION,
          operationKey,
          input.taskId,
        ),
      };
    }
    claimToken = claim.claimToken;
    const progress = await readCloudWriteReceiptProgress(context, {
      toolName: OPERATION,
      operationKey,
      claimToken: claim.claimToken,
    });

    if (stepWasSubmitted(progress)) {
      const projectId = savedProjectId(progress);
      if (projectId === null) return await release(unknownError());
      const active = resolveActiveRemoteForWrite(remote);
      if (!active.ok) return await release(active.error);
      const live = await loadConnectedChat(
        context,
        active.remote,
        remoteAgentReads(active.remote),
        input.taskId,
        input.chatId,
        true,
        new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS),
      );
      if (live.ok)
        return await release(
          toolError('failed_precondition', ARCHIVE_NOT_APPLIED),
        );
      if (live.error.code !== 'not_found') return await release(unknownError());
      return await complete(projectId);
    }

    const resolved = await resolveConnectedChatWriteTarget(
      context,
      remote,
      input,
    );
    if (!resolved.ok) {
      return claim.kind === 'new'
        ? await abandon(resolved.error)
        : await release(unknownError());
    }
    const target = resolved.target;
    const refusal = refusalFor(target.loaded);
    if (refusal !== null) {
      return claim.kind === 'new'
        ? await abandon(refusal)
        : await release(refusal);
    }
    const address = connectedChatAddress(target.loaded);
    if (address === null) {
      const error = toolError('not_found', 'The chat could not be found.');
      return claim.kind === 'new' ? await abandon(error) : await release(error);
    }
    const projectId = target.loaded.task.projectId;
    await writeCloudWriteReceiptProgress(context, {
      toolName: OPERATION,
      operationKey,
      claimToken: claim.claimToken,
      progress: {
        ...(isRecord(progress) ? progress : {}),
        connectedChatArchive: { projectId },
      },
    });
    const step = await connectedChatWriteStep(context, target.remote, {
      operation: OPERATION,
      operationKey,
      claimToken: claim.claimToken,
      stepKey: STEP_KEY,
      type: 'portal.chat.close_tab',
      target: address.target,
      payload: address.payload,
      deadline: new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS),
      retryFailedAttempts: true,
    });
    switch (step.kind) {
      case 'completed':
        return await complete(projectId);
      case 'pending':
        return await release(
          step.outcomeUnknown
            ? unknownError()
            : connectedChatWriteInProgressError(
                context,
                OPERATION,
                operationKey,
                input.taskId,
              ),
        );
      case 'undelivered':
        return await abandon(
          toolError(
            'unavailable',
            'The computer could not be reached to archive the chat. Try again.',
            { keyedMutation: true },
          ),
        );
      case 'failed': {
        if (step.delivered && step.response === null)
          return await release(directReadError(DIRECT_STATUS.hostOutdated));
        if (!step.delivered)
          return await abandon(
            toolError(
              'unavailable',
              'The computer could not be reached to archive the chat. Try again.',
              { keyedMutation: true },
            ),
          );
        const outcome = isRecord(step.response) ? step.response.outcome : null;
        return await abandon(
          outcome === 'not_found'
            ? toolError('not_found', 'The chat could not be found.')
            : toolError('failed_precondition', ARCHIVE_REFUSED),
        );
      }
    }
  } catch {
    return claimToken === null
      ? {
          ok: false,
          error: toolError('unavailable', 'The chat could not be archived.', {
            keyedMutation: true,
          }),
        }
      : release(unknownError());
  }
}

export const connectedTaskChatArchiveRoute: ConnectedHostRoute<
  HostTaskChatArchiveInput,
  HostTaskChatArchiveResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
  connectedAuthorizeCollection: authorizeConnectedChatCollection,
};
