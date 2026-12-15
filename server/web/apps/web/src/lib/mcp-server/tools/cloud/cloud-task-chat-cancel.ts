import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { loadOwnedConversation } from '@/lib/cloud/cloud-conversation-service';
import { interruptChatTurn } from '@/lib/cloud/cloud-service';
import {
  conversationTurnIdOf,
  type CloudCoreSessionDetail,
} from '@/lib/cloud/core-wire';
import {
  parseConversationHistoryPage,
  parseConversationSnapshot,
  type ConversationHistoryPage,
  type ConversationSnapshot,
  type ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import {
  hostTaskChatCancelResultSchema,
  type HostTaskChatCancelInput,
  type HostTaskChatCancelResult,
} from '../../host-wire/task-chat';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ManagedHostRoute } from '../../host-tool';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import { prisma } from '@/lib/prisma';
import { derivedCloudId, mapCloudReadError } from './common';
import { resolveCloudTaskChat } from './task-identities';
import { managedWriteReceipt } from './write-receipt';
import {
  authorizeManagedWriteProject,
  parseManagedWriteScope,
  readManagedWriteReceipt,
} from './lifecycle-write';
import { releaseRemoteWriteClaim } from '../remote/remote-write';

const TOOL_NAME = 'task_chat_cancel';
const TURN_NOT_FOUND = 'The requested chat turn was not found.';
const TURN_UNAVAILABLE = 'The chat turn status could not be loaded.';
const V2_REQUIRED = 'This chat does not support exact turn cancellation.';
const HISTORY_PAGE_LIMIT = 100;
const MAX_HISTORY_PAGES = 20;
const READ_DEADLINE_MS = 12_000;

type ResolvedChat = Extract<
  Awaited<ReturnType<typeof resolveCloudTaskChat>>,
  { ok: true }
>;

type BoundedRead<T> =
  | { readonly completed: true; readonly value: T }
  | {
      readonly completed: false;
    };

type ReadDeadline = {
  readonly controller: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
};

type TaskTurnLookup =
  | {
      readonly ok: true;
      readonly target: ResolvedChat;
      readonly session: CloudCoreSessionDetail;
      readonly turn: ConversationTurn;
      readonly currentSession: boolean;
    }
  | { readonly ok: false; readonly error: ToolError };

function startReadDeadline(): ReadDeadline {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_DEADLINE_MS);
  return { controller, timer };
}

function boundedRead<T>(
  read: () => Promise<T>,
  signal: AbortSignal,
): Promise<BoundedRead<T>> {
  if (signal.aborted) return Promise.resolve({ completed: false });

  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve({ completed: false });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let pending: Promise<T>;
    try {
      pending = read();
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      reject(error);
      return;
    }
    void pending.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ completed: true, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function historyCursorFor(
  page: ConversationSnapshot | ConversationHistoryPage,
): string | null {
  if (!page.hasMoreHistory) {
    if (page.historyCursor !== null) {
      throw new Error('The conversation history cursor is inconsistent.');
    }
    return null;
  }
  if (page.historyCursor === null || page.historyCursor.length === 0) {
    throw new Error('The conversation history cursor is missing.');
  }
  return page.historyCursor;
}

function findTargetTurn(
  turns: readonly ConversationTurn[],
  chatId: string,
  turnId: string,
): ConversationTurn | null {
  return (
    turns.find(
      (turn) => derivedCloudId('turn', chatId, turn.turnId) === turnId,
    ) ?? null
  );
}

function turnStatus(
  turn: ConversationTurn,
  session: CloudCoreSessionDetail,
): HostTaskChatCancelResult['turnStatus'] {
  switch (turn.status) {
    case 'QUEUED':
      return 'queued';
    case 'RUNNING':
      return session.status === 'WAITING_FOR_USER' &&
        typeof session.activeTurnId === 'string' &&
        conversationTurnIdOf(session.activeTurnId) === turn.turnId
        ? 'waiting_for_input'
        : 'running';
    case 'COMPLETED':
      return 'idle';
    case 'FAILED':
      return 'failed';
    case 'INTERRUPTED':
    case 'CANCELLED':
      return 'stopped';
  }
}

function failureFor(error: unknown): ToolError {
  if (
    error instanceof CoreApiError &&
    error.code === 'AGENT_CONVERSATION_PROTOCOL_MISMATCH'
  ) {
    return toolError('capability_missing', V2_REQUIRED);
  }
  try {
    return mapCloudReadError(error, {
      notFound: TURN_NOT_FOUND,
      unavailable: TURN_UNAVAILABLE,
    });
  } catch {
    return toolError('unavailable', TURN_UNAVAILABLE);
  }
}

function unavailable(): ToolError {
  return toolError('unavailable', TURN_UNAVAILABLE, { keyedMutation: true });
}

function outcomeUnknown(): ToolError {
  return toolError(
    'host_outcome_unknown',
    'The stop request may have been applied. Read the chat before retrying with the same key.',
  );
}

function canonicalArguments(input: HostTaskChatCancelInput): string {
  return cloudWriteArgumentsHash({
    taskId: input.taskId,
    chatId: input.chatId,
    turnId: input.turnId,
  });
}

function storedResult(
  result: unknown,
): ToolServiceOutcome<HostTaskChatCancelResult> {
  const parsed = hostTaskChatCancelResultSchema.safeParse(result);
  return parsed.success
    ? {
        ok: true,
        output: parsed.data,
        text: parsed.data.stopRequested
          ? 'Requested a stop for the specified chat turn.'
          : 'The specified chat turn is no longer active.',
      }
    : { ok: false, error: unavailable() };
}

type ReceiptInspection =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'pending';
      readonly scope: ReturnType<typeof parseManagedWriteScope>;
    }
  | {
      readonly kind: 'return';
      readonly outcome: ToolServiceOutcome<HostTaskChatCancelResult>;
    };

async function inspectReceipt(
  input: HostTaskChatCancelInput,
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
  if (row.argumentsHash !== canonicalArguments(input)) {
    return {
      kind: 'return',
      outcome: {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different chat turn.',
        ),
      },
    };
  }
  if (row.status === 'PENDING') {
    const scope = parseManagedWriteScope(row.resultJson, TOOL_NAME);
    if (
      scope === null ||
      scope.taskId !== input.taskId ||
      scope.chatId !== input.chatId
    ) {
      return { kind: 'pending', scope: null };
    }
    try {
      const authorized = await authorizeManagedWriteProject(
        context,
        scope.projectId,
      );
      return authorized.ok
        ? { kind: 'pending', scope }
        : { kind: 'return', outcome: authorized };
    } catch {
      return { kind: 'return', outcome: { ok: false, error: unavailable() } };
    }
  }
  const saved = storedResult(row.resultJson);
  if (!saved.ok) return { kind: 'return', outcome: saved };
  const projectId = saved.output.receipt.projectId;
  if (projectId === null) {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  try {
    const authorized = await authorizeManagedWriteProject(context, projectId);
    if (!authorized.ok) return { kind: 'return', outcome: authorized };
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  return { kind: 'return', outcome: saved };
}

async function authorizeStoredResult(
  result: unknown,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatCancelResult>> {
  const saved = storedResult(result);
  if (!saved.ok) return saved;
  const projectId = saved.output.receipt.projectId;
  if (projectId === null) return { ok: false, error: unavailable() };
  try {
    const authorized = await authorizeManagedWriteProject(context, projectId);
    return authorized.ok ? saved : authorized;
  } catch {
    return { ok: false, error: unavailable() };
  }
}

async function findTaskTurn(
  input: HostTaskChatCancelInput,
  target: ResolvedChat,
  signal: AbortSignal,
): Promise<TaskTurnLookup> {
  const chat = target.chat;
  const sessionRead = await boundedRead(
    () =>
      getCoreFacade().getAgentSession(chat.accountId, chat.coreAgentSessionId, {
        signal,
      }),
    signal,
  );
  if (!sessionRead.completed) return { ok: false, error: unavailable() };
  const session = sessionRead.value;
  if (session.id !== chat.coreAgentSessionId) {
    return { ok: false, error: unavailable() };
  }
  if (session.protocolVersion !== 2) {
    return {
      ok: false,
      error: toolError('capability_missing', V2_REQUIRED),
    };
  }

  const snapshotRead = await boundedRead(
    () => loadOwnedConversation(chat),
    signal,
  );
  if (!snapshotRead.completed) return { ok: false, error: unavailable() };

  const snapshot = parseConversationSnapshot(snapshotRead.value);
  if (snapshot.sessionId !== chat.coreAgentSessionId) {
    return { ok: false, error: unavailable() };
  }
  let turn = findTargetTurn(snapshot.turns, input.chatId, input.turnId);
  if (turn !== null) {
    return {
      ok: true,
      target,
      session,
      turn,
      currentSession: turn.historySegment === undefined,
    };
  }

  let cursor = historyCursorFor(snapshot);
  let pagesRead = 0;
  const seenCursors = new Set<string>();
  while (cursor !== null && pagesRead < MAX_HISTORY_PAGES) {
    if (signal.aborted) return { ok: false, error: unavailable() };
    if (seenCursors.has(cursor)) {
      throw new Error('The conversation history cursor repeated.');
    }
    seenCursors.add(cursor);

    const historyCursor = cursor;
    if (historyCursor === null) break;
    const pageRead = await boundedRead(
      () =>
        loadOwnedConversation(chat, {
          cursor: historyCursor,
          limit: HISTORY_PAGE_LIMIT,
        }),
      signal,
    );
    if (!pageRead.completed) return { ok: false, error: unavailable() };

    const page = parseConversationHistoryPage(pageRead.value);
    if (
      page.sessionId !== chat.coreAgentSessionId ||
      page.snapshotStateVersion !== snapshot.stateVersion
    ) {
      throw new Error('The conversation history changed while it was read.');
    }
    pagesRead += 1;
    turn = findTargetTurn(page.turns, input.chatId, input.turnId);
    if (turn !== null) {
      return {
        ok: true,
        target,
        session,
        turn,
        currentSession: turn.historySegment === undefined,
      };
    }
    cursor = historyCursorFor(page);
  }

  if (cursor !== null) return { ok: false, error: unavailable() };
  return {
    ok: false,
    error: toolError('not_found', TURN_NOT_FOUND),
  };
}

function cancelOutput(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
  target: ResolvedChat,
  turn: ConversationTurn,
  session: CloudCoreSessionDetail,
  stopRequested: boolean,
): HostTaskChatCancelResult {
  const messageId = derivedCloudId('message', input.chatId, turn.userMessageId);
  return {
    host: 'linux-managed',
    outcome: stopRequested ? 'stop_requested' : 'turn_not_active',
    stopRequested,
    turnStatus: turnStatus(turn, session),
    receipt: managedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
      projectId: target.workspace.externalId,
      taskId: input.taskId,
      chatId: input.chatId,
      messageId,
      turnId: input.turnId,
      status: stopRequested ? 'accepted' : 'completed',
    }),
  };
}

async function completeOutcome(
  context: ServerAuthorizedToolContext,
  input: HostTaskChatCancelInput,
  claimToken: string,
  output: HostTaskChatCancelResult,
): Promise<ToolServiceOutcome<HostTaskChatCancelResult>> {
  try {
    const saved = await completeCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      claimToken,
      result: output,
    });
    return storedResult(saved);
  } catch {
    return storedResult(output);
  }
}

async function resolveTarget(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
): Promise<Awaited<ReturnType<typeof resolveCloudTaskChat>>> {
  try {
    return await resolveCloudTaskChat(context, input, { mode: 'write' });
  } catch {
    return { ok: false, error: unavailable() };
  }
}

async function run(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatCancelResult>> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') return inspection.outcome;
  if (inspection.kind === 'pending' && inspection.scope === null) {
    return { ok: false, error: unavailable() };
  }
  let claimToken: string | undefined;
  let resumedClaim = false;
  try {
    const claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      argumentsHash: canonicalArguments(input),
    });
    if (claim.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different chat turn.',
        ),
      };
    }
    if (claim.kind === 'replay') {
      return await authorizeStoredResult(claim.result, context);
    }
    if (claim.kind === 'in_progress') {
      const latest =
        inspection.kind === 'pending'
          ? inspection
          : await inspectReceipt(input, context);
      if (latest.kind === 'return') return latest.outcome;
      if (latest.kind !== 'pending' || latest.scope === null) {
        return { ok: false, error: unavailable() };
      }
      return {
        ok: false,
        error: toolError(
          'host_in_progress',
          'This stop request is still being processed. Retry with the same key.',
          { details: { task_id: input.taskId } },
        ),
      };
    }
    claimToken = claim.claimToken;
    resumedClaim = claim.kind === 'resume';
    const releaseClaim = async () => {
      if (claimToken === undefined) return;
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      } else {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      }
    };
    if (resumedClaim) {
      let progress: unknown | null;
      try {
        progress = await readCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      } catch {
        await releaseClaim();
        return { ok: false, error: outcomeUnknown() };
      }
      const scope = parseManagedWriteScope(progress, TOOL_NAME);
      if (
        scope === null ||
        scope.taskId !== input.taskId ||
        scope.chatId !== input.chatId
      ) {
        await releaseClaim();
        return { ok: false, error: unavailable() };
      }
      const authorized = await authorizeManagedWriteProject(
        context,
        scope.projectId,
      );
      if (!authorized.ok) {
        await releaseClaim();
        return authorized;
      }
    }
    const targetResult = await resolveTarget(input, context);
    if (!targetResult.ok) {
      await releaseClaim();
      return resumedClaim
        ? { ok: false, error: outcomeUnknown() }
        : targetResult;
    }
    const target = targetResult;

    const deadline = startReadDeadline();
    try {
      let lookup: TaskTurnLookup;
      try {
        lookup = await findTaskTurn(input, target, deadline.controller.signal);
      } catch (error) {
        await releaseClaim();
        if (resumedClaim) return { ok: false, error: outcomeUnknown() };
        return { ok: false, error: failureFor(error) };
      }
      if (!lookup.ok) {
        if (resumedClaim) {
          await releaseClaim();
          return { ok: false, error: outcomeUnknown() };
        }
        await releaseClaim();
        return lookup;
      }

      if (!resumedClaim) {
        try {
          await writeCloudWriteReceiptProgress(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
            progress: {
              operation: TOOL_NAME,
              projectId: target.workspace.externalId,
              taskId: input.taskId,
              chatId: input.chatId,
            },
          });
        } catch {
          await releaseClaim();
          return { ok: false, error: unavailable() };
        }
      }

      const activeTurnId = lookup.session.activeTurnId;
      const currentTurnIsActive =
        lookup.currentSession &&
        lookup.turn.status === 'RUNNING' &&
        typeof activeTurnId === 'string' &&
        conversationTurnIdOf(activeTurnId) === lookup.turn.turnId;
      if (!currentTurnIsActive || typeof activeTurnId !== 'string') {
        return await completeOutcome(
          context,
          input,
          claimToken,
          cancelOutput(
            input,
            context,
            lookup.target,
            lookup.turn,
            lookup.session,
            false,
          ),
        );
      }

      let interrupted: Awaited<ReturnType<typeof interruptChatTurn>>;
      try {
        const stopRead = await boundedRead(
          () => interruptChatTurn(lookup.target.chat, activeTurnId),
          deadline.controller.signal,
        );
        if (!stopRead.completed) {
          return { ok: false, error: outcomeUnknown() };
        }
        interrupted = stopRead.value;
      } catch (error) {
        if (
          error instanceof CoreApiError &&
          error.status >= 400 &&
          error.status < 500
        ) {
          await releaseClaim();
          if (resumedClaim) {
            return { ok: false, error: outcomeUnknown() };
          }
          return {
            ok: false,
            error: toolError(
              'failed_precondition',
              'The specified chat turn is no longer active.',
            ),
          };
        }
        return { ok: false, error: outcomeUnknown() };
      }
      if (interrupted.turnId !== activeTurnId) {
        return { ok: false, error: outcomeUnknown() };
      }
      if (interrupted.outcome === 'interrupt_requested') {
        return await completeOutcome(
          context,
          input,
          claimToken,
          cancelOutput(
            input,
            context,
            lookup.target,
            lookup.turn,
            lookup.session,
            true,
          ),
        );
      }

      const refreshed = await findTaskTurn(
        input,
        lookup.target,
        deadline.controller.signal,
      );
      if (!refreshed.ok) {
        return { ok: false, error: outcomeUnknown() };
      }
      return await completeOutcome(
        context,
        input,
        claimToken,
        cancelOutput(
          input,
          context,
          refreshed.target,
          refreshed.turn,
          refreshed.session,
          false,
        ),
      );
    } finally {
      clearTimeout(deadline.timer);
    }
  } catch (error) {
    if (claimToken !== undefined) {
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      } else {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      }
    }
    return { ok: false, error: failureFor(error) };
  }
}

function storedResultOutput(
  result: unknown,
): ToolServiceOutcome<HostTaskChatCancelResult> {
  return storedResult(result);
}

export const managedTaskChatCancelRoute: ManagedHostRoute<
  HostTaskChatCancelInput,
  HostTaskChatCancelResult
> = {
  managed: run,
  managedPrepare: async (input, context) => {
    const inspection = await inspectReceipt(input, context);
    if (inspection.kind === 'return') {
      return inspection.outcome.ok
        ? {
            ok: true,
            resolvedTargets: [
              { resourceKind: 'task_chat', displayName: 'Chat' },
              { resourceKind: 'task_turn', displayName: 'the requested turn' },
            ],
          }
        : { ok: false, error: inspection.outcome.error };
    }
    if (inspection.kind === 'pending') {
      return inspection.scope === null
        ? { ok: false, error: unavailable() }
        : {
            ok: true,
            resolvedTargets: [
              { resourceKind: 'task_chat', displayName: 'Chat' },
              { resourceKind: 'task_turn', displayName: 'the requested turn' },
            ],
          };
    }
    const target = await resolveTarget(input, context);
    if (!target.ok) return target;
    const deadline = startReadDeadline();
    try {
      const lookup = await findTaskTurn(
        input,
        target,
        deadline.controller.signal,
      );
      if (!lookup.ok) return lookup;
      return {
        ok: true,
        resolvedTargets: [
          { resourceKind: 'task_chat', displayName: 'Chat' },
          { resourceKind: 'task_turn', displayName: 'the requested turn' },
        ],
      };
    } catch (error) {
      return { ok: false, error: failureFor(error) };
    } finally {
      clearTimeout(deadline.timer);
    }
  },
  managedReconcile: async (input, context) => {
    const inspection = await inspectReceipt(input, context);
    if (inspection.kind === 'return') {
      return inspection.outcome.ok
        ? toolSuccessResult(inspection.outcome.output, inspection.outcome.text)
        : toolErrorResult(inspection.outcome.error);
    }
    if (inspection.kind === 'pending') {
      return inspection.scope === null ? toolErrorResult(unavailable()) : null;
    }
    try {
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
        includeArchived: true,
      });
      if (!target.ok) return toolErrorResult(target.error);
      const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst(
        {
          where: {
            agentConnectionId: context.connection.id,
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
          },
          select: { argumentsHash: true, status: true, resultJson: true },
        },
      );
      if (row === null) return null;
      if (row.argumentsHash !== canonicalArguments(input)) {
        return toolErrorResult(
          toolError(
            'idempotency_conflict',
            'This idempotency key was used for a different chat turn.',
          ),
        );
      }
      if (row.status !== 'COMPLETED') return null;
      const saved = storedResultOutput(row.resultJson);
      return saved.ok
        ? toolSuccessResult(saved.output, saved.text)
        : toolErrorResult(saved.error);
    } catch {
      return toolErrorResult(unavailable());
    }
  },
};
