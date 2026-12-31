import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
  WORKER_PIPELINE_TURN_READ_MAX_CHARS,
  type WorkerPipelineOwnerRequest,
} from '@canopy/protocol/canopy-core';
import { resolveModelAlias } from '@canopy/execution-engine/model-catalog';
import {
  parseStructuredSchema,
  redactNormalizedPreservingFormat,
  redactNormalizedStructuredValue,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import { redactSerializedJsonLine } from '@canopy/execution-engine/lib/redaction';
import type { DaemonPipelineAppTurn } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import {
  UnknownTurnSecretError,
  decodeTurnText,
  turnSecretsByName,
  encodeAppTurnRecord,
  type AppTurnRecord,
} from '@canopy/execution-engine/node/pipelines/daemon-host/app-turn-text';
import { getSecretValues } from '@canopy/execution-engine/node/pipelines/executor/step-runner';
import type {
  CodexPromptRunnerResult,
  ExecutionRuntime,
  OpenCodePromptRunnerRequest,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { createMatrixPhysicalJobId } from '@canopy/pipeline-interop/matrix';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';

export type PipelineOwnerTurnRuntime = Pick<
  ExecutionRuntime,
  | 'executionsDir'
  | 'cursorPromptRunner'
  | 'copilotPromptRunner'
  | 'opencodePromptRunner'
  | 'antigravityPromptRunner'
>;

export interface PipelineOwnerTurnSource {
  readonly runtime: PipelineOwnerTurnRuntime;
  readonly turns: readonly DaemonPipelineAppTurn[];
  readonly secretEnv: Readonly<Record<string, string>>;
}

export type PipelineOwnerTurnStart = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.turn.start' }
>;

export interface PipelineOwnerTurnStep {
  readonly jobId: string;
  readonly stepId: string;
  readonly attempt: number;
}

export interface PipelineOwnerTurnScope {
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly executionContext?: string;
}

const NOT_THIS_STEP =
  'This app did not start a workflow step with this model here.';
const TURN_STOPPED = 'This model turn was stopped before it began.';
const TURN_GONE =
  'The app closed while this model turn was running, so it was not started again.';
const NOT_STARTED = 'The app could not start this model turn.';
const NO_TURN = 'This app is not running this model turn.';
const STILL_STOPPING =
  'An earlier model turn of this job has not stopped yet, so the app did not start another. Try again in a minute.';

export const PIPELINE_OWNER_EARLIER_TURN_WAIT_MS = 60_000;

class OwnerTurn {
  started: Promise<string | null> = Promise.resolve(TURN_STOPPED);
  running: Promise<void> = Promise.resolve();
  private readonly stopping = new AbortController();
  private readonly waiting = new Set<() => void>();
  private text = '';
  private base = 0;
  private ended = false;

  get signal(): AbortSignal {
    return this.stopping.signal;
  }

  stop(): void {
    this.stopping.abort();
  }

  async settled(): Promise<void> {
    await this.started;
    await this.running;
  }

  async endBefore(
    earlier: readonly OwnerTurn[],
    waitMs: number,
  ): Promise<string | null> {
    if (this.signal.aborted) return TURN_STOPPED;
    if (earlier.length === 0) return null;
    for (const turn of earlier) turn.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([
      Promise.allSettled(earlier.map((turn) => turn.settled())).then(
        () => true,
      ),
      new Promise<false>((resolve) => {
        const giveUp = (): void => resolve(false);
        timer = setTimeout(giveUp, waitMs);
        this.signal.addEventListener('abort', giveUp, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (this.signal.aborted) return TURN_STOPPED;
    return ended ? null : STILL_STOPPING;
  }

  push(record: AppTurnRecord): void {
    this.text += encodeAppTurnRecord(record);
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  async read(
    offset: number,
    signal: AbortSignal,
  ): Promise<{ readonly text: string; readonly done: boolean } | null> {
    if (offset < this.base || offset > this.base + this.text.length)
      return null;
    this.text = this.text.slice(offset - this.base);
    this.base = offset;
    while (this.text.length === 0 && !this.ended && !signal.aborted)
      await this.change(signal);
    if (this.base !== offset || signal.aborted) return null;
    const text = this.text.slice(0, WORKER_PIPELINE_TURN_READ_MAX_CHARS);
    return { text, done: this.ended && text.length === this.text.length };
  }

  private wake(): void {
    for (const wake of Array.from(this.waiting)) wake();
  }

  private change(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        this.waiting.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      this.waiting.add(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }
}

const unfinished = new Map<
  OwnerTurn,
  { readonly turnId: string; readonly job: string }
>();

function runsJob(jobId: string, logicalJobId: string): boolean {
  if (jobId === logicalJobId) return true;
  const prefix = createMatrixPhysicalJobId(logicalJobId, 0).slice(0, -1);
  return jobId.startsWith(prefix) && /^\d+$/.test(jobId.slice(prefix.length));
}

function maskedResult(
  result: CodexPromptRunnerResult,
  streamed: number,
  secrets: readonly string[],
): CodexPromptRunnerResult {
  const mask = (text: string): string =>
    redactNormalizedPreservingFormat(text, secrets);
  const transcript = result.transcript
    .slice(streamed)
    .split('\n')
    .map((line) => (line ? redactSerializedJsonLine(line, secrets) : line))
    .join('\n');
  if (result.status === 'success')
    return {
      ...result,
      transcript,
      rawText: mask(result.rawText),
      ...(result.structured !== undefined && {
        structured: redactNormalizedStructuredValue(result.structured, secrets),
      }),
      ...(result.proposedPlan !== undefined && {
        proposedPlan: mask(result.proposedPlan),
      }),
    };
  const { classification } = result.failure;
  return {
    ...result,
    transcript,
    failure: {
      ...result.failure,
      message: mask(result.failure.message),
      ...(classification && {
        classification: {
          ...classification,
          diagnostic_message: mask(classification.diagnostic_message),
        },
      }),
    },
  };
}

export class PipelineOwnerTurns {
  private readonly turns = new Map<string, OwnerTurn>();
  private readonly aliasModels = new Set<string>();
  private readonly secrets: ReadonlyMap<string, string>;
  private readonly secretValues: readonly string[];
  private closed = false;

  constructor(
    private readonly executionId: string,
    private readonly source: PipelineOwnerTurnSource,
    private readonly earlierTurnWaitMs = PIPELINE_OWNER_EARLIER_TURN_WAIT_MS,
  ) {
    this.secrets = new Map(Object.entries(turnSecretsByName(source.secretEnv)));
    this.secretValues = getSecretValues({ ...source.secretEnv });
  }

  noteAliasModel(model: string): void {
    this.aliasModels.add(resolveModelAlias(model));
  }

  async preflight(signal: AbortSignal): Promise<string | null> {
    try {
      await this.source.runtime.antigravityPromptRunner?.preflight?.(signal);
      return null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return message.slice(0, 4096);
    }
  }

  start(
    action: PipelineOwnerTurnStart,
    at: PipelineOwnerTurnStep,
    scope: PipelineOwnerTurnScope,
    refused: () => Promise<string | null>,
  ): Promise<string | null> {
    const known = this.turns.get(action.turnId);
    if (known) return known.started;
    const turn = new OwnerTurn();
    this.turns.set(action.turnId, turn);
    if (this.closed) turn.stop();
    const job = JSON.stringify([
      this.executionId,
      at.jobId,
      action.childId ?? null,
    ]);
    const earlier = Array.from(unfinished).flatMap(([other, of]) =>
      of.job === job && of.turnId !== action.turnId ? [other] : [],
    );
    unfinished.set(turn, { turnId: action.turnId, job });
    turn.started = this.begin(turn, earlier, action, at, scope, refused)
      .catch((error: unknown) => {
        if (error instanceof UnknownTurnSecretError) return error.message;
        logMainProcessWarn('Pipeline model turn could not start', {
          executionId: this.executionId,
          stepId: at.stepId,
        });
        return NOT_STARTED;
      })
      .then((refusal) => {
        if (refusal !== null) turn.end();
        return refusal;
      });
    void Promise.allSettled([turn.settled()]).then(() =>
      unfinished.delete(turn),
    );
    return turn.started;
  }

  async read(
    turnId: string,
    offset: number,
    signal: AbortSignal,
  ): Promise<
    | { readonly text: string; readonly done: boolean }
    | { readonly refusal: string }
  > {
    const piece = await this.turns.get(turnId)?.read(offset, signal);
    return piece ?? { refusal: NO_TURN };
  }

  stop(turnId: string): void {
    let turn = this.turns.get(turnId);
    if (!turn) {
      turn = new OwnerTurn();
      turn.end();
      this.turns.set(turnId, turn);
    }
    turn.stop();
  }

  async close(): Promise<void> {
    this.closed = true;
    const turns = [...this.turns.values()];
    for (const turn of turns) turn.stop();
    await Promise.allSettled(turns.map((turn) => turn.started));
    await Promise.allSettled(turns.map((turn) => turn.running));
    this.turns.clear();
  }

  private permits(model: string, at: PipelineOwnerTurnStep): boolean {
    const asked = resolveModelAlias(model);
    return this.source.turns.some(
      (turn) =>
        runsJob(at.jobId, turn.jobId) &&
        (at.stepId === turn.stepId ||
          at.stepId.startsWith(`${turn.stepId}/`)) &&
        (resolveModelAlias(turn.model) === asked ||
          (turn.aliasId !== undefined && this.aliasModels.has(asked))),
    );
  }

  private async begin(
    turn: OwnerTurn,
    earlier: readonly OwnerTurn[],
    action: PipelineOwnerTurnStart,
    at: PipelineOwnerTurnStep,
    scope: PipelineOwnerTurnScope,
    refused: () => Promise<string | null>,
  ): Promise<string | null> {
    if (!this.permits(action.model, at)) return NOT_THIS_STEP;
    const held = await turn.endBefore(earlier, this.earlierTurnWaitMs);
    if (held !== null) return held;
    const refusal = await refused();
    if (refusal !== null) return refusal;
    let streamed = 0;
    const request = this.request(turn, action, at, scope, (line) => {
      streamed += line.length + 1;
      turn.push({ line: redactSerializedJsonLine(line, this.secretValues) });
    });
    if (turn.signal.aborted) return TURN_STOPPED;
    if (!(await this.claim(action.turnId))) return TURN_GONE;
    if (turn.signal.aborted) return TURN_STOPPED;
    turn.running = this.run(action.harness, request)
      .then((result) => {
        turn.push({
          result: maskedResult(result, streamed, this.secretValues),
        });
      })
      .catch((error: unknown) => {
        turn.push({
          error: redactNormalizedPreservingFormat(
            error instanceof Error ? error.message : String(error),
            this.secretValues,
          ),
        });
      })
      .finally(() => turn.end());
    return null;
  }

  private request(
    turn: OwnerTurn,
    action: PipelineOwnerTurnStart,
    at: PipelineOwnerTurnStep,
    scope: PipelineOwnerTurnScope,
    onTranscriptLine: (line: string) => void,
  ): OpenCodePromptRunnerRequest {
    const environment: [string, string][] = action.environment.map(
      ({ name, value }) => [name, decodeTurnText(value, this.secrets)],
    );
    for (const secret of action.secretNames)
      environment.push([secret, decodeTurnText([{ secret }], this.secrets)]);
    const { policyRoot } = action;
    return {
      cwd: action.cwd,
      ...(policyRoot !== undefined && {
        repositoryPolicyScope:
          policyRoot === null
            ? { kind: 'rootless' as const }
            : { kind: 'checkout' as const, root: policyRoot },
      }),
      prompt: decodeTurnText(action.prompt, this.secrets),
      environment: Object.fromEntries(environment),
      ...(action.systemPrompt && {
        systemPrompt: decodeTurnText(action.systemPrompt, this.secrets),
      }),
      ...(action.schema && {
        schema: parseStructuredSchema(
          decodeTurnText(action.schema, this.secrets),
        ),
      }),
      ...(action.resumeSessionId !== undefined && {
        resumeSessionId: action.resumeSessionId,
      }),
      model: action.model,
      ...(action.thinkingLevel !== undefined && {
        thinkingLevel: action.thinkingLevel,
      }),
      totalTimeoutMs: action.totalTimeoutMs,
      budgetStartedAt: action.budgetStartedAt,
      permissionPreset: action.permissionPreset,
      ...(scope.projectId !== undefined && { projectId: scope.projectId }),
      ...(action.harness === 'opencode' && {
        ...(scope.worktreeId !== undefined && { worktreeId: scope.worktreeId }),
        ...(scope.executionContext !== undefined && {
          executionContext: scope.executionContext,
        }),
        ...(action.ledgerAttemptKey !== undefined && {
          ledgerAttemptKey: action.ledgerAttemptKey,
        }),
      }),
      executionsDir: this.source.runtime.executionsDir,
      executionId: this.executionId,
      jobId: at.jobId,
      stepId: at.stepId,
      attempt: at.attempt,
      ...(action.childId !== undefined && { childId: action.childId }),
      signal: turn.signal,
      secretValues: this.secretValues,
      onTranscriptLine,
    };
  }

  private async run(
    harness: PipelineOwnerTurnStart['harness'],
    request: OpenCodePromptRunnerRequest,
  ): Promise<CodexPromptRunnerResult> {
    const { runtime } = this.source;
    const result =
      harness === 'cursor'
        ? runtime.cursorPromptRunner?.runCursorPrompt(request)
        : harness === 'copilot'
          ? runtime.copilotPromptRunner?.runCopilotPrompt(request)
          : harness === 'opencode'
            ? runtime.opencodePromptRunner?.runOpenCodePrompt(request)
            : runtime.antigravityPromptRunner?.runAntigravityPrompt(request);
    if (!result) throw new Error(NOT_STARTED);
    return result;
  }

  private async claim(turnId: string): Promise<boolean> {
    const dir = path.join(
      this.source.runtime.executionsDir,
      this.executionId,
      'host',
      'model-turns',
    );
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(path.join(dir, `${turnId}.json`), '{"version":1}\n', {
        flag: 'wx',
        mode: 0o600,
      });
      return true;
    } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') return false;
      throw error;
    }
  }
}
