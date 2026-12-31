import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import {
  WORKER_AGENT_TURN_FAILED_CODE,
  WORKER_AGENT_TURN_FAILED_MESSAGE,
  WORKER_AGENT_TURN_PAYLOAD_FORMAT,
  type OperationOrigin,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnLaunch,
  type WorkerAgentTurnOutcome,
  type WorkerAgentTurnRunResult,
  type WorkerAgentTurnWaitKind,
  type WorkerAgentTurnWaitResolution,
} from '@canopy/protocol/canopy-core';
import type {
  CoreChatTurnApproval,
  TurnEventSink,
} from '@canopy/core-runtime/node/agent/turns';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { readFilesystemScope } from '@canopy/core-runtime/node';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type UsageInitiationSource,
} from '@canopy/desktop-shared/types';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { stopChatTurnExactly } from '../canopy-runtime/chat-turn-stop';
import { getDaemonScopeResolver } from '../canopy-runtime/daemon-scope-resolver';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import {
  getChatTurnAuditStatus,
  isRootTerminalChatEventData,
  readCodexRootThreadId,
  readCodexRootTurnId,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { isRecord } from '../lib/type-guards';
import type { ServedTurnRecord } from './served-turn';
import { SERVED_TURN_SURFACES } from './served-turn-surfaces';
import {
  AgentRunClosedError,
  StagedAgentRun,
  discardStagedAgentRun,
} from './staged-agent-run';
import type { ChatTurnAdmittedRules } from './turn-approval-revision';
import { toPortableTurnLaunch, type ClaudeTurnRead } from './turn-launch';
import {
  SessionPolicyUnsettledError,
  forgetServedTurnRun,
  stageTurn,
  turnSessionAwaitsNewRoute,
  turnSessionPreparations,
  type TurnLaunchShadow,
} from './turn-worker-host';
import type { ServedRunRouteState } from './turn-route-registry';
import { beginServedTurnHandle } from './served-turn-handle';
import {
  isAppManagedRootId,
  resolveAppManagedTurnRoot,
} from './app-managed-turn-root';

export {
  ServedTurnFailedError,
  ServedTurnHostWorkError,
} from './served-turn-handle';

export class TurnWorkerUnavailableError extends Error {
  declare readonly cause?: unknown;

  constructor(options?: { cause?: unknown }) {
    super('The chat turn could not start on the local worker.');
    this.name = 'TurnWorkerUnavailableError';
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

export interface BeginChatTurnRunRequest {
  scope: { workspaceId: string; worktreeId: string; chatId: string };
  /** The turn's user message id. */
  turnId: string;
  /** `providerEventSequenceNamespace ?? 'initial'`. */
  eventNamespace: string;
  providerId: string;
  model: string | null;
  initiationSource: UsageInitiationSource | undefined;
  /**
   * 'host' (default): the caller settles the run. 'root-terminal': the run
   * settles itself after a frame it classified as the root terminal has been
   * committed, with chatTurnOutcomeOf(frame); a newer root-terminal run of the
   * same chat settles any older one: completed when it continues the same
   * turn, else cancelled.
   */
  settleOn?: 'host' | 'root-terminal';
  /**
   * The session options' `sdkSessionId`, as the event router seeds it: a
   * reused Codex thread emits no init, and without its root thread a child
   * thread's terminal would read as the root terminal.
   */
  codexRootThreadId?: string;
  /**
   * The session options the staged run serves, and the approval revision
   * they were read at (CAN-6995). When they cross exactly, the run carries a
   * portable launch and the worker checks it against the staged run; the
   * staged run is served either way.
   */
  launch?: ChatTurnLaunchInput;
}

export interface ChatTurnLaunchInput {
  /** Absent on staged sends. An unavailable read keeps the turn local. */
  claude?: ClaudeTurnRead;
  surface: WorkerAgentTurnLaunch['surface'];
  options: AgentSessionOptions;
  /** chatTurnApprovalRevision before the caller read the turn's approval. */
  approvalRevision: number;
  /** The canonical user message; null when it cannot cross yet. */
  prompt: string | null;
  /**
   * What the worker serves the turn with when its surface is served
   * (CAN-6995 S1b-2c): the host-class members as data, the route state the
   * session's lifecycle reads, and the host's transcript handler.
   */
  serving?: ServedTurnInput;
}

export interface ServedTurnInput {
  readonly record: ServedTurnRecord;
  readonly route: ServedRunRouteState;
  readonly transcript: ChatTurnEventHandler;
  /**
   * Writes the turn's accepted marker durably; the core calls it once, after
   * the provider has the prompt. Its dispatch retries a failed write.
   */
  readonly acceptedWriter: () => Promise<void>;
}

/**
 * A deferred-tools continuation's namespace, one per reload: the run it
 * continues stays live (the router suppressed its root terminal) until the
 * continuation begins, so a shared namespace would collide with it.
 */
export function deferredReloadEventNamespace(reloadRequestId: string): string {
  return `deferred-reload:${reloadRequestId}`;
}

export type ChatTurnEventHandler = (
  data: unknown,
  markPersistenceSettled?: () => void,
) => void | Promise<void>;

export interface ChatTurnRunHandle {
  readonly turnRunId: string;
  /** The worker serves the turn from its launch; the host runs no provider work. */
  readonly served: boolean;
  /** Aborted when the run is cancelled; checked before the provider send. */
  readonly signal: AbortSignal;
  execute<T>(fn: () => T | Promise<T>): Promise<T>;
  /**
   * Hands the prompt over: refuses, sending nothing, once the run is
   * cancelled or while {@link awaitsNewSession}.
   */
  executeSync<T>(fn: () => T): T;
  /**
   * A policy or AI gateway change reached the turn's session before its
   * prompt left (CAN-9961). Ask with no await between the answer and
   * `executeSync`, and prepare again while true.
   */
  awaitsNewSession(): boolean;
  /**
   * Acquires and sets up the session again under the changed policy; limited
   * per run, then rejects. A Stop meanwhile settles the run cancelled.
   */
  prepareAgain<T>(prepare: () => Promise<T>): Promise<T>;
  /** Wrap the dispatch's provider event handler; once per acquisition. */
  observe(
    handler: ChatTurnEventHandler,
  ): (data: unknown, markPersistenceSettled?: () => void) => Promise<void>;
  /** The provider accepted the prompt. Idempotent. */
  accepted(): void;
  /** The host settled the turn. First call wins. */
  settle(outcome: WorkerAgentTurnOutcome): void;
  /** The dispatch ended without settling: failed when `error` is given, else cancelled. No-op once accepted or settled. */
  abandon(error?: unknown): void;
  /**
   * Settles once the provider has the prompt and its marker was tried, or
   * rejects with the run's pre-send failure. A marker that could not be
   * written never rejects it (CAN-9964). A staged run resolves at once: its
   * dispatch sends and accepts the turn itself.
   */
  untilAccepted(): Promise<void>;
}

/** getChatTurnAuditStatus mapped to the run outcome (D9). */
export function chatTurnOutcomeOf(
  eventData: Record<string, unknown>,
): WorkerAgentTurnOutcome {
  const status = getChatTurnAuditStatus(eventData);
  return status === 'success'
    ? 'completed'
    : status === 'failure'
      ? 'failed'
      : 'cancelled';
}

function turnOrigin(
  source: UsageInitiationSource | undefined,
): OperationOrigin {
  return source === 'user' || source === 'portal'
    ? { kind: 'client', sourceId: 'local-desktop-user' }
    : { kind: 'system', sourceId: `chat-turn:${source ?? 'unknown'}` };
}

/** Live host runs by chat and turn, so an ordinary Stop can settle them. */
const liveHostRuns = new Map<string, Set<() => void>>();

function hostRunKey(
  scope: { projectId: string; worktreeId: string; chatId: string },
  turnId: string,
): string {
  return [scope.projectId, scope.worktreeId, scope.chatId, turnId].join(
    '\u0000',
  );
}

/**
 * An ordinary Stop settled this turn in chat state without a provider
 * terminal (a provider can stop silently): settle its live runs cancelled.
 * Without a user message id (no provider stop fence), Stop ended the chat's
 * current turn, so every live run of the chat settles.
 */
export function settleStoppedChatTurnRuns(
  scope: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string | undefined,
): void {
  const chatPrefix = hostRunKey(scope, '');
  const keys =
    userMessageId === undefined
      ? Array.from(liveHostRuns.keys()).filter((key) =>
          key.startsWith(chatPrefix),
        )
      : [hostRunKey(scope, userMessageId)];
  for (const key of keys)
    for (const cancel of Array.from(liveHostRuns.get(key) ?? [])) cancel();
}

/** Live root-terminal runs by chat, so a newer turn supersedes an older one. */
const liveRootTerminalRuns = new Map<
  string,
  { run: ChatTurnRunHandle; turnId: string }
>();

export type ChatTurnWaitEvent =
  | { kind: 'wait_opened'; waitId: string; waitKind: WorkerAgentTurnWaitKind }
  | {
      kind: 'wait_resolved';
      waitId: string;
      resolution: WorkerAgentTurnWaitResolution;
    };

/** The live run's wait emitter per chat; a newer run of the chat replaces it. */
const liveTurnWaitEmitters = new Map<
  string,
  (event: ChatTurnWaitEvent) => boolean
>();

function turnWaitKey(scope: {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
}): string {
  return [scope.workspaceId, scope.worktreeId, scope.chatId].join('\u0000');
}

/**
 * Emit a wait envelope on the chat's live turn run (CAN-4128). Returns false
 * when the chat has no live run, or the worker has not taken it yet; the
 * request still waits.
 */
export function emitChatTurnWait(
  scope: { workspaceId: string; worktreeId: string; chatId: string },
  event: ChatTurnWaitEvent,
): boolean {
  return liveTurnWaitEmitters.get(turnWaitKey(scope))?.(event) ?? false;
}

const canonical = (path: string): Promise<string | null> =>
  realpath(path).catch(() => null);

/**
 * The catalog root the daemon resolves to the session's directory, read from
 * the tracking records the daemon reads; null when none matches. A Pipeline
 * Editor scope runs in its app-managed home instead (CAN-9113).
 */
export async function findWorkerRoot(
  scope: { workspaceId: string; worktreeId: string },
  cwd: string,
): Promise<{ id: string; path: string } | null> {
  if (scope.workspaceId === PIPELINE_EDITOR_PROJECT_ID) {
    const root = await resolveAppManagedTurnRoot(scope);
    return root !== null && (await canonical(cwd)) === root.path ? root : null;
  }
  const ids = resolveWorktreeTargetIds(scope.workspaceId, scope.worktreeId);
  if (!ids) return null;
  const wanted = await canonical(cwd);
  if (wanted === null) return null;
  const rootsScope = { workspaceId: ids.projectId, worktreeId: ids.worktreeId };
  // An unreadable catalog means no launch: the staged run serves as today.
  try {
    const catalog = await readFilesystemScope(
      rootsScope,
      await (
        await getDaemonScopeResolver()
      )(rootsScope, 'roots'),
      'roots',
    );
    for (const root of catalog.roots) {
      if (root.kind === 'attachments' || isAppManagedRootId(root.id)) continue;
      if ((await canonical(root.absolutePath)) === wanted)
        return { id: root.id, path: root.absolutePath };
    }
  } catch {
    return null;
  }
  return null;
}

interface PreparedTurnLaunch {
  launch: WorkerAgentTurnLaunch;
  approval: CoreChatTurnApproval<ChatTurnAdmittedRules>;
  rootPath: string;
}

/** The launch for a turn whose options cross exactly; null keeps today's run. */
async function prepareTurnLaunch(
  request: BeginChatTurnRunRequest,
  input: ChatTurnLaunchInput,
): Promise<PreparedTurnLaunch | null> {
  const rules = input.options.sessionApprovalRules;
  if (input.prompt === null || rules === undefined) return null;
  const root = await findWorkerRoot(request.scope, input.options.cwd);
  if (root === null) return null;
  const admissionId = randomUUID();
  if (input.claude && request.providerId !== 'claude') return null;
  // Loaded lazily: its billing and settings imports close a cycle through
  // the daemon owner when loaded with this module.
  const { deriveClaudeTurnRouting } = await import('./turn-launch-routing');
  const built = toPortableTurnLaunch(input.options, {
    ...(input.claude ? { claude: input.claude } : {}),
    cwdRootId: root.id,
    claudeRouting: deriveClaudeTurnRouting,
    surface: input.surface,
    approval: { admissionId, policyRevision: input.approvalRevision },
    prompt: {
      messageId: request.turnId,
      blocks: [{ type: 'text', text: input.prompt }],
    },
  });
  if (!built.ok) return null;
  return {
    launch: built.launch,
    approval: {
      admissionId,
      policyRevision: input.approvalRevision,
      admitted: rules,
    },
    rootPath: root.path,
  };
}

function isTurnRunActive(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.chat.turnRunActive'
  );
}

/**
 * One chat turn as a `core.chat.turn.run` on the in-process worker
 * (CAN-4115). The run is recorded before this resolves; the host then runs
 * session acquisition and the provider send through `execute` and
 * `executeSync`, routes provider events through `observe`, and settles the
 * run exactly once.
 */
export async function beginChatTurnRun(
  request: BeginChatTurnRunRequest,
): Promise<ChatTurnRunHandle> {
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime) throw new TurnWorkerUnavailableError();
  const { scope, turnId } = request;
  const turnRunId = randomUUID();
  const prepared = request.launch
    ? await prepareTurnLaunch(request, request.launch)
    : null;
  const serving = request.launch?.serving;
  if (
    prepared &&
    serving &&
    request.launch &&
    SERVED_TURN_SURFACES[request.launch.surface]
  )
    return beginServedChatTurnRun(
      runtime,
      request,
      turnRunId,
      prepared,
      serving,
    );
  const staged = new StagedAgentRun({ kind: 'turn', runId: turnRunId });
  const controller = new AbortController();
  let resolveSettlement: (result: WorkerAgentTurnRunResult) => void = () =>
    undefined;
  const settlement = new Promise<WorkerAgentTurnRunResult>((resolve) => {
    resolveSettlement = resolve;
  });
  let eventSequence = 0;
  let codexRootThreadId = request.codexRootThreadId;
  let codexRootTurnId: string | undefined;
  let handlerRef: ChatTurnEventHandler | undefined;
  let sinkRef: TurnEventSink | undefined;
  let acceptedOnce = false;
  let settled = false;
  const waitKey = turnWaitKey(scope);
  // Set once begin succeeds; settling can run before that.
  const waitEmitter: { current?: (event: ChatTurnWaitEvent) => boolean } = {};

  const emit = (event: WorkerAgentTurnEvent, context: string): void => {
    sinkRef?.(event).catch((error: unknown) => {
      logMainProcessWarn(`[turn-runs] The ${context} envelope failed`, {
        turnRunId,
        error,
      });
    });
  };
  const runKey = hostRunKey(
    {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    },
    turnId,
  );
  const cancelForStop = (): void => settleOnce('cancelled');
  const chatKey = [scope.workspaceId, scope.worktreeId, scope.chatId].join(
    '\u0000',
  );
  const settleOnce = (outcome: WorkerAgentTurnOutcome): void => {
    if (settled) return;
    settled = true;
    if (liveRootTerminalRuns.get(chatKey)?.run.turnRunId === turnRunId)
      liveRootTerminalRuns.delete(chatKey);
    if (
      waitEmitter.current &&
      liveTurnWaitEmitters.get(waitKey) === waitEmitter.current
    )
      liveTurnWaitEmitters.delete(waitKey);
    const live = liveHostRuns.get(runKey);
    live?.delete(cancelForStop);
    if (live?.size === 0) liveHostRuns.delete(runKey);
    if (sinkRef)
      emit(
        {
          kind: 'terminal',
          turnRunId,
          sequence: eventSequence++,
          outcome,
        },
        'terminal',
      );
    const base = { turnRunId, eventCount: eventSequence };
    resolveSettlement(
      outcome === 'failed'
        ? {
            ...base,
            status: 'failed',
            error: {
              code: WORKER_AGENT_TURN_FAILED_CODE,
              message: WORKER_AGENT_TURN_FAILED_MESSAGE,
            },
          }
        : { ...base, status: outcome },
    );
  };
  const stop = async (): Promise<void> => {
    controller.abort();
    try {
      await stopChatTurnExactly(
        {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        },
        turnId,
      );
    } finally {
      settleOnce('cancelled');
    }
  };
  const shadow: TurnLaunchShadow | undefined =
    prepared && request.launch
      ? {
          options: request.launch.options,
          port: {
            rootPath: (id) =>
              id === prepared.launch.cwdRootId ? prepared.rootPath : null,
            admittedApprovalRules: (id) =>
              runtime.chatTurnApprovals.admitted.read(id, { turnRunId, scope }),
            // A routed turn builds no launch yet (it has no route id).
            aiCreditsRouting: () => null,
          },
        }
      : undefined;
  stageTurn(turnRunId, {
    run: staged,
    served: { scope, turnId },
    attach: (sink) => {
      sinkRef = sink;
    },
    settlement,
    stop,
    ...(shadow ? { shadow } : {}),
  });

  let run: Awaited<ReturnType<typeof runtime.chatTurnRuns.begin>>;
  try {
    run = await runtime.chatTurnRuns.begin(
      {
        params: {
          turnRunId,
          scope,
          turnId,
          eventNamespace: request.eventNamespace,
          providerId: request.providerId.slice(0, 64),
          model: request.model?.slice(0, 256) || null,
          materializationId: null,
          ...(prepared ? { launch: prepared.launch } : {}),
        },
        ...(prepared ? { approval: prepared.approval } : {}),
        origin: turnOrigin(request.initiationSource),
        owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
        transcript: async (event, local) => {
          await handlerRef?.(event.payload, local.markPersistenceSettled);
        },
      },
      { cancelledBy: 'local-desktop-user' },
    );
  } catch (cause) {
    discardStagedAgentRun(turnRunId);
    forgetServedTurnRun(turnRunId);
    if (isTurnRunActive(cause)) throw cause;
    throw new TurnWorkerUnavailableError({ cause });
  }
  const emitter = (event: ChatTurnWaitEvent): boolean => {
    const sink = sinkRef;
    if (!sink || settled) return false;
    void sink({ ...event, turnRunId, sequence: eventSequence++ }).catch(
      (error: unknown) =>
        logMainProcessWarn('[turn-runs] A wait envelope was refused', {
          turnRunId,
          error,
        }),
    );
    return true;
  };
  waitEmitter.current = emitter;
  if (!settled) liveTurnWaitEmitters.set(waitKey, emitter);
  const live = liveHostRuns.get(runKey) ?? new Set<() => void>();
  live.add(cancelForStop);
  liveHostRuns.set(runKey, live);
  // A parent that finished without the host (dispatch refused, worker
  // unavailable) closes the staged run, so a waiting execute rejects.
  void run.settled.then((result) => {
    if (!settled) settleOnce(result.status);
    if (!staged.closed)
      staged.close(
        result.status === 'failed'
          ? new TurnWorkerUnavailableError({ cause: result.error })
          : new TurnWorkerUnavailableError(),
      );
    discardStagedAgentRun(turnRunId);
  });

  let observed = false;
  const prepareSessionAgain = turnSessionPreparations({
    scope,
    turnId,
    ended: () => controller.signal.aborted || settled,
  });
  const handle: ChatTurnRunHandle = {
    turnRunId,
    served: false,
    signal: controller.signal,
    untilAccepted: () => Promise.resolve(),
    execute: <T>(fn: () => T | Promise<T>): Promise<T> => staged.execute(fn),
    // Cancellation aborts the signal before its exact-turn Stop settles the
    // run: a cancelled run never sends.
    executeSync: <T>(fn: () => T): T => {
      controller.signal.throwIfAborted();
      if (turnSessionAwaitsNewRoute(scope))
        throw new SessionPolicyUnsettledError();
      return staged.executeSync(fn);
    },
    awaitsNewSession: () => turnSessionAwaitsNewRoute(scope),
    prepareAgain: async (prepare) => {
      observed = false;
      try {
        return await prepareSessionAgain(prepare);
      } catch (error) {
        if (error instanceof AgentRunClosedError) settleOnce('cancelled');
        throw error;
      }
    },
    observe: (handler) => {
      if (observed)
        throw new Error(
          'A chat turn run observes one event handler per acquisition.',
        );
      observed = true;
      handlerRef = handler;
      return async (data, mark): Promise<void> => {
        // The router's classification: a new root thread resets its turn.
        const nextRootThreadId = readCodexRootThreadId(data);
        if (nextRootThreadId && nextRootThreadId !== codexRootThreadId) {
          codexRootThreadId = nextRootThreadId;
          codexRootTurnId = undefined;
        }
        codexRootTurnId =
          readCodexRootTurnId(data, codexRootThreadId) ?? codexRootTurnId;
        const terminal =
          isRecord(data) &&
          isRootTerminalChatEventData(data, codexRootThreadId, codexRootTurnId);
        const sink = sinkRef;
        if (!sink) {
          logMainProcessWarn(
            '[turn-runs] A provider event arrived before the worker took the run',
            { turnRunId },
          );
          await handler(data, mark);
        } else
          await sink(
            {
              kind: 'transcript',
              turnRunId,
              sequence: eventSequence++,
              format: WORKER_AGENT_TURN_PAYLOAD_FORMAT,
              terminal,
              payload: data,
            },
            mark ? { markPersistenceSettled: mark } : {},
          );
        if (terminal && request.settleOn === 'root-terminal' && isRecord(data))
          settleOnce(chatTurnOutcomeOf(data));
      };
    },
    accepted: (): void => {
      if (acceptedOnce) return;
      acceptedOnce = true;
      if (sinkRef)
        emit(
          { kind: 'accepted', turnRunId, sequence: eventSequence++ },
          'accepted',
        );
    },
    settle: settleOnce,
    abandon: (error): void => {
      if (acceptedOnce || settled) return;
      settleOnce(
        error === undefined || controller.signal.aborted
          ? 'cancelled'
          : 'failed',
      );
    },
  };
  if (request.settleOn === 'root-terminal') {
    const older = liveRootTerminalRuns.get(chatKey);
    older?.run.settle(older.turnId === turnId ? 'completed' : 'cancelled');
    liveRootTerminalRuns.set(chatKey, { run: handle, turnId });
  }
  return handle;
}

/**
 * A served run is live to an ordinary Stop and to a newer turn exactly as a
 * staged run is; the returned release drops it once the run settles.
 */
export function registerServedRunLive(
  request: BeginChatTurnRunRequest,
  handle: ChatTurnRunHandle,
): () => void {
  const { scope, turnId } = request;
  const runKey = hostRunKey(
    {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    },
    turnId,
  );
  const chatKey = [scope.workspaceId, scope.worktreeId, scope.chatId].join(
    '\u0000',
  );
  const cancelForStop = (): void => handle.settle('cancelled');
  const live = liveHostRuns.get(runKey) ?? new Set<() => void>();
  live.add(cancelForStop);
  liveHostRuns.set(runKey, live);
  if (request.settleOn === 'root-terminal') {
    const older = liveRootTerminalRuns.get(chatKey);
    older?.run.settle(older.turnId === turnId ? 'completed' : 'cancelled');
    liveRootTerminalRuns.set(chatKey, { run: handle, turnId });
  }
  return (): void => {
    if (liveRootTerminalRuns.get(chatKey)?.run === handle)
      liveRootTerminalRuns.delete(chatKey);
    const current = liveHostRuns.get(runKey);
    current?.delete(cancelForStop);
    if (current?.size === 0) liveHostRuns.delete(runKey);
  };
}

/**
 * A turn the worker serves from its launch (CAN-6995 S1b-2c). Its route
 * state is registered before the core begins, so the worker finds it before
 * creating the session, and is released on every way the run ends (R11).
 */
async function beginServedChatTurnRun(
  runtime: NonNullable<ReturnType<typeof getActiveDesktopRuntimeIfAccepting>>,
  request: BeginChatTurnRunRequest,
  turnRunId: string,
  prepared: PreparedTurnLaunch,
  serving: ServedTurnInput,
): Promise<ChatTurnRunHandle> {
  const { scope, turnId } = request;
  const controller = new AbortController();
  try {
    return await beginServedTurnHandle({
      turnRunId,
      route: serving.route,
      controller,
      begin: () =>
        runtime.chatTurnRuns.begin(
          {
            params: {
              turnRunId,
              scope,
              turnId,
              eventNamespace: request.eventNamespace,
              providerId: request.providerId.slice(0, 64),
              model: request.model?.slice(0, 256) || null,
              materializationId: null,
              launch: prepared.launch,
            },
            approval: prepared.approval,
            serving: { hostMembers: serving.record },
            origin: turnOrigin(request.initiationSource),
            owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
            transcript: async (event, local) => {
              await serving.transcript(
                event.payload,
                local.markPersistenceSettled,
              );
            },
            acceptedWriter: () => serving.acceptedWriter(),
          },
          { cancelledBy: 'local-desktop-user', signal: controller.signal },
        ),
      onBegun: (handle) => registerServedRunLive(request, handle),
    });
  } catch (cause) {
    if (isTurnRunActive(cause)) throw cause;
    throw new TurnWorkerUnavailableError({ cause });
  }
}
