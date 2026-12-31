import type {
  CodexTurnApprovalAnswer,
  CodexTurnApprovalSession,
  OpenCodexTurnApprovals,
} from '@canopy/core-runtime/node/agent/approvals/codex-approval-requests';
import { isApprovalModeDowngrade } from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import type {
  CodexRuntimeEvent,
  CodexThreadHandle,
} from '../../codex-runtime/thread-handle';
import {
  createCodexTurnChildren,
  type CodexTurnChildren,
} from './codex-turn-children';
import { createCodexTurnRequests } from './codex-turn-requests';
import type { CodexTurnSecrets } from './codex-turn-secrets';
import type { DaemonAgentTurnWaits } from './server';

export type CodexChildEndReason =
  | 'account'
  | 'payer'
  | 'setting'
  | 'bot_mode'
  | 'left_running';

export type CodexChildWatch = () => Promise<
  'account' | 'setting' | 'bot_mode' | null
>;

export interface CodexChildTurn {
  readonly scope: WorkerAgentTurnScope;
  readonly turnRunId: string;
  readonly messageId: string;
  readonly cwd: string;
  readonly mode: ApprovalMode;
  readonly planMode: boolean;
  readonly local: boolean;
  readonly waits: DaemonAgentTurnWaits | undefined;
  readonly watch?: CodexChildWatch;
  readonly secrets: CodexTurnSecrets;
  readonly emit: (payload: Record<string, unknown>) => void;
}

export type EmitCodexChildFrame = (
  turn: Pick<CodexChildTurn, 'scope' | 'turnRunId' | 'messageId' | 'local'>,
  payload: Record<string, unknown>,
) => void;

export interface CodexChildSession {
  readonly children: CodexTurnChildren;
  renew(settings: string): Promise<void>;
  attach(handle: CodexThreadHandle, previous?: CodexThreadHandle): void;
  begin(turn: CodexChildTurn): void;
  end(): void;
  observe(event: CodexRuntimeEvent): void;
  observeLate(event: CodexRuntimeEvent): void;
  setMode(mode: ApprovalMode): void;
  lowerMode(mode: ApprovalMode): void;
  refuseRequests(): void;
  stop(): Promise<void>;
  stoppedByPerson(): boolean;
  losePayer(): void;
  dispose(): void;
}

const WATCH_MS = 2_000;

export const CODEX_CHILD_QUESTION_MESSAGE =
  'The main turn has ended, so this question cannot be asked now.';

export interface KnownCodexChildren {
  readonly parents: ReadonlyMap<string, string>;
  readonly loaded: ReadonlyMap<string, string>;
}

interface OpenApprovals {
  readonly session: Promise<CodexTurnApprovalSession | null>;
  waiting: number;
}

export function createCodexChildSession(options: {
  readonly rootThreadId: string;
  readonly known?: KnownCodexChildren;
  readonly watchMs?: number;
  readonly approvals?: OpenCodexTurnApprovals;
  readonly emitBetweenTurns?: EmitCodexChildFrame;
  readonly onEnded?: (
    scope: WorkerAgentTurnScope,
    reason: CodexChildEndReason,
  ) => void;
  readonly onDispose?: (known: KnownCodexChildren) => void;
}): CodexChildSession {
  const { rootThreadId } = options;
  let handle: CodexThreadHandle | undefined;
  let turn: CodexChildTurn | undefined;
  let inTurn = false;
  let stopped = false;
  let disposed = false;
  let mode: ApprovalMode = 'ask';
  let runsUnasked = false;
  let requestsOpen = new AbortController();
  let current: OpenApprovals | undefined;
  const opened = new Set<OpenApprovals>();
  const watchMs = options.watchMs ?? WATCH_MS;
  let watching: ReturnType<typeof setTimeout> | undefined;
  let endedEarly = false;
  let settings = '';
  const loaded = new Map<string, string>(options.known?.loaded);

  const emit = (payload: Record<string, unknown>): void => {
    if (!turn || disposed) return;
    for (const shown of turn.secrets.events(payload))
      if (inTurn) turn.emit(shown);
      else options.emitBetweenTurns?.(turn, shown);
  };
  const children = createCodexTurnChildren({
    rootThreadId,
    ...(options.known && { known: options.known.parents }),
    mayAdopt: (threadId) => handle?.ownsThread?.(threadId) ?? true,
    readThread: (threadId) =>
      handle?.readChildThread?.(threadId) ?? Promise.resolve(null),
    usageLimitResetsAt: () => handle?.usageLimitResetsAt?.(),
    emit,
  });

  const close = (approvals: OpenApprovals): void => {
    if (!opened.delete(approvals)) return;
    void approvals.session.then((session) => session?.dispose());
  };
  const approvalsNow = (): OpenApprovals | undefined => {
    if (!turn || !options.approvals) return undefined;
    if (!current) {
      const { scope, turnRunId, messageId, cwd } = turn;
      const next: OpenApprovals = {
        waiting: 0,
        session: options
          .approvals({
            scope,
            turnRunId,
            messageId,
            cwd,
            mode,
            signal: requestsOpen.signal,
          })
          .catch(() => null),
      };
      current = next;
      opened.add(next);
    }
    return current;
  };
  const endFor = (reason: CodexChildEndReason): void => {
    if (inTurn || disposed || endedEarly) return;
    endedEarly = true;
    const working = (handle?.childrenAtWork?.() ?? 0) > 0;
    requestsOpen.abort();
    void stopChildren();
    if (working && turn) options.onEnded?.(turn.scope, reason);
  };
  const mayGoOn = async (): Promise<boolean> => {
    const watch = turn?.watch;
    if (inTurn) return true;
    if (endedEarly) return false;
    if (!watch) return true;
    const reason = await watch().catch(() => null);
    if (reason === null || inTurn || turn?.watch !== watch) return true;
    endFor(reason);
    return false;
  };
  const watchOn = (): void => {
    clearTimeout(watching);
    if (inTurn || disposed || endedEarly || !turn?.watch) return;
    watching = setTimeout(() => {
      if ((handle?.childrenAtWork?.() ?? 0) === 0) watchOn();
      else void mayGoOn().then(watchOn);
    }, watchMs);
    watching.unref?.();
  };
  const answer: CodexTurnApprovalSession['answer'] = async (
    request,
    signal,
  ): Promise<CodexTurnApprovalAnswer> => {
    if (!(await mayGoOn())) return { allowed: false };
    const approvals = approvalsNow();
    if (!approvals) return { allowed: false };
    approvals.waiting += 1;
    try {
      const session = await approvals.session;
      return (await session?.answer(request, signal)) ?? { allowed: false };
    } finally {
      approvals.waiting -= 1;
      if (approvals.waiting === 0 && approvals !== current) close(approvals);
    }
  };
  const stopChildren = async (only?: readonly string[]): Promise<void> => {
    await handle?.interruptChildren?.(only).catch(() => undefined);
  };
  const outdated = (): [string, string][] =>
    [...children.parents()].filter(([threadId]) => {
      const from = loaded.get(threadId);
      return from !== undefined && from !== settings;
    });

  const requests = createCodexTurnRequests({
    threadId: rootThreadId,
    turnId: () => undefined,
    children,
    get planMode() {
      return turn?.planMode === true;
    },
    get signal() {
      return requestsOpen.signal;
    },
    approvals: {
      answer,
      setMode: () => undefined,
      dispose: () => undefined,
    },
    waits: {
      openQuestion: (...asked) =>
        inTurn && turn?.waits
          ? turn.waits.openQuestion(...asked)
          : Promise.reject(new Error(CODEX_CHILD_QUESTION_MESSAGE)),
    },
    hide: (value) => turn?.secrets.hide(value),
    emit: (frame) => {
      if (frame.kind === 'transcript')
        emit(frame.payload as Record<string, unknown>);
    },
    interrupt: async () => {
      stopped = true;
      await Promise.all([
        inTurn ? handle?.interrupt() : undefined,
        stopChildren(),
      ]);
    },
  });
  const noteLoaded = ({ method, params }: CodexRuntimeEvent): void => {
    const { threadId } = params;
    if (typeof threadId !== 'string' || threadId === rootThreadId) return;
    if (method === 'thread/archived') loaded.delete(threadId);
    else if (method !== 'thread/unarchived' && !loaded.has(threadId))
      loaded.set(threadId, settings);
  };
  const observe = (event: CodexRuntimeEvent): void => {
    noteLoaded(event);
    for (const payload of children.observe(event)) emit(payload);
    requests.observe(event);
  };

  const observeLate = (event: CodexRuntimeEvent): void => {
    for (const payload of children.lateActivity(event)) emit(payload);
  };

  const applyMode = (next: ApprovalMode, only?: readonly string[]): void => {
    mode = next;
    for (const { session: approvals } of opened)
      void approvals.then((open) => open?.setMode(next));
    if (!runsUnasked || next === 'full-access') return;
    runsUnasked = false;
    void stopChildren(only);
  };

  const session: CodexChildSession = {
    children,
    observe,
    observeLate,
    attach: (next, previous) => {
      handle = next;
      next.hostChildren?.(
        {
          onEventBetweenTurns: (event) => {
            observe(event);
            observeLate(event);
          },
          onChildrenLeftRunning: () => {
            if (turn) options.onEnded?.(turn.scope, 'left_running');
          },
          nativeApprovalPolicy: requests.nativeApprovalPolicy,
          mcpElicitationPolicy: requests.mcpElicitationPolicy,
          ...(requests.userInputPolicy && {
            userInputPolicy: requests.userInputPolicy,
          }),
        },
        children.parents(),
      );
      if (previous && previous !== next) next.takeChildren?.(previous);
    },
    renew: async (next) => {
      await mayGoOn();
      settings = next;
      const earlier = outdated();
      if (earlier.length > 0) await handle?.renewChildren?.(new Map(earlier));
    },
    begin: (next) => {
      turn = next;
      inTurn = true;
      endedEarly = false;
      clearTimeout(watching);
      stopped = false;
      if (requestsOpen.signal.aborted) requestsOpen = new AbortController();
      const before = current;
      current = undefined;
      if (before?.waiting === 0) close(before);
      applyMode(
        next.mode,
        outdated().map(([threadId]) => threadId),
      );
      if (next.mode === 'full-access' && !next.planMode) runsUnasked = true;
    },
    end: () => {
      if (!inTurn) return;
      inTurn = false;
      void mayGoOn().then(watchOn);
    },
    losePayer: () => endFor('payer'),
    setMode: (next) => applyMode(next),
    lowerMode: (next) => {
      if (isApprovalModeDowngrade(mode, next)) applyMode(next);
    },
    refuseRequests: () => requestsOpen.abort(),
    stop: async () => {
      session.refuseRequests();
      await stopChildren();
    },
    stoppedByPerson: () => stopped,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(watching);
      requestsOpen.abort();
      requests.end();
      for (const approvals of [...opened]) close(approvals);
      options.onDispose?.({ parents: children.parents(), loaded });
    },
  };
  return session;
}
