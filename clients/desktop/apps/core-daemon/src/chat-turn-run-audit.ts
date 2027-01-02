import { quickTurnModelRun } from '@canopy/core-runtime/node/chat/quick-turn';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { keepsNoProviderSession } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type {
  WorkflowRecordAad,
  WorkflowRecordSealer,
} from '@canopy/core-runtime/node/workflow/sealed-records';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CoreEventRecord,
  type EventJournal,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ChatStorageIdentityResolver } from '@canopy/core-runtime/node/chat/state/services/chat-ingest-identity';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { AuditFrame } from '@canopy/core-runtime/node/chat/turn-run-audit-outline';
import {
  CHAT_TURN_RUN_AUDIT_NAMESPACE,
  ChatTurnRunAuditStore,
  type ChatTurnRunAuditLimits,
  type ChatTurnRunFacts,
  type ChatTurnRunTrace,
} from '@canopy/core-runtime/node/chat/turn-run-audit-store';
import {
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { worktreeSavedReferences } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  CORE_CHAT_TURN_RUN_AUDIT_GRANTS,
  CORE_CHAT_TURN_RUN_AUDIT_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TURN_RUN_AUDIT_LIST_PAYER_REVISION,
  CORE_CHAT_TURN_RUN_AUDIT_MAX_RUNS,
  CORE_CHAT_TURN_RUN_AUDIT_QUERY_DEFINITIONS,
  CORE_CHAT_TURN_RUN_CHANGED_EVENT,
  WORKER_AGENT_HARNESSES,
  type CoreChatTurnRunAudit,
  type CoreChatTurnRunChangedPayload,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnRunOutcome,
} from './chat-host-ports';
import type { DaemonChatTurnFrameRun } from './chat-turn-frame-writer';
import {
  auditSessionOf,
  createAuditFrameReader,
} from './chat-turn-run-audit-frames';
import { isOllamaTurn } from './chat-turn-provider';
import { chatTurnSource } from './chat-turn-source';
import { createDaemonChatTurnWaitStatus } from './chat-turn-wait-status';
import { createDaemonChatTurnWaitTimer } from './chat-turn-wait-timer';

const CODEX_SERVICE_TIERS = {
  standard: 'default',
  fast: 'priority',
  ultrafast: 'ultrafast',
} as const;

type Scope = { readonly projectId: string; readonly worktreeId: string };
type Repository = Pick<
  ChatStateV2Repository,
  'getState' | 'getTurnLaunchAttempts'
> &
  Partial<Pick<ChatStateV2Repository, 'transactWith'>>;

export interface DaemonChatTurnAuditOpen {
  readonly key: Scope & { readonly chatId: string; readonly messageId: string };
  readonly attemptRef: string;
  readonly turnRunId: string;
  readonly params: WorkerAgentTurnRunParams;
  readonly retry: boolean;
  readonly onWaiting?: (waiting: boolean) => void;
}

export type DaemonChatTurnAuditedSteps = Pick<
  DaemonChatTurnFrameRun,
  'frame' | 'accept' | 'promptMoved' | 'refuse' | 'drain' | 'incomplete'
>;

export interface DaemonChatTurnAuditRun extends DaemonChatTurnAuditedSteps {
  unconfirmed(): void;
}

export interface DaemonChatTurnAudit {
  record(
    run: DaemonChatTurnAuditedSteps,
    open: DaemonChatTurnAuditOpen,
  ): DaemonChatTurnAuditRun;
  follow(providerId: string): (event: WorkerAgentTurnEvent) => void;
  wait(turnRunId: string, waitId: string, open: boolean): void;
  context(turnRunId: string, reading: Promise<unknown>): void;
}

export interface DaemonChatTurnAuditOptions {
  readonly dataRoot: string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly getRepository: () => Repository | undefined;
  readonly journal?: () => EventJournal<CoreEventRecord> | undefined;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly limits?: ChatTurnRunAuditLimits;
  readonly retryMs?: number;
  readonly storage?: ChatStorageIdentityResolver;
  readonly sealer?: () => Promise<WorkflowRecordSealer>;
  readonly payerOf?: (attemptRef: string) => CoreChatTurnRunAudit['payer'];
}

const PENDING_LIMIT = 1_024;
const RETRY_MS = 1_000;
export const CONTEXT_READING_MS = 5_000;
const KNOWN_SESSIONS = 4_096;

const NOT_CONFIRMED =
  "The provider didn't confirm that it received the message.";
const AGENT_STOPPED = 'The agent stopped before the turn finished.';

const frameAad = (turnRunId: string): WorkflowRecordAad => ({
  purpose: 'workflow-turn-run-audit',
  turnRunId,
});

const sealFrame = (
  sealer: WorkflowRecordSealer,
  turnRunId: string,
  json: string,
): string =>
  JSON.stringify({
    sealed: sealer
      .seal('transcript', frameAad(turnRunId), json)
      .toString('base64'),
  });

async function openFrames<
  Page extends { readonly frames: readonly { readonly payload?: unknown }[] },
>(
  sealerOf: DaemonChatTurnAuditOptions['sealer'],
  turnRunId: string,
  page: Page,
  report: (error: unknown) => void,
): Promise<Page> {
  const isSealed = ({ payload }: { readonly payload?: unknown }): boolean =>
    isRecord(payload) &&
    Object.keys(payload).length === 1 &&
    typeof payload.sealed === 'string';
  if (!page.frames.some(isSealed)) return page;
  const sealer = await sealerOf?.();
  const frames = page.frames.flatMap((frame) => {
    if (!isSealed(frame)) return [frame];
    const sealed: unknown = Reflect.get(Object(frame.payload), 'sealed');
    if (!sealer || typeof sealed !== 'string') {
      report(new Error('A sealed audit frame could not be opened.'));
      return [];
    }
    try {
      const text = sealer
        .open('transcript', frameAad(turnRunId), Buffer.from(sealed, 'base64'))
        .toString('utf8');
      const payload: unknown = JSON.parse(text);
      return [{ ...frame, payload }];
    } catch (error) {
      report(error);
      return [];
    }
  });
  return { ...page, frames };
}

async function attemptOf(
  repository: Repository,
  scope: Scope,
  attemptRef: string,
): Promise<{
  readonly mainHosted: boolean;
  readonly agentSend: boolean;
  readonly automationRun: boolean;
  readonly outcome?: string;
}> {
  const record = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope),
    0,
  ).find(attemptRef);
  return {
    mainHosted:
      record?.claim !== undefined &&
      Reflect.get(record.claim, 'host') === 'electron_main',
    agentSend: record?.agentSend !== undefined,
    automationRun: record?.automationRun === true,
    ...(record?.state === 'ended' &&
      record.outcome !== undefined && { outcome: record.outcome }),
  };
}

async function sourceOf(
  repository: Repository,
  { key, retry }: DaemonChatTurnAuditOpen,
  { agentSend, automationRun }: Awaited<ReturnType<typeof attemptOf>>,
): Promise<Pick<CoreChatTurnRunAudit, 'initiationSource' | 'turnSource'>> {
  const state = await repository.getState(
    { projectId: key.projectId, worktreeId: key.worktreeId },
    { chatIds: [key.chatId] },
  );
  const message = state.tabsFile.tabs
    .find(({ id }) => id === key.chatId)
    ?.messages.find(({ id }) => id === key.messageId);
  return chatTurnSource(message, { agentSend, automationRun, retry });
}

type LaunchSession = NonNullable<WorkerAgentTurnRunParams['launch']>['session'];

function startedFromOf(
  session: LaunchSession | undefined,
  reported: string,
  known: boolean,
): CoreChatTurnRunAudit['startedFrom'] {
  const named = session?.providerSessionId ?? null;
  if (reported === named || known) return { sessionId: reported, fork: false };
  return named !== null && session?.fork?.forkSession === true
    ? { sessionId: named, fork: true }
    : undefined;
}

class Pauses {
  private readonly open = new Set<string>();
  private since = 0;
  private finished = 0;

  public set(waitId: string, open: boolean, at: number): boolean {
    if (this.open.has(waitId) === open) return false;
    if (open) {
      if (this.open.size === 0) this.since = at;
      this.open.add(waitId);
      return true;
    }
    this.open.delete(waitId);
    if (this.open.size === 0) this.finished += Math.max(0, at - this.since);
    return true;
  }

  public total(at: number): number {
    return (
      this.finished + (this.open.size > 0 ? Math.max(0, at - this.since) : 0)
    );
  }
}

function timesOf(
  startedAtMs: number,
  endedAtMs: number,
  paused: number,
): { endedAtMs: number; durationMs: number; pausedMs: number } {
  const end = Math.max(startedAtMs, endedAtMs);
  const pausedMs = Math.min(paused, end - startedAtMs);
  return {
    endedAtMs: end,
    durationMs: end - startedAtMs - pausedMs,
    pausedMs,
  };
}

const RECOVERED_OUTCOMES = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const;

function unavailable(error?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.chat.turn.run.audit.unavailable',
      message: "Couldn't read the records of the turns that ran here.",
      retry: { kind: error === undefined ? 'never' : 'same_request' },
    },
    error,
  );
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop reads the turns that ran here.',
      retry: { kind: 'never' },
    });
}

export function createDaemonChatTurnAudit(
  options: DaemonChatTurnAuditOptions,
): {
  readonly audit: DaemonChatTurnAudit;
  readonly module: RuntimeModule;
  readonly scopeRemoved: (scope: Scope) => Promise<void>;
} {
  const now = options.now ?? Date.now;
  const report = (error: unknown, context: string): void => {
    try {
      options.onError?.(error, context);
    } catch {}
  };
  const rows: readonly StorageOwnershipRow[] =
    options.ownership ?? STORAGE_OWNERSHIP;
  const admitted = evaluateDaemonStorageWrite(
    CHAT_TURN_RUN_AUDIT_NAMESPACE,
    rows,
  ).allowed;
  const live = new Map<
    string,
    {
      wait(waitId: string, open: boolean): void;
      context(reading: Promise<unknown>): void;
      readonly ready: () => boolean;
    }
  >();
  const sessions = new Set<string>();
  const remember = (sessionId: string): void => {
    sessions.delete(sessionId);
    sessions.add(sessionId);
    for (const oldest of sessions) {
      if (sessions.size <= KNOWN_SESSIONS) break;
      sessions.delete(oldest);
    }
  };
  const own = new Set<string>();
  const store = new ChatTurnRunAuditStore({
    dataRoot: options.dataRoot,
    onError: report,
    now,
    isLive: (turnRunId): boolean => live.has(turnRunId),
    ...(options.limits && { limits: options.limits }),
  });
  let stopping = false;
  const pending = new Set<Promise<void>>();
  const behind = (work: Promise<void>, context: string): Promise<void> => {
    const settled: Promise<void> = work
      .catch((error: unknown) => report(error, context))
      .finally(() => pending.delete(settled));
    pending.add(settled);
    return settled;
  };
  const guarded = (work: () => void): void => {
    try {
      work();
    } catch (error) {
      report(error, 'chat-turn-run-audit:record');
    }
  };

  const announce = (
    { turnRunId, scope }: Pick<CoreChatTurnRunAudit, 'turnRunId' | 'scope'>,
    phase: CoreChatTurnRunChangedPayload['phase'],
  ): void => {
    try {
      options.journal?.()?.append({
        name: CORE_CHAT_TURN_RUN_CHANGED_EVENT,
        scope,
        occurredAt: new Date(now()).toISOString(),
        payload: { turnRunId, phase },
      });
    } catch (error) {
      report(error, 'chat-turn-run-audit:event');
    }
  };

  const timer = createDaemonChatTurnWaitTimer({
    getRepository: options.getRepository,
    now,
    onError: report,
    ...(options.storage && { storage: options.storage }),
  });

  const waitStatus = createDaemonChatTurnWaitStatus({
    getRepository: options.getRepository,
    now,
    onError: report,
    ...(options.storage && { storage: options.storage }),
  });

  const record: DaemonChatTurnAudit['record'] = (written, open) => {
    const run = waitStatus.wrap(timer.wrap(written, open), open);
    const { key, params, turnRunId, attemptRef } = open;
    const scope = { projectId: key.projectId, worktreeId: key.worktreeId };
    const { launch } = params;
    const providerId = WORKER_AGENT_HARNESSES.find(
      (harness) => harness === params.providerId,
    );
    if (!admitted || providerId === undefined)
      return {
        frame: (event) => run.frame(event),
        accept: () => run.accept(),
        refuse: () => run.refuse(),
        drain: (outcome, endStoredByCaller) =>
          run.drain(outcome, endStoredByCaller),
        incomplete: () => run.incomplete(),
        unconfirmed: () => undefined,
      };
    const read = createAuditFrameReader(providerId);
    const pauses = new Pauses();
    const sealed = keepsNoProviderSession(params.scope);
    let sealing: Promise<void> = Promise.resolve();
    const openedAtMs = now();
    let phase: 'pending' | 'running' | 'over' = 'pending';
    let early: { atMs: number; frame: AuditFrame }[] = [];
    let seenAtMs = openedAtMs;
    let confirmed = true;
    let final = false;
    let reported = false;
    let facts: ChatTurnRunFacts = {
      turnRunId,
      scope: {
        workspaceId: key.projectId,
        worktreeId: key.worktreeId,
        chatId: key.chatId,
      },
      turnId: params.turnId,
      userMessageId: key.messageId,
      origin: 'user',
      startedAtMs: openedAtMs,
      provider: isOllamaTurn(params) ? 'ollama' : providerId,
      executionHarness: launch?.executionHarness ?? providerId,
      model: params.model,
      requestedModel: params.model,
      serviceTier:
        providerId === 'codex'
          ? CODEX_SERVICE_TIERS[
              launch?.model.quick?.fast
                ? 'fast'
                : (launch?.model.speed ?? 'standard')
            ]
          : null,
      sdkSessionId: launch?.session.providerSessionId ?? null,
      planMode: launch?.mode.planMode === true,
      initiationSource: 'user',
      turnSource: 'person',
      end: null,
    };
    const notePayerBeforeHandover = (): void => {
      const payer = options.payerOf?.(attemptRef);
      if (payer) facts = { ...facts, payer };
    };
    guarded(notePayerBeforeHandover);
    const trace = (): ChatTurnRunTrace => ({
      attemptRef,
      seenAtMs,
      pausedMs: pauses.total(seenAtMs),
    });
    const save = (): void => {
      const model = quickTurnModelRun(turnRunId);
      if (model !== undefined) facts = { ...facts, model };
      void behind(store.save(facts, trace()), 'chat-turn-run-audit:save');
    };
    let ready = false;
    let mainHosted = false;
    let described: Promise<void> = Promise.resolve();
    const describe = async (): Promise<void> => {
      const repository = options.getRepository();
      if (!repository) return;
      const attempt = await attemptOf(repository, scope, attemptRef);
      mainHosted = attempt.mainHosted;
      if (mainHosted) return;
      const source = await sourceOf(repository, open, attempt);
      facts = { ...facts, ...source };
    };
    const keep = (atMs: number, frame: AuditFrame): void => {
      if (frame.final) final = true;
      const { sessionId } = frame;
      if (
        sessionId !== undefined &&
        (!reported || sessionId !== facts.sdkSessionId)
      ) {
        const startedFrom = reported
          ? facts.startedFrom
          : startedFromOf(launch?.session, sessionId, sessions.has(sessionId));
        reported = true;
        remember(sessionId);
        facts = {
          ...facts,
          sdkSessionId: sessionId,
          ...(startedFrom && { startedFrom }),
        };
        save();
      }
      const at = { atMs, pausedMs: pauses.total(atMs) };
      if (!sealed) {
        store.append(turnRunId, at, frame);
        return;
      }
      sealing = sealing
        .then(() => options.sealer?.())
        .then((sealer) => {
          if (!sealer) throw new Error('The audit frames cannot be sealed.');
          const { role: _role, ...unpinned } = frame;
          void _role;
          store.append(turnRunId, at, {
            ...unpinned,
            json: sealFrame(sealer, turnRunId, frame.json),
          });
        })
        .catch((error: unknown) => report(error, 'chat-turn-run-audit:seal'));
    };
    const setWait = (waitId: string, opened: boolean): void => {
      if (phase === 'over' || !pauses.set(waitId, opened, now())) return;
      seenAtMs = now();
      if (phase === 'running') save();
    };
    let contextRead: Promise<void> = Promise.resolve();
    const setContext = (reading: Promise<unknown>): void => {
      if (phase === 'over') return void reading.catch(() => undefined);
      let late: ReturnType<typeof setTimeout> | undefined;
      let open = true;
      contextRead = Promise.race([
        reading.then(
          (event) => {
            const frame = open ? read(event) : undefined;
            if (frame) guarded(() => keep(now(), frame));
          },
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          late = setTimeout(resolve, CONTEXT_READING_MS);
          late.unref?.();
        }),
      ]).finally(() => {
        open = false;
        clearTimeout(late);
      });
    };
    const begin = (startedAtMs: number): void => {
      if (phase !== 'pending') return;
      phase = 'running';
      facts = { ...facts, startedAtMs };
      own.add(turnRunId);
      live.set(turnRunId, {
        wait: setWait,
        context: setContext,
        ready: () => ready,
      });
      save();
      for (const { atMs, frame } of early) keep(atMs, frame);
      early = [];
      described = behind(
        describe()
          .catch((error: unknown) =>
            report(error, 'chat-turn-run-audit:describe'),
          )
          .then(async () => {
            if (mainHosted) {
              phase = 'over';
              live.delete(turnRunId);
              await store.remove(turnRunId);
              return;
            }
            await store.save(facts, trace());
            ready = true;
            announce(facts, 'accepted');
          }),
        'chat-turn-run-audit:describe',
      );
    };
    const storeEnd = async (
      end: NonNullable<ChatTurnRunFacts['end']>,
    ): Promise<void> => {
      await described;
      if (mainHosted) return;
      await contextRead;
      await sealing;
      facts = { ...facts, end };
      try {
        await store.save(facts, trace());
      } catch (error) {
        report(error, 'chat-turn-run-audit:save');
        await new Promise((resolve) =>
          setTimeout(resolve, options.retryMs ?? RETRY_MS),
        );
        await store
          .save(facts, trace())
          .catch((again: unknown) => report(again, 'chat-turn-run-audit:save'));
      }
      live.delete(turnRunId);
      announce(facts, 'ended');
    };
    const finish = (outcome: ChatTurnRunOutcome): void => {
      if (phase !== 'running' || stopping) return;
      const at = now();
      seenAtMs = at;
      const error = !confirmed
        ? NOT_CONFIRMED
        : outcome === 'failed' && !final
          ? AGENT_STOPPED
          : undefined;
      const end = {
        ...timesOf(facts.startedAtMs, at, pauses.total(at)),
        outcome: confirmed ? outcome : ('failed' as const),
        ...(error !== undefined && { error }),
      };
      phase = 'over';
      void behind(storeEnd(end), 'chat-turn-run-audit:save');
    };
    const observe = (event: WorkerAgentTurnEvent): void => {
      if (event.kind === 'wait_opened') setWait(event.waitId, true);
      else if (event.kind === 'wait_resolved') setWait(event.waitId, false);
      if (event.kind !== 'transcript' || phase === 'over') return;
      const frame = read(event.payload);
      if (!frame) return;
      seenAtMs = now();
      if (phase === 'running') keep(seenAtMs, frame);
      else if (early.length < PENDING_LIMIT)
        early.push({ atMs: seenAtMs, frame });
    };
    return {
      ...run,
      frame: (event): void => {
        run.frame(event);
        guarded(() => observe(event));
      },
      accept: (): void => {
        run.accept();
        guarded(() => begin(now()));
      },
      unconfirmed: (): void =>
        guarded(() => {
          confirmed = false;
          begin(openedAtMs);
        }),
      refuse: (): void => {
        run.refuse();
        if (phase === 'pending') phase = 'over';
        early = [];
      },
      drain: (outcome, endStoredByCaller): Promise<void> | undefined => {
        guarded(() => finish(outcome ?? 'failed'));
        return run.drain(outcome, endStoredByCaller);
      },
      incomplete: () => run.incomplete(),
    };
  };

  const recordedEnd = async (
    { scope: { workspaceId, worktreeId, chatId } }: CoreChatTurnRunAudit,
    attemptRef: string,
    repository: Repository,
  ): Promise<{ readonly mainHosted: boolean; readonly outcome?: string }> => {
    if (workspaceId === undefined || worktreeId === undefined)
      return { mainHosted: false };
    const scope = { projectId: workspaceId, worktreeId };
    const { tabsFile } = await repository.getState(
      scope,
      { chatIds: [] },
      { initializeIfMissing: false },
    );
    return tabsFile.tabs.some(({ id }) => id === chatId)
      ? attemptOf(repository, scope, attemptRef)
      : { mainHosted: false };
  };

  const recover = async (
    run: CoreChatTurnRunAudit,
    trace: ChatTurnRunTrace,
  ): Promise<CoreChatTurnRunAudit | undefined> => {
    const repository = options.getRepository();
    if (!repository) return undefined;
    const { mainHosted, outcome } = await recordedEnd(
      run,
      trace.attemptRef,
      repository,
    ).catch((error: unknown) => {
      report(error, 'chat-turn-run-audit:recover');
      return { mainHosted: false, outcome: undefined };
    });
    if (mainHosted) {
      await store.remove(run.turnRunId);
      return undefined;
    }
    return store.finish(run.turnRunId, {
      ...timesOf(run.startedAtMs, trace.seenAtMs, trace.pausedMs),
      outcome:
        RECOVERED_OUTCOMES.find((known) => known === outcome) ?? 'interrupted',
      recovered: true,
    });
  };

  const list = async (
    revision: number | undefined,
  ): Promise<CoreChatTurnRunAudit[]> => {
    const runs: CoreChatTurnRunAudit[] = [];
    for (const { run, trace } of await store.list()) {
      const running = live.get(run.turnRunId);
      if (running) {
        if (running.ready()) runs.push(run);
        continue;
      }
      if (run.end !== null) {
        runs.push(run);
        continue;
      }
      if (stopping || own.has(run.turnRunId)) continue;
      const known = await recover(run, trace).catch((error: unknown) => {
        report(error, 'chat-turn-run-audit:recover');
        return undefined;
      });
      if (known?.end) runs.push(known);
    }
    return runs
      .filter(({ provider }) => provider !== 'ollama' || revision !== undefined)
      .map((run) => {
        if (revision === CORE_CHAT_TURN_RUN_AUDIT_LIST_PAYER_REVISION)
          return run;
        const { payer: _payer, ...older } = run;
        void _payer;
        return older;
      })
      .sort(
        (a, b) =>
          Number(a.end === null) - Number(b.end === null) ||
          a.startedAtMs - b.startedAtMs,
      )
      .slice(0, CORE_CHAT_TURN_RUN_AUDIT_MAX_RUNS);
  };

  const answer = async <T>(work: () => Promise<T>): Promise<T> => {
    if (!admitted) throw unavailable();
    try {
      return await work();
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw unavailable(error);
    }
  };

  const module = defineRuntimeModule({
    name: 'core.daemon.chat-turn-run-audit',
    plane: 'core',
    schemaRevisions: {
      'core.chat.turn.run.audit.list':
        CORE_CHAT_TURN_RUN_AUDIT_LIST_PAYER_REVISION,
    },
    services: [
      {
        name: 'core.daemon.chat-turn-run-audit.records',
        plane: 'core',
        stop: {
          3: (): void => {
            stopping = true;
          },
          6: async (): Promise<void> => {
            while (pending.size > 0) await Promise.all(pending);
            await store.settled();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_CHAT_TURN_RUN_AUDIT_QUERY_DEFINITIONS,
      instructions: CORE_CHAT_TURN_RUN_AUDIT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.turn.run.audit.list': ({ revision }, context) => {
          refuseUnlessDesktopPeer(context.caller);
          return answer(async () => ({ runs: await list(revision) }));
        },
        'core.chat.turn.run.audit.frames': (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          return answer(async () => {
            const page = await store.frames(
              params.turnRunId,
              params.after,
              params.limit,
            );
            if (page)
              return openFrames(
                options.sealer,
                params.turnRunId,
                page,
                (error) => report(error, 'chat-turn-run-audit:open'),
              );
            throw new CanopyOperationError({
              kind: 'not_found',
              code: 'core.chat.turn.run.audit.notFound',
              message: 'The record of this turn is gone.',
              retry: { kind: 'never' },
            });
          });
        },
      },
      instructions: {
        'core.chat.turn.run.audit.ack': (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          return answer(async () => {
            const open = new Set(
              (await store.list()).flatMap(({ run }) =>
                run.end === null || live.has(run.turnRunId)
                  ? [run.turnRunId]
                  : [],
              ),
            );
            const acknowledged = [...new Set(params.turnRunIds)].filter(
              (turnRunId) => !open.has(turnRunId),
            );
            for (const turnRunId of acknowledged) await store.remove(turnRunId);
            return { acknowledged };
          });
        },
      },
      streams: {},
    },
  });

  return {
    audit: {
      record,
      follow: (providerId) => (event) => {
        if (event.kind !== 'transcript') return;
        const sessionId = auditSessionOf(providerId, event.payload);
        if (sessionId !== undefined) remember(sessionId);
      },
      wait: (turnRunId, waitId, open): void => {
        timer.wait(turnRunId, waitId, open);
        waitStatus.wait(turnRunId, waitId, open);
        live.get(turnRunId)?.wait(waitId, open);
      },
      context: (turnRunId, reading): void => {
        const run = live.get(turnRunId);
        if (run) run.context(reading);
        else void reading.catch(() => undefined);
      },
    },
    module,
    scopeRemoved: async ({ projectId, worktreeId }) => {
      if (!admitted) return;
      try {
        let saved: readonly string[] = [worktreeId];
        try {
          saved = worktreeSavedReferences(projectId, worktreeId);
        } catch {}
        await store.strip(
          (scope) =>
            scope.workspaceId === projectId &&
            scope.worktreeId !== undefined &&
            saved.includes(scope.worktreeId),
        );
      } catch (error) {
        report(error, 'chat-turn-run-audit:strip');
      }
    },
  };
}

export const daemonChatTurnAudit = {
  callerGrants: [CORE_CHAT_TURN_RUN_AUDIT_GRANTS.host],
  operations: [
    ...Object.keys(CORE_CHAT_TURN_RUN_AUDIT_QUERY_DEFINITIONS),
    ...Object.keys(CORE_CHAT_TURN_RUN_AUDIT_INSTRUCTION_DEFINITIONS),
  ],
} as const;
