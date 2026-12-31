import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type WorkerAgentSubagentRunResult,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnLaunch,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnRunResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../../runtime/errors';
import { createCanopyDispatcher } from '../../../../runtime/dispatcher';
import { createDirectLocalWorkerTransport } from '../../../../runtime/local-worker-transport';
import { createWorkerExecutorReceipts } from '../../../../runtime/worker-executor-receipts';
import { LocalWorkerExecution, OperationService } from '../../../operations';
import { OperationLedger } from '../../../operations/ledger';
import { AGENT_HOST_QUIT_REASON, quitAgentHost } from '../agent-host-quit';
import { CORE_CHAT_HOST_QUITTING } from '../core-chat-turn-runs';
import {
  AdmittedTurnApprovals,
  CORE_AGENT_SUBAGENT_RUN_KIND,
  CORE_CHAT_APPROVAL_ADMISSION_MISMATCH,
  CORE_CHAT_APPROVAL_POLICY_STALE,
  CORE_CHAT_TURN_RUN_KIND,
  CORE_CHAT_TURN_SERVING_UNAVAILABLE,
  CoreChatTurnRuns,
  CoreSubagentRuns,
  TurnEventOutOfOrderError,
  createWorkerAgentRunHandlers,
  type ChatTurnAcceptedWriter,
  type ChatTurnRunRef,
  type ChatTurnTranscriptPort,
  type CoreChatTurnApprovalAuthority,
  type CoreChatTurnBeginRequest,
  type SubagentExecutionWorker,
  type TurnEventSink,
  type TurnExecutionWorker,
} from '..';

const caller: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'test-core',
  authorityId: 'authority',
  interfaceKind: 'daemon',
  grants: ['worker.agent.execute'],
};
const instructions = WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS;
const definitions = { queries: {}, instructions, streams: {} };
const scope = { workspaceId: 'ws', worktreeId: 'wt', chatId: 'chat' };
type TranscriptEnvelope = Parameters<ChatTurnTranscriptPort>[0];

interface Harness {
  operations: OperationService;
  localWorker: LocalWorkerExecution;
  turns: CoreChatTurnRuns<string>;
  subagents: CoreSubagentRuns;
  close(): void;
}
function compose(
  ledgerPath: string,
  turns: TurnExecutionWorker,
  subagents: SubagentExecutionWorker = {
    run: (params) =>
      Promise.resolve({
        subagentRunId: params.subagentRunId,
        status: 'completed',
      }),
  },
  approvals?: CoreChatTurnApprovalAuthority<string>,
): Harness {
  const runsRef: { current: CoreChatTurnRuns<string> | null } = {
    current: null,
  };
  const receipts = createWorkerExecutorReceipts(instructions);
  const handlers = createWorkerAgentRunHandlers({
    turns,
    subagents,
    sinkFor: (id) => runsRef.current?.sinkFor(id) ?? null,
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core+worker',
    definitions,
    handlers: {
      queries: {},
      instructions: receipts.wrap(handlers.instructions),
      streams: {},
    },
  });
  const operations = new OperationService({
    openLedger: (): OperationLedger => OperationLedger.open(ledgerPath),
  });
  const localWorker = new LocalWorkerExecution({
    operations,
    transport: createDirectLocalWorkerTransport({
      dispatcher,
      instructions,
      caller,
      receipts,
    }),
  });
  const runs = new CoreChatTurnRuns<string>({
    operations,
    localWorker,
    ...(approvals ? { approvals } : {}),
  });
  runsRef.current = runs;
  return {
    operations,
    localWorker,
    turns: runs,
    subagents: new CoreSubagentRuns({ operations, localWorker }),
    close: (): void => {
      operations.close();
      void dispatcher.shutdown();
    },
  };
}
function params(
  overrides: Partial<WorkerAgentTurnRunParams> = {},
): WorkerAgentTurnRunParams {
  return {
    turnRunId: 'run',
    scope,
    turnId: 'message',
    eventNamespace: 'initial',
    providerId: 'claude',
    model: null,
    materializationId: null,
    ...overrides,
  };
}
function request(
  transcript: CoreChatTurnBeginRequest['transcript'] = () => Promise.resolve(),
  overrides: Partial<WorkerAgentTurnRunParams> = {},
): CoreChatTurnBeginRequest {
  return {
    params: params(overrides),
    origin: { kind: 'client', sourceId: 'test' },
    owner: { kind: 'system', id: 'test' },
    transcript,
  };
}
function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let done: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    done = resolve;
  });
  return { promise, resolve: (value) => done(value) };
}
/** A worker the test drives: it exposes the sink and settles on demand. */
function controlledWorker(): {
  worker: TurnExecutionWorker;
  started: Promise<{ sink: TurnEventSink; signal: AbortSignal }>;
  finish(result: WorkerAgentTurnRunResult): void;
  calls: () => number;
} {
  const started = deferred<{ sink: TurnEventSink; signal: AbortSignal }>();
  const finished = deferred<WorkerAgentTurnRunResult>();
  let calls = 0;
  return {
    worker: {
      run: (_params, signal, sink) => {
        calls += 1;
        started.resolve({ sink, signal });
        return finished.promise;
      },
    },
    started: started.promise,
    finish: (result) => finished.resolve(result),
    calls: () => calls,
  };
}
function transcript(
  sequence: number,
  payload: unknown = { type: 'assistant' },
): WorkerAgentTurnEvent {
  return {
    turnRunId: 'run',
    sequence,
    kind: 'transcript',
    format: 'canopy.chat-event.v1',
    terminal: false,
    payload,
  };
}
async function childOf(
  h: Harness,
  parentOperationId: string,
): Promise<unknown> {
  const [delegation] = await h.localWorker.listDelegations(parentOperationId);
  if (!delegation) throw new Error('No dispatch');
  return h.operations.get(delegation.childOperationId);
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'turn-runs-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('records the parent and the worker dispatch before the launch runs', async () => {
  const seen: unknown[] = [];
  const h = compose(join(root, 'ledger.sqlite'), {
    run: async (run) => {
      const { items } = await h.operations.list({ limit: 10 });
      seen.push(
        items.find((item) => item.kind === CORE_CHAT_TURN_RUN_KIND),
        items.find((item) => item.kind === 'worker.agent.turn.run'),
      );
      return { turnRunId: run.turnRunId, eventCount: 0, status: 'completed' };
    },
  });
  try {
    const run = await h.turns.begin(request());
    expect(await run.settled).toMatchObject({ status: 'completed' });
    expect(seen[0]).toMatchObject({
      status: 'running',
      operationId: run.ref.operationId,
      scope,
    });
    expect(seen[1]).toMatchObject({
      status: 'running',
      parentOperationId: run.ref.operationId,
    });
    expect(await h.operations.get(run.ref.operationId)).toMatchObject({
      status: 'completed',
    });
  } finally {
    h.close();
  }
});

it('refuses a second live run for the same chat turn', async () => {
  const control = controlledWorker();
  const h = compose(join(root, 'ledger.sqlite'), control.worker);
  try {
    const first = await h.turns.begin(request());
    await expect(h.turns.begin(request())).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.chat.turnRunActive',
        message: 'This chat turn is already running.',
      },
    });
    expect(
      (await h.operations.list({ kinds: [CORE_CHAT_TURN_RUN_KIND], limit: 10 }))
        .items,
    ).toHaveLength(1);
    const other = await h.turns.begin(
      request(undefined, { turnRunId: 'other', eventNamespace: 'resume' }),
    );
    expect(other.ref.operationId).not.toBe(first.ref.operationId);
    expect(h.turns.findLive(scope, 'message')).toEqual(other.ref);
    control.finish({ turnRunId: 'run', eventCount: 0, status: 'completed' });
    await first.settled;
  } finally {
    h.close();
  }
});

it('findLive keeps an older live namespace when a newer one settles', async () => {
  const finishes = new Map<
    string,
    (result: WorkerAgentTurnRunResult) => void
  >();
  const h = compose(join(root, 'ledger.sqlite'), {
    run: (run) =>
      new Promise((resolve) => {
        finishes.set(run.turnRunId, resolve);
      }),
  });
  const finish = async (turnRunId: string): Promise<void> => {
    for (let attempt = 0; !finishes.has(turnRunId) && attempt < 100; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    finishes.get(turnRunId)?.({
      turnRunId,
      eventCount: 0,
      status: 'completed',
    });
  };
  try {
    const initial = await h.turns.begin(request());
    const resumed = await h.turns.begin(
      request(undefined, { turnRunId: 'resumed', eventNamespace: 'resume' }),
    );
    expect(h.turns.findLive(scope, 'message')).toEqual(resumed.ref);
    await finish('resumed');
    await resumed.settled;
    expect(h.turns.findLive(scope, 'message')).toEqual(initial.ref);
    await finish('run');
    await initial.settled;
    expect(h.turns.findLive(scope, 'message')).toBeNull();
  } finally {
    h.close();
  }
});

it('forwards transcript events in order and refuses gaps', async () => {
  const control = controlledWorker();
  const h = compose(join(root, 'ledger.sqlite'), control.worker);
  const port = jest.fn((event: TranscriptEnvelope): Promise<void> => {
    void event;
    return Promise.resolve();
  });
  try {
    const run = await h.turns.begin(request(port));
    const { sink } = await control.started;
    for (const sequence of [0, 1, 2]) await sink(transcript(sequence));
    expect(port.mock.calls.map(([event]) => event.sequence)).toEqual([0, 1, 2]);
    await expect(sink(transcript(4))).rejects.toBeInstanceOf(
      TurnEventOutOfOrderError,
    );
    expect(port).toHaveBeenCalledTimes(3);
    control.finish({ turnRunId: 'run', eventCount: 3, status: 'completed' });
    await run.settled;
  } finally {
    h.close();
  }
});

it("the run's outcome comes from the terminal envelope, never from the payload", async () => {
  const control = controlledWorker();
  const h = compose(join(root, 'ledger.sqlite'), control.worker);
  try {
    const run = await h.turns.begin(request());
    const { sink } = await control.started;
    await sink(transcript(0, { type: 'result', is_error: true }));
    await sink({
      turnRunId: 'run',
      sequence: 1,
      kind: 'terminal',
      outcome: 'completed',
    });
    control.finish({ turnRunId: 'run', eventCount: 2, status: 'completed' });
    expect(await run.settled).toMatchObject({
      status: 'completed',
      eventCount: 2,
    });
    expect(await h.operations.get(run.ref.operationId)).toMatchObject({
      status: 'completed',
    });
  } finally {
    h.close();
  }
});

it('core.operation.cancel stops the exact turn once and settles cancelled', async () => {
  const started = deferred();
  let aborts = 0;
  const h = compose(join(root, 'ledger.sqlite'), {
    run: (run, signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborts += 1;
          resolve({
            turnRunId: run.turnRunId,
            eventCount: 0,
            status: 'cancelled',
          });
        });
        started.resolve();
      }),
  });
  try {
    const run = await h.turns.begin(request());
    await started.promise;
    for (const requestedBy of ['first', 'second'])
      await h.operations.cancel(run.ref.operationId, {
        reason: 'Stop',
        requestedBy,
      });
    expect(await run.settled).toMatchObject({ status: 'cancelled' });
    expect(aborts).toBe(1);
    expect(await h.operations.get(run.ref.operationId)).toMatchObject({
      status: 'cancelled',
    });
    expect(await childOf(h, run.ref.operationId)).toMatchObject({
      status: 'cancelled',
    });
  } finally {
    h.close();
  }
});

it('a wait keeps the run running and reaches the observer once', async () => {
  const control = controlledWorker();
  const h = compose(join(root, 'ledger.sqlite'), control.worker);
  const opened = jest.fn();
  const resolved = jest.fn();
  h.turns.observeWaits({ opened, resolved });
  try {
    const run = await h.turns.begin(request());
    const { sink } = await control.started;
    for (const sequence of [0, 1])
      await sink({
        turnRunId: 'run',
        sequence,
        kind: 'wait_opened',
        waitId: 'wait',
        waitKind: 'approval',
      });
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledWith(run.ref, {
      waitId: 'wait',
      waitKind: 'approval',
    });
    expect(await h.operations.get(run.ref.operationId)).toMatchObject({
      status: 'running',
    });
    control.finish({ turnRunId: 'run', eventCount: 2, status: 'completed' });
    await run.settled;
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(resolved).toHaveBeenCalledWith(run.ref, {
      waitId: 'wait',
      resolution: 'cancelled',
    });
  } finally {
    h.close();
  }
});

it("CAN-9909 S2: a question wait's body reaches the observer, and answerWait is a keyed control child of the run", async () => {
  const control = controlledWorker();
  const h = compose(join(root, 'ledger.sqlite'), control.worker);
  const opened = jest.fn();
  h.turns.observeWaits({ opened, resolved: jest.fn() });
  try {
    const run = await h.turns.begin(request());
    const { sink } = await control.started;
    const question = { questions: [{ question: 'Which?' }], toolUseId: 't' };
    await sink({
      turnRunId: 'run',
      sequence: 0,
      kind: 'wait_opened',
      waitId: 'wait',
      waitKind: 'question',
      question,
    });
    expect(opened).toHaveBeenCalledWith(run.ref, {
      waitId: 'wait',
      waitKind: 'question',
      question,
    });
    // Only the control child is stubbed; the run was dispatched for real.
    const dispatch = jest
      .spyOn(h.localWorker, 'dispatch')
      .mockResolvedValue(
        {} as Awaited<ReturnType<typeof h.localWorker.dispatch>>,
      );
    const response = { kind: 'answer' as const, answers: { '0': {} } };
    await h.turns.answerWait('run', 'wait', response, 'command-1');
    expect(dispatch).toHaveBeenCalledWith({
      parentOperationId: run.ref.operationId,
      operation: 'worker.agent.turn.control',
      params: {
        turnRunId: 'run',
        control: { kind: 'answerWait', waitId: 'wait', response },
      },
      idempotencyKey: 'command-1',
    });
    expect(h.turns.answerWait('other', 'wait', response, 'k')).toBeNull();
    dispatch.mockRestore();
    control.finish({ turnRunId: 'run', eventCount: 1, status: 'completed' });
    await run.settled;
  } finally {
    h.close();
  }
});

it('late transcript frames still reach the transcript port after settlement', async () => {
  const control = controlledWorker();
  const h = compose(join(root, 'ledger.sqlite'), control.worker);
  const port = jest.fn((event: TranscriptEnvelope): Promise<void> => {
    void event;
    return Promise.resolve();
  });
  try {
    const run = await h.turns.begin(request(port));
    const { sink } = await control.started;
    await sink({
      turnRunId: 'run',
      sequence: 0,
      kind: 'terminal',
      outcome: 'completed',
    });
    control.finish({ turnRunId: 'run', eventCount: 1, status: 'completed' });
    await run.settled;
    await sink(transcript(1, { type: 'late' }));
    await sink({
      turnRunId: 'run',
      sequence: 2,
      kind: 'terminal',
      outcome: 'failed',
    });
    expect(port).toHaveBeenCalledTimes(1);
    expect(port.mock.calls[0]?.[0].payload).toEqual({ type: 'late' });
    expect(await h.operations.get(run.ref.operationId)).toMatchObject({
      status: 'completed',
    });
    expect(h.turns.sinkFor('run')).toBeNull();
  } finally {
    h.close();
  }
});

it('a restart finds an unfinished turn run lost and replays nothing', async () => {
  const control = controlledWorker();
  const ledgerPath = join(root, 'ledger.sqlite');
  const before = compose(ledgerPath, control.worker);
  const run = await before.turns.begin(request());
  await control.started;
  before.close();
  const after = compose(ledgerPath, control.worker);
  try {
    await after.operations.whenReconciled();
    expect(await after.operations.get(run.ref.operationId)).toMatchObject({
      status: 'failed',
      error: { code: 'core.operation.interrupted' },
      restart: { class: 'lost', disposition: 'lost' },
    });
    expect(await childOf(after, run.ref.operationId)).toMatchObject({
      status: 'failed',
      restart: { class: 'lost', disposition: 'lost' },
    });
    expect(control.calls()).toBe(1);
  } finally {
    control.finish({ turnRunId: 'run', eventCount: 0, status: 'completed' });
    await run.settled;
    after.close();
  }
});

describe('a completed worker result reporting cancelled settles the child cancelled', () => {
  it('for worker.agent.turn.run', async () => {
    const h = compose(join(root, 'ledger.sqlite'), {
      run: (run) =>
        Promise.resolve({
          turnRunId: run.turnRunId,
          eventCount: 0,
          status: 'cancelled',
        }),
    });
    try {
      const run = await h.turns.begin(request());
      expect(await run.settled).toMatchObject({ status: 'cancelled' });
      const cancelled = {
        turnRunId: 'run',
        eventCount: 0,
        status: 'cancelled',
      };
      expect(await childOf(h, run.ref.operationId)).toMatchObject({
        status: 'cancelled',
        outcome: cancelled,
      });
      const replay = await h.localWorker.dispatch({
        parentOperationId: run.ref.operationId,
        operation: 'worker.agent.turn.run',
        params: request().params,
        idempotencyKey: 'run',
      });
      expect(replay).toMatchObject({ replayed: true, result: cancelled });
    } finally {
      h.close();
    }
  });

  it('for worker.agent.subagent.run', async () => {
    const h = compose(join(root, 'ledger.sqlite'), controlledWorker().worker, {
      run: (run): Promise<WorkerAgentSubagentRunResult> =>
        Promise.resolve({
          subagentRunId: run.subagentRunId,
          status: 'cancelled',
        }),
    });
    try {
      const run = await h.subagents.begin({
        params: {
          subagentRunId: 'sub',
          delegationId: 'delegation',
          runGeneration: 1,
          harnessId: 'local-delegation-claude-v1',
          scope,
        },
        origin: { kind: 'system', sourceId: 'subagent:test' },
        owner: { kind: 'system', id: 'test' },
        parentOperationId: null,
      });
      expect(await run.settled).toMatchObject({ status: 'cancelled' });
      expect(
        (
          await h.operations.list({
            kinds: [CORE_AGENT_SUBAGENT_RUN_KIND],
            limit: 10,
          })
        ).items[0],
      ).toMatchObject({ status: 'cancelled' });
      expect(await childOf(h, run.ref.operationId)).toMatchObject({
        status: 'cancelled',
        outcome: { subagentRunId: 'sub', status: 'cancelled' },
      });
    } finally {
      h.close();
    }
  });
});

describe('CAN-9139 quit order: record every running turn before any stops', () => {
  const chatScope = (chatId: string): typeof scope => ({ ...scope, chatId });
  const turnRequest = (
    chatId: string,
    turnId: string,
  ): CoreChatTurnBeginRequest =>
    request(undefined, {
      turnRunId: `run-${chatId}`,
      scope: chatScope(chatId),
      turnId,
    });
  const noAbandon = (): Promise<void> =>
    Promise.reject(new Error('A recorded quit never abandons a run.'));

  /** Runs until its signal aborts, logging the stop. */
  function stoppableWorker(log: string[]): {
    worker: TurnExecutionWorker;
    started(count: number): Promise<void>;
  } {
    let running = 0;
    const waiters: Array<{ count: number; resolve: () => void }> = [];
    return {
      worker: {
        run: (params, signal) => {
          running += 1;
          for (const waiter of waiters.filter((w) => w.count <= running))
            waiter.resolve();
          return new Promise<WorkerAgentTurnRunResult>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                log.push(`stopped ${params.scope.chatId}`);
                resolve({
                  turnRunId: params.turnRunId,
                  eventCount: 0,
                  status: 'cancelled',
                });
              },
              { once: true },
            );
          });
        },
      },
      started: (count) =>
        running >= count
          ? Promise.resolve()
          : new Promise<void>((resolve) => waiters.push({ count, resolve })),
    };
  }

  it('records each running turn with its user message id before any run stops, then cancels each as desktop_quit', async () => {
    const log: string[] = [];
    const control = stoppableWorker(log);
    const h = compose(join(root, 'ledger.sqlite'), control.worker);
    try {
      const one = await h.turns.begin(turnRequest('chat-1', 'user-1'));
      const two = await h.turns.begin(turnRequest('chat-2', 'user-2'));
      await control.started(2);
      const recorded: unknown[] = [];
      const result = await quitAgentHost({
        runs: h.turns,
        operations: h.operations,
        requestedBy: 'host',
        abandon: noAbandon,
        recorder: {
          record: (turns) => {
            log.push('recorded');
            recorded.push([...turns]);
            return Promise.resolve();
          },
        },
      });
      expect(result.record).toBe('recorded');
      expect(recorded).toEqual([
        [
          { scope: chatScope('chat-1'), interruptedUserMessageId: 'user-1' },
          { scope: chatScope('chat-2'), interruptedUserMessageId: 'user-2' },
        ],
      ]);
      expect(await one.settled).toMatchObject({ status: 'cancelled' });
      expect(await two.settled).toMatchObject({ status: 'cancelled' });
      expect(log[0]).toBe('recorded');
      expect(log.slice(1).sort()).toEqual(['stopped chat-1', 'stopped chat-2']);
      expect(await h.operations.get(one.ref.operationId)).toMatchObject({
        status: 'cancelled',
        cancellation: { reason: AGENT_HOST_QUIT_REASON, requestedBy: 'host' },
      });
    } finally {
      h.close();
    }
  });

  it('records a turn still being admitted when the quit starts, and refuses a turn begun after it', async () => {
    const log: string[] = [];
    const control = stoppableWorker(log);
    const h = compose(join(root, 'ledger.sqlite'), control.worker);
    try {
      const admitting = h.turns.begin(turnRequest('chat-1', 'user-1'));
      const quit = quitAgentHost({
        runs: h.turns,
        operations: h.operations,
        requestedBy: 'host',
        abandon: noAbandon,
        recorder: {
          record: (turns) => {
            log.push(`recorded ${turns.length}`);
            return Promise.resolve();
          },
        },
      });
      const late = h.turns.begin(turnRequest('chat-2', 'user-2')).then(
        () => null,
        (error: unknown) => error,
      );
      const run = await admitting;
      const result = await quit;
      expect(await late).toMatchObject({
        payload: { kind: 'unavailable', code: CORE_CHAT_HOST_QUITTING },
      });
      expect(result.interrupted).toEqual([
        { scope: chatScope('chat-1'), interruptedUserMessageId: 'user-1' },
      ]);
      expect(await run.settled).toMatchObject({ status: 'cancelled' });
      expect(log[0]).toBe('recorded 1');
    } finally {
      h.close();
    }
  });

  it('abandons every run and cancels none when the record fails, so each turn stays running in the ledger for reconciliation', async () => {
    const log: string[] = [];
    const control = stoppableWorker(log);
    const h = compose(join(root, 'ledger.sqlite'), control.worker);
    try {
      const run = await h.turns.begin(turnRequest('chat-1', 'user-1'));
      await control.started(1);
      const errors: string[] = [];
      const abandoned: string[] = [];
      const result = await quitAgentHost({
        runs: h.turns,
        operations: h.operations,
        requestedBy: 'host',
        abandon: (ref) => {
          abandoned.push(ref.scope.chatId);
          return Promise.resolve();
        },
        recorder: {
          record: () => Promise.reject(new Error('owner unavailable')),
        },
        onError: (_error, context) => errors.push(context),
      });
      expect(result).toMatchObject({ record: 'failed' });
      expect(errors).toEqual(['agent host quit record']);
      expect(abandoned).toEqual(['chat-1']);
      expect(log).toEqual([]);
      expect(await h.operations.get(run.ref.operationId)).toMatchObject({
        status: 'running',
      });
      await h.operations.cancel(run.ref.operationId, {
        reason: 'test cleanup',
        requestedBy: 'test',
      });
      await run.settled;
    } finally {
      h.close();
    }
  });

  it('abandons every run when the record misses its deadline, and its late answer cancels nothing', async () => {
    const log: string[] = [];
    const control = stoppableWorker(log);
    const h = compose(join(root, 'ledger.sqlite'), control.worker);
    try {
      const run = await h.turns.begin(turnRequest('chat-1', 'user-1'));
      await control.started(1);
      let answer: () => void = () => undefined;
      const abandoned: string[] = [];
      const result = await quitAgentHost({
        runs: h.turns,
        operations: h.operations,
        requestedBy: 'host',
        deadlineMs: 50,
        abandon: (ref) => {
          abandoned.push(ref.scope.chatId);
          return Promise.resolve();
        },
        recorder: {
          record: () =>
            new Promise<void>((resolve) => {
              answer = resolve;
            }),
        },
      });
      expect(result).toMatchObject({ record: 'timed_out' });
      expect(abandoned).toEqual(['chat-1']);
      answer();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(log).toEqual([]);
      expect(await h.operations.get(run.ref.operationId)).toMatchObject({
        status: 'running',
      });
      await h.operations.cancel(run.ref.operationId, {
        reason: 'test cleanup',
        requestedBy: 'test',
      });
      await run.settled;
    } finally {
      h.close();
    }
  });
});

describe('a served turn has the core as its one accepted-marker writer (CAN-9113)', () => {
  const servedLaunch: WorkerAgentTurnLaunch = {
    format: 'canopy.agent-turn-launch.v1',
    cwdRootId: 'root',
    repoId: null,
    surface: 'pipeline_editor',
    executionHarness: 'claude',
    model: {
      selectedModelId: null,
      thinkingLevel: null,
      speed: null,
      contextWindow: null,
    },
    mode: { planMode: false, codexProposalMode: null },
    approval: { mode: 'ask', policyRevision: 3, admissionId: 'admission' },
    session: {
      providerSessionId: null,
      reconstructionSeedId: null,
      fork: null,
    },
    instructions: {
      systemPromptAppend: null,
      globalInstructionsBlock: null,
      globalInstructionsSnapshot: null,
    },
    capabilities: {
      applyGlobalPluginDefaults: null,
      deferredToolsAllowed: true,
      codeGraphToolsAdvertised: null,
      rtkEnabled: false,
    },
    delegation: null,
    codex: null,
    executionContext: null,
    billing: {
      routes: [],
      subscriptionOverride: null,
      accountProxy: null,
      requiredAccountProxyConnectionId: null,
    },
    prompt: { messageId: 'message', blocks: [{ type: 'text', text: 'Hi' }] },
  };
  const admitted = {
    admissionId: 'admission',
    policyRevision: 3,
    admitted: 'rules',
  };
  function authority(
    revision = 3,
    staleWithout = false,
  ): CoreChatTurnApprovalAuthority<string> {
    return {
      currentRevision: () => revision,
      admitted: new AdmittedTurnApprovals<string>(),
      ...(staleWithout ? { onStaleLaunch: 'dispatch-without' as const } : {}),
    };
  }
  function composeServed(
    worker: TurnExecutionWorker,
    options: {
      approvals: CoreChatTurnApprovalAuthority<string>;
      acceptedWriter?: ChatTurnAcceptedWriter;
    },
  ): {
    turns: CoreChatTurnRuns<string>;
    operations: OperationService;
    writer: ChatTurnAcceptedWriter | undefined;
    close(): void;
  } {
    const runsRef: { current: CoreChatTurnRuns<string> | null } = {
      current: null,
    };
    const receipts = createWorkerExecutorReceipts(instructions);
    const handlers = createWorkerAgentRunHandlers({
      turns: worker,
      subagents: {
        run: (params) =>
          Promise.resolve({
            subagentRunId: params.subagentRunId,
            status: 'completed',
          }),
      },
      sinkFor: (id) => runsRef.current?.sinkFor(id) ?? null,
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions,
      handlers: {
        queries: {},
        instructions: receipts.wrap(handlers.instructions),
        streams: {},
      },
    });
    const operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(root, 'ledger.sqlite')),
    });
    const localWorker = new LocalWorkerExecution({
      operations,
      transport: createDirectLocalWorkerTransport({
        dispatcher,
        instructions,
        caller,
        receipts,
      }),
    });
    const turns = new CoreChatTurnRuns<string>({
      operations,
      localWorker,
      approvals: options.approvals,
    });
    runsRef.current = turns;
    return {
      turns,
      operations,
      writer: options.acceptedWriter,
      close: (): void => {
        operations.close();
        void dispatcher.shutdown();
      },
    };
  }
  function servedRequest(
    acceptedWriter?: ChatTurnAcceptedWriter,
  ): CoreChatTurnBeginRequest<string> {
    return {
      ...(acceptedWriter ? { acceptedWriter } : {}),
      params: {
        turnRunId: 'run',
        scope,
        turnId: 'message',
        eventNamespace: 'initial',
        providerId: 'claude',
        model: null,
        materializationId: null,
        launch: servedLaunch,
      },
      origin: { kind: 'client', sourceId: 'test' },
      owner: { kind: 'system', id: 'test' },
      transcript: () => Promise.resolve(),
      approval: admitted,
      serving: { hostMembers: { assistantMode: 'pipeline-editor' } },
    };
  }
  const neverRuns = (calls: { count: number }): TurnExecutionWorker => ({
    run: (run) => {
      calls.count += 1;
      return Promise.resolve({
        turnRunId: run.turnRunId,
        eventCount: 0,
        status: 'completed',
      });
    },
  });

  it('writes the accepted marker exactly once, and serves the host members only while the run is live', async () => {
    const written: Array<[ChatTurnRunRef, string]> = [];
    const seen: unknown[] = [];
    const ref: { turns?: CoreChatTurnRuns<string> } = {};
    const h = composeServed(
      {
        run: async (run, _signal, sink) => {
          seen.push(ref.turns?.servingFor(run.turnRunId)?.hostMembers);
          await sink({
            kind: 'accepted',
            turnRunId: run.turnRunId,
            sequence: 0,
          });
          await sink({
            kind: 'accepted',
            turnRunId: run.turnRunId,
            sequence: 1,
          });
          return {
            turnRunId: run.turnRunId,
            eventCount: 2,
            status: 'completed',
          };
        },
      },
      {
        approvals: authority(),
        acceptedWriter: (run, providerId) => {
          written.push([run, providerId]);
          return Promise.resolve();
        },
      },
    );
    ref.turns = h.turns;
    try {
      const run = await h.turns.begin(servedRequest(h.writer));
      await expect(run.settled).resolves.toMatchObject({ status: 'completed' });
      expect(written.map(([r, provider]) => [r.turnRunId, provider])).toEqual([
        ['run', 'claude'],
      ]);
      expect(seen).toEqual([{ assistantMode: 'pipeline-editor' }]);
      expect(h.turns.servingFor('run')).toBeNull();
    } finally {
      h.close();
    }
  });

  it('a staged turn leaves the accepted marker to the host', async () => {
    const written: string[] = [];
    const h = composeServed(
      {
        run: async (run, _signal, sink) => {
          await sink({
            kind: 'accepted',
            turnRunId: run.turnRunId,
            sequence: 0,
          });
          return {
            turnRunId: run.turnRunId,
            eventCount: 1,
            status: 'completed',
          };
        },
      },
      {
        approvals: authority(),
        acceptedWriter: (run) => {
          written.push(run.turnRunId);
          return Promise.resolve();
        },
      },
    );
    try {
      const { serving: _serving, ...staged } = servedRequest(h.writer);
      void _serving;
      const run = await h.turns.begin(staged);
      await expect(run.settled).resolves.toMatchObject({ status: 'completed' });
      expect(written).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('is refused before any operation when its request carries no accepted writer', async () => {
    const calls = { count: 0 };
    const h = composeServed(neverRuns(calls), { approvals: authority() });
    try {
      await expect(
        h.turns.begin(servedRequest(h.writer)),
      ).rejects.toMatchObject({
        payload: { code: CORE_CHAT_TURN_SERVING_UNAVAILABLE },
      });
      const { items } = await h.operations.list({ limit: 10 });
      expect(
        items.filter((item) => item.kind === CORE_CHAT_TURN_RUN_KIND),
      ).toEqual([]);
      expect(calls.count).toBe(0);
    } finally {
      h.close();
    }
  });

  it('is never dispatched without its launch: a moved revision is refused even under dispatch-without', async () => {
    const calls = { count: 0 };
    const h = composeServed(neverRuns(calls), {
      approvals: authority(4, true),
      acceptedWriter: () => Promise.resolve(),
    });
    try {
      await expect(
        h.turns.begin(servedRequest(h.writer)),
      ).rejects.toMatchObject({
        payload: { code: CORE_CHAT_APPROVAL_POLICY_STALE },
      });
      expect(calls.count).toBe(0);
    } finally {
      h.close();
    }
  });

  // A pending `accepted` would leave the served dispatch waiting forever.
  async function settledWithin<T>(
    promise: Promise<T> | undefined,
  ): Promise<T | 'still pending'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise ?? Promise.resolve('still pending' as const),
        new Promise<'still pending'>((resolve) => {
          timer = setTimeout(() => resolve('still pending'), 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  it("resolves a served run's accepted once the core has written its marker, before the run ends", async () => {
    const order: string[] = [];
    let finishRun: () => void = () => undefined;
    const runHeld = new Promise<void>((resolve) => {
      finishRun = resolve;
    });
    const h = composeServed(
      {
        run: async (run, _signal, sink) => {
          await sink({
            kind: 'accepted',
            turnRunId: run.turnRunId,
            sequence: 0,
          });
          await runHeld;
          return {
            turnRunId: run.turnRunId,
            eventCount: 1,
            status: 'completed',
          };
        },
      },
      {
        approvals: authority(),
        acceptedWriter: () => {
          order.push('marker');
          return Promise.resolve();
        },
      },
    );
    try {
      const run = await h.turns.begin(servedRequest(h.writer));
      await expect(settledWithin(run.accepted)).resolves.toBe('accepted');
      order.push('accepted');
      expect(order).toEqual(['marker', 'accepted']);
      finishRun();
      await expect(run.settled).resolves.toMatchObject({ status: 'completed' });
    } finally {
      h.close();
    }
  });

  it('counts a served turn accepted only once its marker is durable, and a failed write never reads as accepted', async () => {
    let writes = 0;
    const writeFailure = new Error('The marker was not written.');
    const h = composeServed(
      {
        run: async (run, _signal, sink) => {
          await sink({
            kind: 'accepted',
            turnRunId: run.turnRunId,
            sequence: 0,
          });
          await sink({
            kind: 'accepted',
            turnRunId: run.turnRunId,
            sequence: 1,
          });
          return {
            turnRunId: run.turnRunId,
            eventCount: 2,
            status: 'completed',
          };
        },
      },
      {
        approvals: authority(),
        acceptedWriter: () => {
          writes += 1;
          return writes === 1
            ? Promise.reject(writeFailure)
            : Promise.resolve();
        },
      },
    );
    try {
      const run = await h.turns.begin(servedRequest(h.writer));
      await expect(settledWithin(run.accepted)).resolves.toEqual({
        status: 'accept_failed',
        error: writeFailure,
      });
      await run.settled;
      expect(writes).toBe(2);
    } finally {
      h.close();
    }
  });

  it('writes no marker for a served run that has settled, even when a late accepted envelope arrives', async () => {
    let writes = 0;
    let late: (() => Promise<void>) | undefined;
    const controller = new AbortController();
    const h = composeServed(
      {
        run: async (run, signal, sink) => {
          await sink({
            kind: 'accepted',
            turnRunId: run.turnRunId,
            sequence: 0,
          });
          late = (): Promise<void> =>
            sink({ kind: 'accepted', turnRunId: run.turnRunId, sequence: 1 });
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            turnRunId: run.turnRunId,
            eventCount: 1,
            status: 'cancelled',
          };
        },
      },
      {
        approvals: authority(),
        acceptedWriter: () => {
          writes += 1;
          return Promise.reject(new Error('The marker was not written.'));
        },
      },
    );
    try {
      const run = await h.turns.begin(servedRequest(h.writer), {
        signal: controller.signal,
      });
      await expect(settledWithin(run.accepted)).resolves.toMatchObject({
        status: 'accept_failed',
      });
      controller.abort();
      await run.settled;
      await late?.();
      expect(writes).toBe(1);
    } finally {
      h.close();
    }
  });

  it('a served cancellation settles accepted without writing a marker (CAN-9909)', async () => {
    /** Aborts during admission or inside the post-admit revision check; the caller's ledger cancel is held until the end. */
    async function cancelledServed(
      stopDuring: 'admission' | 'revalidation',
    ): Promise<void> {
      const controller = new AbortController();
      let reads = 0;
      const approvals: CoreChatTurnApprovalAuthority<string> = {
        ...authority(),
        currentRevision: (): number => {
          reads += 1;
          // The second read is the post-admit check; the revision is unchanged.
          if (stopDuring === 'revalidation' && reads === 2) controller.abort();
          return 3;
        },
      };
      let runs = 0;
      const marker = jest.fn(() => Promise.resolve());
      const h = composeServed(
        {
          run: async (run, _signal, sink) => {
            runs += 1;
            await sink({
              kind: 'accepted',
              turnRunId: run.turnRunId,
              sequence: 0,
            });
            return {
              turnRunId: run.turnRunId,
              eventCount: 1,
              status: 'completed',
            };
          },
        },
        { approvals, acceptedWriter: marker },
      );
      const admitted = deferred();
      const admitGate = deferred();
      const admit = h.operations.admit.bind(h.operations);
      jest.spyOn(h.operations, 'admit').mockImplementation(async (input) => {
        admitted.resolve();
        await admitGate.promise;
        return admit(input);
      });
      const cancelHeld = deferred();
      const cancel = h.operations.cancel.bind(h.operations);
      jest.spyOn(h.operations, 'cancel').mockImplementation(async (...args) => {
        await cancelHeld.promise;
        return cancel(...args);
      });
      try {
        const begun = h.turns.begin(servedRequest(h.writer), {
          signal: controller.signal,
        });
        await admitted.promise;
        if (stopDuring === 'admission') controller.abort();
        admitGate.resolve();
        const run = await begun;
        const settled = await settledWithin(run.settled);
        expect(settled).toEqual({
          status: 'cancelled',
          ref: run.ref,
          eventCount: null,
        });
        await expect(settledWithin(run.accepted)).resolves.toEqual(settled);
        expect(runs).toBe(0);
        expect(marker).not.toHaveBeenCalled();
        expect(approvals.admitted.size).toBe(0);
        expect(h.turns.servingFor('run')).toBeNull();
        expect(h.turns.sinkFor('run')).toBeNull();
        expect(h.turns.isAdmitting(scope, 'message')).toBe(false);
        expect(await h.operations.get(run.ref.operationId)).toMatchObject({
          status: 'cancelled',
        });
        expect(await h.operations.listDelegations(run.ref.operationId)).toEqual(
          [],
        );
      } finally {
        cancelHeld.resolve();
        h.close();
      }
    }
    await cancelledServed('admission');
    await cancelledServed('revalidation');
  });

  it("a served run that fails or is stopped before acceptance resolves accepted to the run's own result, never leaving it pending", async () => {
    const failing = composeServed(
      { run: () => Promise.reject(new Error('The session did not start.')) },
      { approvals: authority(), acceptedWriter: () => Promise.resolve() },
    );
    try {
      const run = await failing.turns.begin(servedRequest(failing.writer));
      await expect(settledWithin(run.accepted)).resolves.toMatchObject({
        status: 'failed',
      });
    } finally {
      failing.close();
    }
    const controller = new AbortController();
    const cancelled = composeServed(
      {
        run: (_run, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new Error('The turn was stopped.')),
            );
          }),
      },
      { approvals: authority(), acceptedWriter: () => Promise.resolve() },
    );
    try {
      const run = await cancelled.turns.begin(servedRequest(cancelled.writer), {
        signal: controller.signal,
      });
      controller.abort();
      const outcome = await settledWithin(run.accepted);
      expect(outcome).not.toBe('still pending');
      expect(outcome).not.toBe('accepted');
      await expect(run.settled).resolves.toEqual(outcome);
    } finally {
      cancelled.close();
    }
  });
});

describe('a launch names the approval core admitted it against (CAN-6995)', () => {
  const launch: WorkerAgentTurnLaunch = {
    format: 'canopy.agent-turn-launch.v1',
    cwdRootId: 'root',
    repoId: null,
    surface: 'worktree',
    executionHarness: 'claude',
    model: {
      selectedModelId: null,
      thinkingLevel: 'high',
      speed: null,
      contextWindow: null,
    },
    mode: { planMode: false, codexProposalMode: null },
    approval: { mode: 'ask', policyRevision: 3, admissionId: 'admission' },
    session: {
      providerSessionId: null,
      reconstructionSeedId: null,
      fork: null,
    },
    instructions: {
      systemPromptAppend: null,
      globalInstructionsBlock: null,
      globalInstructionsSnapshot: null,
    },
    capabilities: {
      applyGlobalPluginDefaults: true,
      deferredToolsAllowed: true,
      codeGraphToolsAdvertised: false,
      rtkEnabled: false,
    },
    delegation: {
      surface: 'worktree-chat',
      mode: 'explicit-only',
      maxConcurrent: 3,
      maxDepth: 2,
      lifetimeLimit: null,
    },
    codex: null,
    executionContext: null,
    billing: {
      routes: [{ kind: 'ai_credits', routeId: 'route' }],
      subscriptionOverride: false,
      accountProxy: null,
      requiredAccountProxyConnectionId: null,
    },
    prompt: {
      messageId: 'message',
      blocks: [{ type: 'text', text: 'Fix the bug' }],
    },
  };
  const admitted = {
    admissionId: 'admission',
    policyRevision: 3,
    admitted: 'rules',
  };
  function authority(
    revision: () => number,
  ): CoreChatTurnApprovalAuthority<string> {
    return {
      currentRevision: revision,
      admitted: new AdmittedTurnApprovals<string>(),
    };
  }
  const completes: TurnExecutionWorker = {
    run: (run) =>
      Promise.resolve({
        turnRunId: run.turnRunId,
        eventCount: 0,
        status: 'completed',
      }),
  };
  async function parentRuns(h: Harness): Promise<unknown[]> {
    const { items } = await h.operations.list({ limit: 10 });
    return items.filter((item) => item.kind === CORE_CHAT_TURN_RUN_KIND);
  }

  it('the serving host reads the admitted approval only for its own turn, until the run settles', async () => {
    const approvals = authority(() => 3);
    const reads: (string | null)[] = [];
    const h = compose(
      join(root, 'ledger.sqlite'),
      {
        run: (run, signal, sink) => {
          reads.push(
            approvals.admitted.read('admission', {
              turnRunId: run.turnRunId,
              scope: run.scope,
            }),
            approvals.admitted.read('admission', {
              turnRunId: 'another-run',
              scope: run.scope,
            }),
          );
          return completes.run(run, signal, sink);
        },
      },
      undefined,
      approvals,
    );
    try {
      const run = await h.turns.begin({
        ...request(undefined, { launch }),
        approval: admitted,
      });
      await expect(run.settled).resolves.toMatchObject({ status: 'completed' });
      expect(reads).toEqual(['rules', null]);
      expect(approvals.admitted.size).toBe(0);
    } finally {
      h.close();
    }
  });

  it('a stale policy revision is refused before any operation is admitted or dispatched', async () => {
    const approvals = authority(() => 4);
    const worker = controlledWorker();
    const h = compose(
      join(root, 'ledger.sqlite'),
      worker.worker,
      undefined,
      approvals,
    );
    try {
      await expect(
        h.turns.begin({
          ...request(undefined, { launch }),
          approval: admitted,
        }),
      ).rejects.toMatchObject({
        payload: { code: CORE_CHAT_APPROVAL_POLICY_STALE },
      });
      await expect(parentRuns(h)).resolves.toEqual([]);
      expect(worker.calls()).toBe(0);
      expect(approvals.admitted.size).toBe(0);
    } finally {
      h.close();
    }
  });

  it('a revision that moves while the turn is admitted fails the turn before dispatch', async () => {
    let reads = 0;
    const approvals = authority(() => (reads++ === 0 ? 3 : 4));
    const worker = controlledWorker();
    const h = compose(
      join(root, 'ledger.sqlite'),
      worker.worker,
      undefined,
      approvals,
    );
    try {
      await expect(
        h.turns.begin({
          ...request(undefined, { launch }),
          approval: admitted,
        }),
      ).rejects.toMatchObject({
        payload: { code: CORE_CHAT_APPROVAL_POLICY_STALE },
      });
      await expect(parentRuns(h)).resolves.toMatchObject([
        { status: 'failed', error: { code: CORE_CHAT_APPROVAL_POLICY_STALE } },
      ]);
      expect(worker.calls()).toBe(0);
      expect(approvals.admitted.size).toBe(0);
    } finally {
      h.close();
    }
  });

  it('with dispatch-without, a stale launch is dispatched without it, before or after admission (CAN-6995)', async () => {
    let reads = 0;
    const movesWhileAdmitted = (): number => (reads++ === 0 ? 3 : 4);
    const outcomes: unknown[] = [];
    for (const revision of [(): number => 4, movesWhileAdmitted]) {
      const approvals: CoreChatTurnApprovalAuthority<string> = {
        ...authority(revision),
        onStaleLaunch: 'dispatch-without',
      };
      const served: unknown[] = [];
      const h = compose(
        join(root, `ledger-${outcomes.length}.sqlite`),
        {
          run: (run, signal, sink) => {
            served.push({
              launch: 'launch' in run,
              admitted: approvals.admitted.size,
            });
            return completes.run(run, signal, sink);
          },
        },
        undefined,
        approvals,
      );
      try {
        const run = await h.turns.begin({
          ...request(undefined, { launch }),
          approval: admitted,
        });
        outcomes.push({ ...(await run.settled), served });
      } finally {
        h.close();
      }
    }
    expect(outcomes).toMatchObject([
      { status: 'completed', served: [{ launch: false, admitted: 0 }] },
      { status: 'completed', served: [{ launch: false, admitted: 0 }] },
    ]);
  });

  it('a launch without its admitted approval, or naming another, is refused', async () => {
    const approvals = authority(() => 3);
    const h = compose(
      join(root, 'ledger.sqlite'),
      completes,
      undefined,
      approvals,
    );
    try {
      await expect(
        h.turns.begin(request(undefined, { launch })),
      ).rejects.toMatchObject({
        payload: { code: CORE_CHAT_APPROVAL_ADMISSION_MISMATCH },
      });
      await expect(
        h.turns.begin({
          ...request(undefined, { launch }),
          approval: { ...admitted, admissionId: 'another-admission' },
        }),
      ).rejects.toMatchObject({
        payload: { code: CORE_CHAT_APPROVAL_ADMISSION_MISMATCH },
      });
      await expect(parentRuns(h)).resolves.toEqual([]);
    } finally {
      h.close();
    }
  });
});

it('records a typed dispatch refusal without its private message or retry instructions', async () => {
  const h = compose(join(root, 'ledger.sqlite'), controlledWorker().worker);
  const refusal = new CanopyOperationError({
    kind: 'permission_denied',
    code: 'worker.agent.privateRefusal',
    message: 'private refusal sentinel',
    details: { resource: 'private resource sentinel' },
    retry: { kind: 'same_request' },
  });
  jest.spyOn(h.localWorker, 'dispatch').mockRejectedValueOnce(refusal);
  try {
    const run = await h.turns.begin(request());
    const result = await run.settled;
    const expected = {
      kind: 'permission_denied',
      code: 'worker.agent.privateRefusal',
      message: 'This chat turn could not be dispatched.',
      retry: { kind: 'never' },
    };
    expect(result).toMatchObject({ status: 'failed', error: expected });
    expect((await h.operations.get(run.ref.operationId))?.error).toEqual(
      expected,
    );
    expect(JSON.stringify(result)).not.toContain('sentinel');
    expect(h.turns.sinkFor('run')).toBeNull();
  } finally {
    h.close();
  }
});

it('cancellation while reading a refused dispatch wins over its typed failure', async () => {
  const h = compose(join(root, 'ledger.sqlite'), controlledWorker().worker);
  const controller = new AbortController();
  const refusal = new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.delegation.notStarted',
    message: 'private refusal',
    retry: { kind: 'never' },
  });
  jest.spyOn(h.localWorker, 'dispatch').mockRejectedValueOnce(refusal);
  const get = h.operations.get.bind(h.operations);
  jest.spyOn(h.operations, 'get').mockImplementationOnce(async (id) => {
    controller.abort();
    return get(id);
  });
  try {
    const run = await h.turns.begin(request(), { signal: controller.signal });
    expect(await run.settled).toMatchObject({ status: 'cancelled' });
    expect(await h.operations.get(run.ref.operationId)).toMatchObject({
      status: 'cancelled',
    });
    expect(h.turns.sinkFor('run')).toBeNull();
  } finally {
    h.close();
  }
});

it('an already aborted begin creates no operation (CAN-4115)', async () => {
  let runs = 0;
  const h = compose(join(root, 'ledger.sqlite'), {
    run: (run) => {
      runs += 1;
      return Promise.resolve({
        turnRunId: run.turnRunId,
        eventCount: 0,
        status: 'completed',
      });
    },
  });
  try {
    const controller = new AbortController();
    controller.abort();
    await expect(
      h.turns.begin(request(), { signal: controller.signal }),
    ).rejects.toMatchObject({
      payload: { kind: 'cancelled', retry: { kind: 'never' } },
    });
    expect((await h.operations.list({ limit: 10 })).items).toEqual([]);
    expect(runs).toBe(0);
    expect(h.turns.isAdmitting(scope, 'message')).toBe(false);
    const again = await h.turns.begin(
      request(undefined, { turnRunId: 'run-2' }),
    );
    expect(await again.settled).toMatchObject({ status: 'completed' });
    expect(
      await h.localWorker.listDelegations(again.ref.operationId),
    ).toHaveLength(1);
    expect(runs).toBe(1);
  } finally {
    h.close();
  }
});
import { registerClaudeWorkerSpawnLifecycleSuite } from './claude-worker-spawn-lifecycle-suite';
registerClaudeWorkerSpawnLifecycleSuite();
