import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { untilCallAborted } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  CORE_TERMINAL_CLAUDE_NO_SESSION_KEY,
  type CoreTerminalClaudeChatFacts,
  type CoreTerminalClaudeInputOutcome,
  type CoreTerminalClaudeInputStatus,
  type CoreTerminalClaudeRetainedInput,
  type CoreTerminalClaudeRuntimeState,
} from '@canopy/protocol/canopy-core';
import { parseChatAgentSentInfo } from '@canopy/protocol/remote-control/shell/input-delivery';
import { app } from 'electron';
import {
  AgentSenderContextError,
  isAgentSenderContextError,
  parseAgentSenderProvenance,
  withAgentSenderAuthority,
} from '../agent-messaging/sender-context';
import {
  isWorkflowRunHeldNow,
  SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
  whenRollbackDisabledLoaded,
} from '../automations/schedule-fail-closed-hold';
import { chatKey, noteKey } from './claude-terminal-keys';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  noteTerminalIdle,
  terminalHoldsTyping,
  terminalMayBeWorking,
  terminalTypingMark,
  terminalUsedSince,
  wasTerminalInputSubmitted,
  type TerminalTypingMark,
} from '../remote-control/host/terminal-typing';
import {
  checkWatcherDeliveryIngress,
  WatcherDeliveryHeldError,
} from '../services/active-chat-input';
import { ChatSendCommitRefusedError } from '../services/chat-dispatch-authorization';
import { isUnreadSessionChatScope } from '../services/session-chat-scope-reads';
import { watcherDeliveryAuthorityGeneration } from '../services/watcher-delivery-authority';
import {
  isDaemonOutage,
  recordClaudeTerminalOutcome,
  type ClaudeTerminalChatTarget,
} from './daemon-claude-terminal-chat-record';

export { usesDaemonClaudeTerminalChat } from './daemon-claude-terminal-chat-record';

const REFUSAL =
  'The agent that sent this message can no longer reach this chat.';

const UNCHECKED =
  "The background service didn't answer, so this message wasn't sent.";

const CLEARED =
  "This message's text was cleared from the terminal before it was sent, so it wasn't sent.";

const TYPED =
  "The terminal may hold text someone typed, so this message wasn't sent. It can be sent after the next prompt there, or with Run now.";

const IN_USE = "The terminal was being used, so this message wasn't sent.";

const CHANGED = 'Chat access changed while this input was authorized.';

const ALREADY_SENT = 'The terminal already ran this message.';

function notWritten(
  kind: 'unavailable' | 'conflict' | 'resource_exhausted',
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    { kind, message, retry: { kind: 'same_request' } },
    cause,
  );
}

function terminalTaken(typed: boolean): CanopyOperationError {
  return typed
    ? notWritten('conflict', TYPED)
    : notWritten('resource_exhausted', IN_USE);
}

function alreadySent(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'already_exists',
    message: ALREADY_SENT,
    retry: { kind: 'never' },
  });
}

export type ClaudeTerminalChatFacts = CoreTerminalClaudeChatFacts & {
  readonly state?: CoreTerminalClaudeRuntimeState;
};

const NO_SESSION = CORE_TERMINAL_CLAUDE_NO_SESSION_KEY;

export async function readClaudeTerminalChatOnDaemon(
  target: ClaudeTerminalChatTarget,
  selection: {
    readonly inputId?: string;
    readonly includeRoots?: true;
    readonly includeHookPrompt?: true;
  } = {},
  signal?: AbortSignal,
): Promise<ClaudeTerminalChatFacts | undefined> {
  const { chat, state } = await recordClaudeTerminalOutcome(
    target,
    NO_SESSION,
    {
      kind: 'chat',
      ...selection,
    },
    signal,
  );
  return chat && { ...chat, ...(state && { state }) };
}

async function authorizeOnDaemon(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  step: CoreTerminalClaudeInputOutcome['step'],
  signal?: AbortSignal,
): Promise<CoreTerminalClaudeInputStatus> {
  const { input } = await recordClaudeTerminalOutcome(
    target,
    NO_SESSION,
    {
      kind: 'input',
      inputId,
      step,
    },
    signal,
  );
  if (!input) throw new Error('core-daemon gave no answer for this input.');
  return input;
}

function retainedRequest(
  { projectId, worktreeId, chatId }: ClaudeTerminalChatTarget,
  inputId: string,
  retained: CoreTerminalClaudeRetainedInput,
): ChatSendMessageRequest {
  const { agentSend } = retained;
  const agentSent = parseChatAgentSentInfo(agentSend?.agentSent);
  const provenance = parseAgentSenderProvenance(agentSend?.provenance);
  return {
    projectId,
    worktreeId,
    chatId,
    userMessageId: inputId,
    text: '',
    ...(retained.scheduleId !== undefined && {
      nativeAutomationScheduleId: retained.scheduleId,
    }),
    ...(agentSent && { agentSent }),
    ...(provenance && { agentSenderProvenance: provenance }),
    ...(agentSend && { hiddenContext: agentSend.hiddenContext }),
    ...(agentSend?.setup && { agentSendSetup: agentSend.setup }),
  };
}

const writtenAttempts = new Map<string, string>();
const MAX_WRITTEN_ATTEMPTS = 512;

function noteWrittenAttempt(key: string, attemptId: string): void {
  writtenAttempts.delete(key);
  writtenAttempts.set(key, attemptId);
  const oldest = writtenAttempts.keys().next().value;
  if (writtenAttempts.size > MAX_WRITTEN_ATTEMPTS && oldest !== undefined)
    writtenAttempts.delete(oldest);
}

const PICKUP_WAIT_MS = 2_000;
const PICKUP_RETRY_TIMEOUT_MS = 30_000;
const PICKUP_RETRY_FIRST_DELAY_MS = 1_000;
const PICKUP_RETRY_MAX_DELAY_MS = 60_000;

const pickupRetries = new Map<string, ReturnType<typeof setTimeout>>();
let quitting = false;
let watchesQuit = false;

function watchForQuit(): void {
  if (watchesQuit) return;
  watchesQuit = true;
  app.once('will-quit', () => {
    quitting = true;
    for (const timer of Array.from(pickupRetries.values())) clearTimeout(timer);
    pickupRetries.clear();
  });
}

function gaveNoAnswer(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    error instanceof CanopyOutcomeUnknownError ||
    isDaemonOutage(error)
  );
}

async function sendPickup(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  attemptId: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  const kind = 'pickedUp' as const;
  try {
    await authorizeOnDaemon(
      target,
      inputId,
      { kind, ...(attemptId !== undefined && { attemptId }) },
      signal,
    );
  } catch (error) {
    if (attemptId === undefined || !isInvalidArgument(error)) throw error;
    await authorizeOnDaemon(target, inputId, { kind }, signal);
  }
}

const isInvalidArgument = (error: unknown): boolean =>
  (error instanceof CanopyClientError ||
    error instanceof CanopyOperationError) &&
  error.payload.kind === 'invalid_argument';

async function recordLatePickup(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  attemptId: string,
  signal: AbortSignal,
): Promise<void> {
  const retained = (
    await readClaudeTerminalChatOnDaemon(target, { inputId }, signal)
  )?.input?.retained;
  if (
    !retained?.nativeAutomation ||
    retained.pickedUp ||
    retained.attempt.id !== attemptId
  )
    return;
  await sendPickup(target, inputId, attemptId, signal);
}

function retryPickup(
  { projectId, worktreeId, chatId }: ClaudeTerminalChatTarget,
  inputId: string,
  attemptId: string,
): void {
  const target = { projectId, worktreeId, chatId };
  const key = JSON.stringify([noteKey(target, inputId), attemptId]);
  if (quitting || pickupRetries.has(key)) return;
  watchForQuit();
  let delay = PICKUP_RETRY_FIRST_DELAY_MS;
  const next = (): void => {
    const timer = setTimeout(() => void attempt(), delay);
    timer.unref?.();
    pickupRetries.set(key, timer);
    delay = Math.min(delay * 2, PICKUP_RETRY_MAX_DELAY_MS);
  };
  const attempt = async (): Promise<void> => {
    const signal = AbortSignal.timeout(PICKUP_RETRY_TIMEOUT_MS);
    try {
      await untilCallAborted(
        recordLatePickup(target, inputId, attemptId, signal),
        signal,
      );
    } catch (error) {
      if (quitting) return;
      if (gaveNoAnswer(error, signal)) return next();
      logMainProcessWarn(
        '[claude-terminal] core-daemon refused a scheduled prompt pickup:',
        error,
      );
    }
    pickupRetries.delete(key);
  };
  next();
}

export function recordTerminalPickupLater(
  target: ClaudeTerminalChatTarget,
  inputId: string,
): void {
  const attemptId = writtenAttempts.get(noteKey(target, inputId));
  if (attemptId !== undefined) retryPickup(target, inputId, attemptId);
}

export async function recordTerminalPickupOnDaemon(
  target: ClaudeTerminalChatTarget,
  inputId: string,
): Promise<void> {
  const attemptId = writtenAttempts.get(noteKey(target, inputId));
  const signal = AbortSignal.timeout(PICKUP_WAIT_MS);
  try {
    await untilCallAborted(
      sendPickup(target, inputId, attemptId, signal),
      signal,
    );
  } catch (error) {
    if (attemptId === undefined || !gaveNoAnswer(error, signal)) throw error;
    logMainProcessWarn(
      '[claude-terminal] A scheduled prompt pickup is not recorded yet; it is tried again:',
      error,
    );
    retryPickup(target, inputId, attemptId);
  }
}

async function scheduleHoldCheck(
  request: ChatSendMessageRequest,
): Promise<(() => void) | undefined> {
  const sender = request.agentSenderProvenance?.sender;
  const pipeline = sender?.kind === 'pipeline' ? sender : undefined;
  const automationId =
    request.nativeAutomationScheduleId ??
    (pipeline && 'automationId' in pipeline
      ? pipeline.automationId
      : undefined);
  const pipelineId =
    pipeline && 'pipelineId' in pipeline ? pipeline.pipelineId : undefined;
  if (automationId === undefined && pipelineId === undefined) return undefined;
  await whenRollbackDisabledLoaded();
  return () => {
    if (
      isWorkflowRunHeldNow(
        pipelineId,
        automationId === undefined
          ? undefined
          : { kind: 'automation', automationId },
      )
    )
      throw new ChatSendCommitRefusedError(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
  };
}

const WITHDRAW_ATTEMPTS = 3;

async function withdraw(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  revision: number,
  reason: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    let current = revision;
    for (let attempt = 0; attempt < WITHDRAW_ATTEMPTS; attempt += 1) {
      signal.throwIfAborted();
      const status = await authorizeOnDaemon(
        target,
        inputId,
        {
          kind: 'withdraw',
          revision: current,
          reason: `agent_send:${reason}`,
        },
        signal,
      );
      if (status !== 'changed') return;
      const facts = await readClaudeTerminalChatOnDaemon(
        target,
        { inputId },
        signal,
      );
      if (!facts?.input?.retained) return;
      current = facts.input.retained.revision;
    }
    throw new Error('Its row kept changing.');
  } catch (error) {
    if (signal.aborted || isDaemonOutage(error)) throw error;
    logMainProcessWarn(
      '[claude-terminal] Could not withdraw a refused terminal input:',
      error,
    );
  }
}

const decidesNothing = (error: unknown): boolean =>
  isDaemonOutage(error) || isUnreadSessionChatScope(error);

interface AuthorizedInput {
  readonly watcherDeliveryId?: string;
  readonly stored: boolean;
}

const CHECK_ATTEMPTS = 3;

async function authorizeOnce(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  write: 'paste' | 'submit',
  signal: AbortSignal,
): Promise<AuthorizedInput> {
  let watcherDeliveryId: string | undefined;
  let refusedBefore = false;
  for (let attempt = 0; attempt < CHECK_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    const authority = watcherDeliveryAuthorityGeneration();
    const input = (
      await readClaudeTerminalChatOnDaemon(target, { inputId }, signal)
    )?.input;
    if (!input || input.status === 'withdrawn') throw new Error(REFUSAL);
    const { retained } = input;
    let holdCheck: (() => void) | undefined;
    if (retained) {
      if (retained.pickedUp || wasTerminalInputSubmitted(target, inputId))
        throw alreadySent();
      const request = retainedRequest(target, inputId, retained);
      holdCheck = await scheduleHoldCheck(request);
      try {
        await withAgentSenderAuthority(request, () => undefined);
      } catch (error) {
        if (decidesNothing(error)) throw error;
        if (!refusedBefore) {
          refusedBefore = true;
          continue;
        }
        const code = isAgentSenderContextError(error)
          ? error.code
          : 'owner_context_unavailable';
        await withdraw(target, inputId, retained.revision, code, signal);
        throw new AgentSenderContextError(code, REFUSAL);
      }
    }
    watcherDeliveryId =
      write === 'submit'
        ? undefined
        : (input.watcherDeliveryId ??
          (inputId.startsWith('watcher-')
            ? inputId.slice('watcher-'.length)
            : undefined));
    if (watcherDeliveryId) {
      const access = await checkWatcherDeliveryIngress({
        ...target,
        watcherDeliveryId,
        watcherFired: true,
      });
      if (!access.allowed) throw new WatcherDeliveryHeldError(access.reason);
    }
    const status = await authorizeOnDaemon(
      target,
      inputId,
      {
        kind: 'confirm',
        ...(retained && { revision: retained.revision }),
      },
      signal,
    );
    if (status === 'withdrawn') throw new Error(REFUSAL);
    if (
      status !== 'allowed' ||
      watcherDeliveryAuthorityGeneration() !== authority
    )
      continue;
    try {
      holdCheck?.();
    } catch (error) {
      if (retained)
        await withdraw(
          target,
          inputId,
          retained.revision,
          'commit_refused',
          signal,
        );
      throw error;
    }
    if (retained)
      noteWrittenAttempt(noteKey(target, inputId), retained.attempt.id);
    return { watcherDeliveryId, stored: retained !== undefined };
  }
  if (watcherDeliveryId)
    throw new WatcherDeliveryHeldError('runtime_unavailable');
  throw notWritten('resource_exhausted', CHANGED);
}

export const TERMINAL_WRITE_WAIT_MS = 5_000;
export const TERMINAL_WRITE_MAX_WAIT_MS = 30_000;
const OUTAGE_RETRY_FIRST_DELAY_MS = 250;
const OUTAGE_RETRY_MAX_DELAY_MS = 2_000;

async function authorizeThroughOutage(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  write: 'paste' | 'submit',
  waitMs: number,
  signal: AbortSignal,
): Promise<AuthorizedInput> {
  const deadline = Date.now() + waitMs;
  let delay = OUTAGE_RETRY_FIRST_DELAY_MS;
  for (;;) {
    try {
      return await authorizeOnce(target, inputId, write, signal);
    } catch (error) {
      if (signal.aborted || !decidesNothing(error)) throw error;
      if (Date.now() + delay > deadline)
        throw notWritten('unavailable', UNCHECKED, error);
    }
    const wait = delay;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, wait);
    });
    delay = Math.min(delay * 2, OUTAGE_RETRY_MAX_DELAY_MS);
  }
}

async function authorizeWithinLimit(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  write: 'paste' | 'submit',
  waitMs: number,
  onCut: () => void,
): Promise<AuthorizedInput> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), waitMs);
  try {
    return await untilCallAborted(
      authorizeThroughOutage(target, inputId, write, waitMs, limit.signal),
      limit.signal,
    );
  } catch (error) {
    if (!limit.signal.aborted) throw error;
    onCut();
    throw notWritten('unavailable', UNCHECKED, error);
  } finally {
    clearTimeout(timer);
  }
}

interface InputNote {
  readonly state: 'clearing' | 'pasted' | 'unstored' | 'refused';
  readonly mark: TerminalTypingMark;
  readonly waitMs: number;
}

const notes = new Map<string, InputNote>();
const MAX_NOTES = 512;

function setNote(key: string, note: InputNote | null): void {
  notes.delete(key);
  if (note === null) return;
  notes.set(key, note);
  const oldest = notes.keys().next().value;
  if (notes.size > MAX_NOTES && oldest !== undefined) notes.delete(oldest);
}

const writers = new Map<string, { key: string; until: number }>();

const writerHoldMs = (waitMs: number): number => 2 * waitMs;
const WRITER_UNDO_MS = 1_000;

function heldByAnother(target: ClaudeTerminalChatTarget, key: string): boolean {
  const writer = writers.get(chatKey(target));
  return (
    writer !== undefined && writer.key !== key && writer.until > Date.now()
  );
}

function holdTerminal(
  target: ClaudeTerminalChatTarget,
  key: string,
  forMs: number,
): void {
  if (heldByAnother(target, key)) throw terminalTaken(false);
  const terminal = chatKey(target);
  writers.delete(terminal);
  writers.set(terminal, { key, until: Date.now() + forMs });
  const oldest = writers.keys().next().value;
  if (writers.size > MAX_NOTES && oldest !== undefined) writers.delete(oldest);
}

function wroteLast(target: ClaudeTerminalChatTarget, key: string): boolean {
  const terminal = chatKey(target);
  return writers.get(terminal)?.key === key;
}

export function authorizeTerminalClearOnDaemon(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  keys: 'clear' | 'guarded' | 'forced' | 'undo',
): void {
  const key = noteKey(target, inputId);
  const forced = keys === 'forced';
  if (forced) allowReplacingText(key);
  const note = notes.get(key);
  if (keys === 'undo') {
    if (
      note?.state !== 'refused' ||
      terminalUsedSince(target, note.mark) ||
      !wroteLast(target, key)
    )
      throw notWritten('conflict', TYPED);
    return;
  }
  if (note && wasTerminalInputSubmitted(target, inputId)) throw alreadySent();
  const mark = note?.mark ?? (keys === 'guarded' ? 0 : terminalTypingMark());
  const waitMs = note?.waitMs ?? TERMINAL_WRITE_WAIT_MS;
  try {
    if (terminalHoldsTyping(target, mark)) throw terminalTaken(true);
    if (!forced && terminalMayBeWorking(target)) throw terminalTaken(false);
    holdTerminal(target, key, writerHoldMs(waitMs));
  } catch (error) {
    setNote(key, { state: 'refused', mark, waitMs });
    throw error;
  }
  if (forced) noteTerminalIdle(target);
  if (
    keys === 'guarded' ||
    note?.state === 'refused' ||
    note?.state === 'clearing'
  )
    setNote(key, { state: 'clearing', mark: terminalTypingMark(), waitMs });
}

function allowReplacingText(key: string): void {
  setNote(key, {
    state: 'refused',
    mark: terminalTypingMark(),
    waitMs: notes.get(key)?.waitMs ?? TERMINAL_WRITE_WAIT_MS,
  });
}

export function allowTerminalClearOnDaemon(
  target: ClaudeTerminalChatTarget,
  inputId: string,
): void {
  const key = noteKey(target, inputId);
  allowReplacingText(key);
  if (!heldByAnother(target, key)) noteTerminalIdle(target);
}

export async function authorizeTerminalInputOnDaemon(
  target: ClaudeTerminalChatTarget,
  inputId: string,
  write: 'paste' | 'submit',
): Promise<string | undefined> {
  const key = noteKey(target, inputId);
  const note = notes.get(key);
  const enter = write === 'submit';
  if (enter && note?.state === 'unstored') {
    setNote(key, null);
    if (!wroteLast(target, key))
      throw notWritten('resource_exhausted', CLEARED);
    holdTerminal(target, key, 0);
    return undefined;
  }
  if (enter && note?.state === 'refused')
    throw notWritten('resource_exhausted', CLEARED);
  if (
    !enter &&
    note?.state === 'refused' &&
    terminalHoldsTyping(target, note.mark)
  )
    throw terminalTaken(true);
  const waitMs = note?.waitMs ?? TERMINAL_WRITE_WAIT_MS;
  if (enter && note && !wroteLast(target, key)) {
    setNote(key, { state: 'refused', mark: note.mark, waitMs });
    throw notWritten('resource_exhausted', CLEARED);
  }
  const mark =
    note?.state === (enter ? 'pasted' : 'clearing')
      ? note.mark
      : terminalTypingMark();
  let nextWaitMs = waitMs;
  try {
    holdTerminal(target, key, writerHoldMs(waitMs));
    const { watcherDeliveryId, stored } = await authorizeWithinLimit(
      target,
      inputId,
      write,
      waitMs,
      () => {
        nextWaitMs = Math.min(waitMs * 2, TERMINAL_WRITE_MAX_WAIT_MS);
      },
    );
    if (stored && wasTerminalInputSubmitted(target, inputId))
      throw alreadySent();
    if (terminalUsedSince(target, mark))
      throw terminalTaken(terminalHoldsTyping(target, mark));
    setNote(
      key,
      enter ? null : { state: stored ? 'pasted' : 'unstored', mark, waitMs },
    );
    holdTerminal(target, key, enter ? 0 : writerHoldMs(waitMs));
    return watcherDeliveryId;
  } catch (error) {
    setNote(key, { state: 'refused', mark, waitMs: nextWaitMs });
    if (wroteLast(target, key))
      holdTerminal(target, key, enter ? WRITER_UNDO_MS : 0);
    throw error;
  }
}

export function refuseTerminalInputOnDaemon(
  target: ClaudeTerminalChatTarget,
  inputId: string,
): void {
  const key = noteKey(target, inputId);
  const note = notes.get(key);
  setNote(key, {
    state: 'refused',
    mark: note?.mark ?? terminalTypingMark(),
    waitMs: note?.waitMs ?? TERMINAL_WRITE_WAIT_MS,
  });
  if (wroteLast(target, key)) holdTerminal(target, key, WRITER_UNDO_MS);
}

export async function recordChatStartedOnDaemon(
  target: ClaudeTerminalChatTarget,
  firedAt: string,
): Promise<void> {
  await recordClaudeTerminalOutcome(target, NO_SESSION, {
    kind: 'chatStarted',
    firedAt,
  });
}
