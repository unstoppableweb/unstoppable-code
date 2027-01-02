import { randomUUID } from 'node:crypto';
import {
  WORKER_PIPELINE_TURN_REQUEST_MAX_BYTES,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineTurnHarness,
} from '@canopy/protocol/canopy-core';
import { transcriptHasAgentActivity } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { parseAgentTranscriptLines } from '@canopy/agent-transcript';
import { pipelinePluginSelectionsAddPlugins } from '../executor/step-runner';
import type {
  CodexPromptRunnerResult,
  ExecutionRuntime,
  OpenCodePromptRunnerRequest,
} from '../executor/types';
import {
  createTurnTextEncoder,
  decodeAppTurnRecord,
  type AppTurnRecord,
} from './app-turn-text';
import {
  PIPELINE_OWNER_NOT_ANSWERING,
  type PipelineOwnerStep,
} from './owner-client';

export type AppTurnStart = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.turn.start' }
>;

export type AppTurnStep = Partial<
  Pick<PipelineOwnerStep, 'jobId' | 'stepId' | 'attempt' | 'childExecutionId'>
>;

export interface AppTurnChannel {
  preflight(signal: AbortSignal): Promise<string | null>;
  start(
    body: AppTurnStart,
    signal: AbortSignal,
    at: AppTurnStep,
  ): Promise<string | null>;
  read(
    turnId: string,
    offset: number,
    signal: AbortSignal,
    at: AppTurnStep,
  ): Promise<{ readonly text: string; readonly done: boolean }>;
  stop(turnId: string, signal: AbortSignal, at: AppTurnStep): Promise<void>;
}

export type AppTurnRunners = Pick<
  ExecutionRuntime,
  | 'cursorPromptRunner'
  | 'copilotPromptRunner'
  | 'opencodePromptRunner'
  | 'antigravityPromptRunner'
>;

export interface AppTurnTimes {
  readonly stopDrainMs: number;
  readonly lostAppMs: number;
  readonly retryMs: number;
}

const TIMES: AppTurnTimes = {
  stopDrainMs: 5_000,
  lostAppMs: 20_000,
  retryMs: 1_000,
};

const LABELS: Readonly<Record<WorkerPipelineTurnHarness, string>> = {
  cursor: 'Cursor',
  copilot: 'Copilot',
  opencode: 'OpenCode',
  antigravity: 'Google',
};

const NEVER = new AbortController().signal;

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

function sessionOf(line: string): string | undefined {
  try {
    const event: unknown = JSON.parse(line);
    const session: unknown =
      typeof event === 'object' && event !== null
        ? Reflect.get(event, 'session_id')
        : undefined;
    return typeof session === 'string' && session ? session : undefined;
  } catch {
    return undefined;
  }
}

function startBody(
  turnId: string,
  harness: WorkerPipelineTurnHarness,
  request: OpenCodePromptRunnerRequest,
): AppTurnStart {
  const secrets = request.secretEnv ?? {};
  const secretNames = Object.keys(secrets);
  const held = new Set(secretNames);
  const encode = createTurnTextEncoder(secrets);
  const scope = request.repositoryPolicyScope;
  const body: AppTurnStart = {
    action: 'owner.turn.start',
    turnId,
    harness,
    model: request.model,
    cwd: request.cwd,
    ...(scope !== undefined && {
      policyRoot: scope.kind === 'checkout' ? scope.root : null,
    }),
    prompt: encode(request.prompt),
    ...(request.systemPrompt !== undefined && {
      systemPrompt: encode(request.systemPrompt),
    }),
    ...(request.schema !== undefined && {
      schema: encode(JSON.stringify(request.schema)),
    }),
    environment: Object.entries(request.environment).flatMap(([name, value]) =>
      held.has(name) ? [] : [{ name, value: encode(value) }],
    ),
    secretNames,
    ...(request.resumeSessionId !== undefined && {
      resumeSessionId: request.resumeSessionId,
    }),
    ...(request.thinkingLevel !== undefined && {
      thinkingLevel: request.thinkingLevel,
    }),
    totalTimeoutMs: request.totalTimeoutMs,
    budgetStartedAt: request.budgetStartedAt ?? Date.now(),
    permissionPreset: request.permissionPreset,
    ...(request.childId !== undefined && { childId: request.childId }),
    ...(request.ledgerAttemptKey !== undefined && {
      ledgerAttemptKey: request.ledgerAttemptKey,
    }),
  };
  if (
    Buffer.byteLength(JSON.stringify(body)) >
    WORKER_PIPELINE_TURN_REQUEST_MAX_BYTES
  )
    throw new Error("This step's prompt and environment are too large to run.");
  return body;
}

async function runAppTurn(
  channel: AppTurnChannel,
  harness: WorkerPipelineTurnHarness,
  request: OpenCodePromptRunnerRequest,
  run: { readonly executionId: string; readonly signal?: AbortSignal },
  times: AppTurnTimes,
): Promise<CodexPromptRunnerResult> {
  if (
    request.packageOverlay !== undefined ||
    pipelinePluginSelectionsAddPlugins(request.pluginSelections)
  )
    throw new Error(
      `${LABELS[harness]} steps with plugins can't run in the background service.`,
    );
  const signal = AbortSignal.any([
    request.signal ?? NEVER,
    run.signal ?? NEVER,
  ]);
  const turnId = randomUUID();
  const at: AppTurnStep = {
    jobId: request.jobId,
    stepId: request.stepId,
    attempt: request.attempt,
    ...(request.executionId !== run.executionId && {
      childExecutionId: request.executionId,
    }),
  };
  const lines: string[] = [];
  let sessionId = request.resumeSessionId;
  let pending = '';
  let offset = 0;
  const transcript = (): string => lines.map((line) => `${line}\n`).join('');
  const ended = (
    status: 'failure' | 'cancelled',
    message: string,
  ): CodexPromptRunnerResult => {
    const active = transcriptHasAgentActivity(
      parseAgentTranscriptLines(lines, harness).messages,
    );
    return {
      status,
      transcript: transcript(),
      failure: {
        version: 1,
        provider: harness,
        agent_harness: harness,
        ...(sessionId !== undefined && { session_id: sessionId }),
        had_agent_activity:
          active && (status === 'cancelled' || sessionId !== undefined),
        message,
      },
    };
  };
  const cancelled = (): CodexPromptRunnerResult =>
    ended('cancelled', `${LABELS[harness]} workflow turn was cancelled.`);

  const take = (record: AppTurnRecord): CodexPromptRunnerResult | undefined => {
    if ('error' in record) throw new Error(record.error);
    if ('result' in record)
      return {
        ...record.result,
        transcript: transcript() + record.result.transcript,
      };
    lines.push(record.line);
    sessionId ??= sessionOf(record.line);
    request.onTranscriptLine?.(record.line);
    return undefined;
  };
  const readToEnd = async (
    read: () => ReturnType<AppTurnChannel['read']>,
  ): Promise<CodexPromptRunnerResult> => {
    for (;;) {
      const piece = await read();
      offset += piece.text.length;
      const records = (pending + piece.text).split('\n');
      pending = records.pop() ?? '';
      for (const record of records) {
        const result = take(decodeAppTurnRecord(record));
        if (result !== undefined) return result;
      }
      if (piece.done)
        throw new Error('The app ended this model turn without a result.');
    }
  };
  const whileAppReturns = async <T>(ask: () => Promise<T>): Promise<T> => {
    const giveUpAt = Date.now() + times.lostAppMs;
    for (;;) {
      try {
        return await ask();
      } catch (error) {
        if (
          signal.aborted ||
          Date.now() >= giveUpAt ||
          !(error instanceof Error) ||
          error.message !== PIPELINE_OWNER_NOT_ANSWERING
        )
          throw error;
        await delay(times.retryMs, signal);
        if (signal.aborted) throw error;
      }
    }
  };
  const stopped = async (): Promise<CodexPromptRunnerResult> => {
    const drain = AbortSignal.timeout(times.stopDrainMs);
    try {
      await channel.stop(turnId, drain, at);
      return await readToEnd(() => channel.read(turnId, offset, drain, at));
    } catch {
      return cancelled();
    }
  };

  if (signal.aborted) return cancelled();
  const body = startBody(turnId, harness, request);
  try {
    const refusal = await whileAppReturns(() =>
      channel.start(body, signal, at),
    );
    if (refusal !== null) return ended('failure', refusal);
    return await readToEnd(() =>
      whileAppReturns(() => channel.read(turnId, offset, signal, at)),
    );
  } catch (error) {
    if (signal.aborted) return stopped();
    void channel
      .stop(turnId, AbortSignal.timeout(times.lostAppMs), at)
      .catch(() => undefined);
    return ended(
      'failure',
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function createAppTurnRunners(
  channel: AppTurnChannel,
  run: { readonly executionId: string; readonly signal?: AbortSignal },
  times: AppTurnTimes = TIMES,
): AppTurnRunners {
  const runner =
    (harness: WorkerPipelineTurnHarness) =>
    (request: OpenCodePromptRunnerRequest): Promise<CodexPromptRunnerResult> =>
      runAppTurn(channel, harness, request, run, times);
  return {
    cursorPromptRunner: { runCursorPrompt: runner('cursor') },
    copilotPromptRunner: { runCopilotPrompt: runner('copilot') },
    opencodePromptRunner: { runOpenCodePrompt: runner('opencode') },
    antigravityPromptRunner: {
      runAntigravityPrompt: runner('antigravity'),
      preflight: async (signal) => {
        const refusal = await channel.preflight(signal ?? NEVER);
        if (refusal !== null) throw new Error(refusal);
      },
    },
  };
}
