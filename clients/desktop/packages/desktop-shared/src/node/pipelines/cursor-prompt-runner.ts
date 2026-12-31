import { hasAnySelections } from '../../types';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { CursorReportedUsage } from '@canopy/agent-transcript/lib/cursor-usage';
import { classifyAgentFailure } from '@canopy/execution-engine/agent-failures';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import {
  appendCodexSchemaInstruction,
  buildCodexStructuredOutputRetryPrompt,
  CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import { validateAgainstSchema } from '../../lib/ajv-schema-validator';
import { describeJsonParseFailure } from '@canopy/execution-engine/lib/redaction';
import { stepTimedOutMessage } from '@canopy/execution-engine/node/pipelines/step-timeout';
import { getRawCursorModelId } from '@canopy/execution-engine/lib/cursor-models';
import type { CursorRuntimeTarget } from '../../lib/cursor-runtime-targets';
import { buildPipelineGlobalInstructionsBlock } from '@canopy/execution-engine/lib/global-instructions';
import type { HelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import {
  getBundledRtkBinaryPath,
  getCursorRuntimeStateDir,
  getEnhancedEnv,
  getRtkManagedEnv,
} from '@canopy/execution-engine/pipelines/config-paths';
import {
  createHeadlessCursorHost,
  extractProposedPlan,
} from '../cursor/headless-policy';
import {
  prepareCursorStepEnvironment,
  withheldCursorEnvironmentNames,
} from '../cursor/runtime-environment';
import type { CursorLaunch } from '../cursor/runtime-launch';
import { CURSOR_RUNTIME_VERSION } from '../cursor/runtime-metadata';
import {
  verifyCursorRuntimeVersion,
  type CursorProviderProcess,
} from '../cursor/runtime-process';
import type {
  ProviderProcessError,
  ProviderProcessSpawner,
} from '../provider-process/spawn';
import { runCursorTurn } from '../cursor/turn-driver';
import {
  getPipelineExecutionCursorProfileDir,
  getPipelineExecutionCursorSessionEntryPath,
  getPipelineExecutionCursorSessionIndexDir,
} from '@canopy/execution-engine/node/lib/paths';
import type {
  CursorPromptRunnerRequest,
  CursorPromptRunnerResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';

export interface CursorPromptDriverOptions {
  launch: CursorLaunch;
  target: CursorRuntimeTarget;
  baseEnvironment: NodeJS.ProcessEnv;
  reinstallGuidance?: string;
  spawner: ProviderProcessSpawner;
}

function usageToHelperUsage(
  usage: CursorReportedUsage | undefined,
): HelperUsage {
  if (!usage) return { messageCount: 1, assistantMessageCount: 1 };
  const cachePortion =
    (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return {
    inputTokens: usage.inputTokens - cachePortion,
    outputTokens: usage.outputTokens,
    ...(usage.cacheReadTokens !== undefined
      ? { cacheReadInputTokens: usage.cacheReadTokens }
      : {}),
    ...(usage.cacheWriteTokens !== undefined
      ? { cacheCreationInputTokens: usage.cacheWriteTokens }
      : {}),
    messageCount: 1,
    assistantMessageCount: 1,
  };
}

function addCursorReportedUsage(
  carried: CursorReportedUsage | undefined,
  latest: CursorReportedUsage,
): CursorReportedUsage {
  if (!carried) return latest;
  const cacheReadTokens =
    (carried.cacheReadTokens ?? 0) + (latest.cacheReadTokens ?? 0);
  const cacheWriteTokens =
    (carried.cacheWriteTokens ?? 0) + (latest.cacheWriteTokens ?? 0);
  return {
    inputTokens: carried.inputTokens + latest.inputTokens,
    outputTokens: carried.outputTokens + latest.outputTokens,
    ...(carried.cacheReadTokens === undefined &&
    latest.cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens }),
    ...(carried.cacheWriteTokens === undefined &&
    latest.cacheWriteTokens === undefined
      ? {}
      : { cacheWriteTokens }),
  };
}

const SESSION_INDEX_WRITE_BUDGET_MS = 2_000;

async function withBoundedWait(
  work: Promise<unknown>,
  budgetMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isAcpDeadlineMessage(message: string): boolean {
  return message === 'ACP prompt did not settle within its deadline';
}

function stripCodeFence(text: string): string {
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/m.exec(text.trim());
  return match ? match[1] : text.trim();
}

interface CursorSessionEntry {
  version: 1;
  profileDir: string;
  stepId: string;
  childId?: string;
  createdAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCursorSessionEntry(value: unknown): value is CursorSessionEntry {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.profileDir === 'string' &&
    typeof value.stepId === 'string' &&
    (value.childId === undefined || typeof value.childId === 'string') &&
    typeof value.createdAt === 'string'
  );
}

export async function readCursorSessionEntry(
  executionsDir: string,
  executionId: string,
  sessionId: string,
): Promise<string | undefined> {
  const entryPath = getPipelineExecutionCursorSessionEntryPath(
    executionsDir,
    executionId,
    sessionId,
  );
  try {
    const raw = await readFile(entryPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isCursorSessionEntry(parsed)) return undefined;
    const root = resolve(
      dirname(
        getPipelineExecutionCursorSessionIndexDir(executionsDir, executionId),
      ),
    );
    const resolved = resolve(parsed.profileDir);
    if (resolved !== root && !resolved.startsWith(`${root}${sep}`))
      return undefined;
    return parsed.profileDir;
  } catch {
    return undefined;
  }
}

export async function writeCursorSessionEntry(
  executionsDir: string,
  executionId: string,
  sessionId: string,
  profileDir: string,
  stepId: string,
  childId: string | undefined,
): Promise<void> {
  const entryPath = getPipelineExecutionCursorSessionEntryPath(
    executionsDir,
    executionId,
    sessionId,
  );
  const tempPath = `${entryPath}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(entryPath), { recursive: true });
    const entry: CursorSessionEntry = {
      version: 1,
      profileDir,
      stepId,
      ...(childId ? { childId } : {}),
      createdAt: new Date().toISOString(),
    };
    await writeFile(tempPath, JSON.stringify(entry, null, 2), 'utf8');
    await rename(tempPath, entryPath);
  } catch {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

function parseStructuredResponseText(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw new Error(
      `Response was not valid JSON (${describeJsonParseFailure(error)}).`,
    );
  }
}

interface ProfileTurnQueueEntry {
  tail: Promise<void>;
  waiting: number;
}

const profileTurnQueue = new Map<string, ProfileTurnQueueEntry>();

async function withExclusiveProfile<T>(
  profileDir: string,
  run: () => Promise<T>,
  withdrawal: AbortSignal,
): Promise<{ ran: true; value: T } | { ran: false }> {
  const entry = profileTurnQueue.get(profileDir) ?? {
    tail: Promise.resolve(),
    waiting: 0,
  };
  const previous = entry.tail;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  entry.tail = previous.then(
    () => held,
    () => held,
  );
  entry.waiting += 1;
  profileTurnQueue.set(profileDir, entry);
  let onWithdraw: (() => void) | undefined;
  try {
    if (!withdrawal.aborted) {
      await Promise.race([
        previous.catch(() => undefined),
        new Promise<void>((resolve) => {
          onWithdraw = (): void => resolve();
          withdrawal.addEventListener('abort', onWithdraw, { once: true });
        }),
      ]);
    }
    if (withdrawal.aborted) return { ran: false };
    return { ran: true, value: await run() };
  } finally {
    if (onWithdraw) withdrawal.removeEventListener('abort', onWithdraw);
    release();
    entry.waiting -= 1;
    if (entry.waiting === 0 && profileTurnQueue.get(profileDir) === entry)
      profileTurnQueue.delete(profileDir);
  }
}

const CURSOR_STEP_CANCELLED_MESSAGE = 'Cursor workflow turn was cancelled.';

export async function runCursorPromptWithDriver(
  request: CursorPromptRunnerRequest,
  driver: CursorPromptDriverOptions,
): Promise<CursorPromptRunnerResult> {
  const stepDeadline =
    (request.budgetStartedAt ?? Date.now()) + request.totalTimeoutMs;
  const transcript: string[] = [];
  const transcriptEvents: unknown[] = [];
  const pushTranscriptLine = (line: string): void => {
    transcript.push(line);
    try {
      request.onTranscriptLine?.(line);
    } catch {}
  };
  let sessionId = request.resumeSessionId;
  let launchError: ProviderProcessError | undefined;
  const launchFailure = (): ProviderProcessError | undefined => launchError;
  let lastUsage: CursorReportedUsage | undefined;
  let hadActivity = false;
  const signal = request.signal ?? new AbortController().signal;
  const setupStop = new AbortController();
  const stopSetup = (): void => {
    setupStop.abort();
  };
  signal.addEventListener('abort', stopSetup, { once: true });
  if (signal.aborted) setupStop.abort();
  let setupTimedOut = false;
  const setupTimer = setTimeout(
    () => {
      setupTimedOut = true;
      setupStop.abort();
    },
    Math.max(0, stepDeadline - Date.now()),
  );
  const endSetup = (): void => {
    clearTimeout(setupTimer);
    signal.removeEventListener('abort', stopSetup);
  };
  const withinSetup = async <T>(work: Promise<T>): Promise<T> => {
    void work.catch(() => undefined);
    let onStop: (() => void) | undefined;
    const withdrawn = new Promise<never>((_resolve, reject) => {
      onStop = (): void => {
        reject(
          new Error(
            setupTimedOut
              ? stepTimedOutMessage(request.totalTimeoutMs)
              : CURSOR_STEP_CANCELLED_MESSAGE,
          ),
        );
      };
      if (setupStop.signal.aborted) onStop();
      else setupStop.signal.addEventListener('abort', onStop, { once: true });
    });
    try {
      return await Promise.race([work, withdrawn]);
    } finally {
      if (onStop) setupStop.signal.removeEventListener('abort', onStop);
    }
  };
  try {
    const rawModelId = getRawCursorModelId(request.model);
    if (!rawModelId)
      throw new Error(`"${request.model}" is not a Cursor model.`);
    if (
      (request.pluginSelections &&
        hasAnySelections(request.pluginSelections)) ||
      request.packageOverlay
    )
      throw new Error(
        'Selected capabilities cannot be prepared safely for this Cursor step. Start a new step without selections.',
      );

    const withheld = withheldCursorEnvironmentNames(request.environment);
    if (withheld.length > 0)
      pushTranscriptLine(
        JSON.stringify({
          type: 'warning',
          message: `Cursor does not receive these step environment variables: ${withheld.join(', ')}. They are withheld from the vendor process on purpose; use a step that runs on Claude or Codex if the agent needs them.`,
        }),
      );

    const env = await withinSetup(
      prepareCursorStepEnvironment(
        getCursorRuntimeStateDir(),
        driver.baseEnvironment,
        request.environment,
      ),
    );
    const providerProcess: CursorProviderProcess = {
      spawner: driver.spawner,
      owner: { kind: 'pipeline', id: request.executionId },
    };
    const turnProcess: CursorProviderProcess = {
      ...providerProcess,
      spawner: (spawnRequest) => {
        const child = driver.spawner(spawnRequest);
        child.once('error', (error) => {
          launchError ??= error;
        });
        return child;
      },
    };
    await withinSetup(
      verifyCursorRuntimeVersion(
        providerProcess,
        driver.launch,
        env,
        setupStop.signal,
        CURSOR_RUNTIME_VERSION,
        driver.reinstallGuidance,
        (diagnostic) =>
          pushTranscriptLine(
            JSON.stringify({ type: 'cursor_version_check', ...diagnostic }),
          ),
      ),
    );
    const hookRuntime = join(
      dirname(driver.launch.command),
      driver.target.hookRuntime,
    );
    const legacyProfileDir = getPipelineExecutionCursorProfileDir(
      request.executionsDir,
      request.executionId,
      request.jobId,
      request.stepId,
      request.childId,
    );
    let profileDir = legacyProfileDir;
    if (request.resumeSessionId) {
      const indexedProfileDir = await withinSetup(
        readCursorSessionEntry(
          request.executionsDir,
          request.executionId,
          request.resumeSessionId,
        ),
      );
      if (indexedProfileDir) {
        profileDir = indexedProfileDir;
      } else {
        pushTranscriptLine(
          JSON.stringify({
            type: 'warning',
            message: `Cursor session ${request.resumeSessionId} was not found in the session index; resuming from the step-local profile instead.`,
          }),
        );
      }
    }
    let indexedSessionId: string | undefined;
    let completedAttemptsUsage: CursorReportedUsage | undefined;
    let currentAttemptUsage: CursorReportedUsage | undefined;
    const globalInstructions = request.resumeSessionId
      ? ''
      : buildPipelineGlobalInstructionsBlock(
          getBrandEnv(
            request.environment,
            'PREF_GLOBAL_INSTRUCTIONS_PIPELINES',
          ),
          { harness: 'cursor', model: request.model },
        );
    const instructions = [globalInstructions, request.systemPrompt]
      .filter(Boolean)
      .join('\n\n');
    const rtkEnv = {
      ...getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
      ...getRtkManagedEnv(),
    };
    const emitHostEvent = (event: Record<string, unknown>): void => {
      const tagged = { ...event, provider: 'cursor' };
      transcriptEvents.push(tagged);
      if (
        event.type !== 'canopy_cursor_usage' &&
        event.type !== 'system' &&
        event.role !== 'system'
      )
        hadActivity = true;
      pushTranscriptLine(JSON.stringify(tagged));
    };
    const host = createHeadlessCursorHost({
      preset: request.permissionPreset,
      secretValues: request.secretValues,
      instructions,
      clientName: 'canopy-cursor-pipeline',
      emit: emitHostEvent,
      onUsage: (usage) => {
        currentAttemptUsage = usage;
        lastUsage = addCursorReportedUsage(completedAttemptsUsage, usage);
        const turnUsage = lastUsage;
        emitHostEvent({ type: 'canopy_cursor_usage', usage: turnUsage });
      },
      rtk: { binaryPath: getBundledRtkBinaryPath(), env: rtkEnv },
    });
    const maxAttempts = request.schema
      ? CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS + 1
      : 1;
    const taskPrompt = appendCodexSchemaInstruction(
      request.prompt,
      request.schema,
    );
    let prompt = taskPrompt;
    let lastError: Error | undefined;
    let retryInSession = false;
    let retriedWithTask = false;
    const deadline = stepDeadline;
    endSetup();
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (currentAttemptUsage) {
        completedAttemptsUsage = addCursorReportedUsage(
          completedAttemptsUsage,
          currentAttemptUsage,
        );
        currentAttemptUsage = undefined;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0)
        throw new Error(stepTimedOutMessage(request.totalTimeoutMs));
      const attemptAbort = new AbortController();
      const propagateCallerAbort = (): void => attemptAbort.abort();
      signal.addEventListener('abort', propagateCallerAbort, { once: true });
      if (signal.aborted) attemptAbort.abort();
      let deadlineFired = false;
      const deadlineTimer = setTimeout(() => {
        deadlineFired = true;
        attemptAbort.abort();
      }, remainingMs);
      launchError = undefined;
      let outcome;
      try {
        const queued = await withExclusiveProfile(
          profileDir,
          () =>
            runCursorTurn(
              {
                cwd: request.cwd,
                text: prompt,
                launch: driver.launch,
                providerProcess: turnProcess,
                env,
                hookRuntime,
                profileDir,
                rawModelId,
                model: request.model,
                sessionId,
                requireExistingSession:
                  Boolean(request.resumeSessionId) || retryInSession,
                signal: attemptAbort.signal,
                promptTimeoutMs: remainingMs,
              },
              host,
            ),
          attemptAbort.signal,
        );
        outcome = queued.ran
          ? queued.value
          : {
              ...(sessionId ? { sessionId } : {}),
              isError: false,
              cancelled: true,
              message: 'Turn cancelled',
              contextLost: false,
              inheritedContextDelivered: false,
              responseText: '',
            };
      } finally {
        clearTimeout(deadlineTimer);
        signal.removeEventListener('abort', propagateCallerAbort);
      }
      if (outcome.sessionId) sessionId = outcome.sessionId;
      if (
        !request.resumeSessionId &&
        outcome.sessionId &&
        outcome.sessionId !== indexedSessionId
      ) {
        indexedSessionId = outcome.sessionId;
        const indexing = writeCursorSessionEntry(
          request.executionsDir,
          request.executionId,
          outcome.sessionId,
          profileDir,
          request.stepId,
          request.childId,
        );
        void indexing.catch(() => undefined);
        await withBoundedWait(indexing, SESSION_INDEX_WRITE_BUDGET_MS);
      }
      if (deadlineFired)
        throw new Error(stepTimedOutMessage(request.totalTimeoutMs));
      if (
        retryInSession &&
        !request.resumeSessionId &&
        outcome.isError &&
        outcome.contextLost &&
        !retriedWithTask
      ) {
        retriedWithTask = true;
        retryInSession = false;
        sessionId = undefined;
        prompt = `${taskPrompt}\n\n${prompt}`;
        attempt -= 1;
        continue;
      }
      if (request.resumeSessionId && outcome.contextLost) {
        throw new Error(
          outcome.message ||
            `Cursor session ${request.resumeSessionId} could not be resumed.`,
        );
      }
      if (outcome.cancelled || signal.aborted) {
        return {
          status: 'cancelled',
          transcript: `${transcript.join('\n')}\n`,
          failure: {
            version: 1,
            provider: 'cursor',
            agent_harness: 'cursor',
            ...(sessionId ? { session_id: sessionId } : {}),
            had_agent_activity: hadActivity,
            message: CURSOR_STEP_CANCELLED_MESSAGE,
          },
        };
      }
      const launchFailed = outcome.isError ? launchFailure() : undefined;
      if (launchFailed) {
        const { code } = launchFailed;
        pushTranscriptLine(
          JSON.stringify({
            type: 'cursor_launch_error',
            code: code ?? null,
            message: launchFailed.message,
          }),
        );
        throw new Error(
          code
            ? `Couldn't start Cursor (${code}). Try again.`
            : "Couldn't start Cursor. Try again.",
        );
      }
      if (outcome.isError)
        throw new Error(
          isAcpDeadlineMessage(outcome.message)
            ? stepTimedOutMessage(request.totalTimeoutMs)
            : outcome.message || 'Cursor workflow turn failed.',
        );
      try {
        const structured = request.schema
          ? parseStructuredResponseText(stripCodeFence(outcome.responseText))
          : undefined;
        if (request.schema && structured !== undefined) {
          const validation = validateAgainstSchema(request.schema, structured);
          if (!validation.ok) {
            throw new Error(
              validation.error ||
                'Response did not match the requested schema.',
            );
          }
        }
        const proposedPlan =
          request.permissionPreset === 'plan'
            ? extractProposedPlan(outcome.responseText)
            : undefined;
        return {
          status: 'success',
          sessionId: sessionId ?? '',
          rawText: outcome.responseText,
          ...(structured !== undefined ? { structured } : {}),
          transcript: `${transcript.join('\n')}\n`,
          ...(proposedPlan ? { proposedPlan } : {}),
          usage: usageToHelperUsage(lastUsage),
        };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (request.schema && attempt < maxAttempts) {
          prompt = buildCodexStructuredOutputRetryPrompt(
            request.schema,
            lastError.message,
          );
          retryInSession = Boolean(sessionId);
          continue;
        }
        throw lastError;
      }
    }
    throw lastError ?? new Error('Cursor workflow turn failed.');
  } catch (error) {
    endSetup();
    const message = error instanceof Error ? error.message : String(error);
    const classification = classifyAgentFailure({
      provider: 'cursor',
      accountScope: 'native',
      model: request.model,
      events: transcriptEvents,
      error,
    });
    return {
      status: signal.aborted ? 'cancelled' : 'failure',
      transcript: `${transcript.join('\n')}\n`,
      failure: {
        version: 1,
        provider: 'cursor',
        agent_harness: 'cursor',
        ...(sessionId ? { session_id: sessionId } : {}),
        had_agent_activity: hadActivity,
        ...(classification ? { classification } : {}),
        message,
      },
    };
  }
}
