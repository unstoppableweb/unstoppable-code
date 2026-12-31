import type { BrowserWindow } from 'electron';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { codexServiceTierForModelConfig } from '@canopy/execution-engine/lib/codex-model-config';
import {
  readHelperUsage,
  type HelperUsage,
} from '@canopy/execution-engine/lib/helper-usage';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  getEffectiveModelContextWindow,
  getModelSource,
  getProviderForModel,
  normalizeThinkingForProvider,
  type AgentAuditEntry,
  type AgentAuditToolCounts,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import type {
  ExecutionState,
  PipelineAdvisorEvent,
  PipelineAdvisorSnapshot,
  PipelineAdvisorTurnKind,
} from '@canopy/execution-engine/types/pipeline';
import {
  runHelperThroughWorker,
  linkHelperAbort,
} from '../helper-runs/helper-runs';
import { thinkingLevelForChosenModel } from '@canopy/desktop-shared/lib/model-thinking-preference';
import { sendToWindow } from '../lib/window-send';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  findModelHarnessAssignmentsRefusal,
  resolveFreshPinHarness,
} from '../models/fresh-pin-harness';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import {
  resolveHelperInvocation,
  resolveHelperWorkOwner,
} from '../ollama/helper-invocation';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import type {
  ExecutionHandle,
  ExecutionRuntime,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import { runPipelineAdvisorSdkTurn } from './pipeline-advisor-sdk';
import {
  buildPipelineAdvisorDigest,
  PipelineAdvisorContextTooSmallError,
  resolvePipelineAdvisorInputBudget,
} from '@canopy/execution-engine/node/pipelines/advisor-input';
import {
  readPipelineAdvisorSnapshot,
  writePipelineAdvisorSnapshot,
} from './pipeline-advisor-store';
import {
  PIPELINE_ADVISOR_MODEL_BLOCKED_MESSAGE as MODEL_BLOCKED_MESSAGE,
  PIPELINE_ADVISOR_REPORT_SCHEMA,
  PIPELINE_ADVISOR_SYSTEM_PROMPT,
  applyAdvisorFailure,
  applyAdvisorSuccess,
  buildAdvisorPrompt,
  createInitialAdvisorSnapshot,
  isTerminalAdvisorStatus,
  isTerminalPipelineStatus,
  normalizeAdvisorReport,
  resetTerminalAdvisorSnapshotForActivePipeline,
  shouldSkipFinalTurn,
} from '@canopy/execution-engine/node/pipelines/advisor-turn';
import { loadNestedRootPipelineExecutionId } from './root-pipeline-execution';

const INITIAL_DELAY_MS = 5_000;
const BACKOFF_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];
export interface WatchPipelineExecutionForAdvisorOptions {
  handle: ExecutionHandle;
  runtime: ExecutionRuntime;
  getWindow: () => BrowserWindow | null;
}

export interface RunPipelineAdvisorForExistingExecutionOptions {
  executionId: string;
  runtime: ExecutionRuntime;
  getWindow: () => BrowserWindow | null;
}

interface ActiveAdvisor {
  executionId: string;
  handle?: ExecutionHandle;
  runtime: ExecutionRuntime;
  getWindow: () => BrowserWindow | null;
  getState: () => ExecutionState;
  snapshot: PipelineAdvisorSnapshot;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  periodicPending: boolean;
  finalPending: boolean;
  shuttingDown: boolean;
  initialized: boolean;
  oneShot: boolean;
  /**
   * Automatic monitoring covers failed runs only (CAN-10327): no turn runs
   * until the run ends, and then one final turn only when it failed.
   */
  failedOnly: boolean;
  /** This advisor has written its snapshot at least once. */
  persisted: boolean;
  /** This advisor has begun writing its snapshot (CAN-9910). */
  writeStarted: boolean;
  activeTaskKey?: string;
  abortController?: AbortController;
}

export function getPipelineAdvisorService(): PipelineAdvisorService {
  return pipelineAdvisorService;
}

export class PipelineAdvisorService {
  private readonly active = new Map<string, ActiveAdvisor>();
  /** Listeners notified the instant main begins writing a run's snapshot. */
  private readonly writeListeners = new Map<
    string,
    Set<(snapshot: PipelineAdvisorSnapshot) => void>
  >();
  /** Follows core-daemon's snapshot of a run main took but does not write. */
  private handoverFollow?: (
    executionId: string,
    getWindow: () => BrowserWindow | null,
  ) => void;

  /**
   * Whether this process watches the run now. A live run's watcher stays in
   * Electron main until the watcher handover (CAN-9910 run-advisor S2): its
   * manual turn runs here, so the run keeps one snapshot writer.
   */
  isWatching(executionId: string): boolean {
    return this.active.has(executionId);
  }

  /**
   * Notifies `listener` whenever this process begins writing `executionId`'s
   * snapshot, before the write hits disk. Returns a cleanup that removes the
   * listener and drops empty map entries so long-lived sessions retain nothing
   * once follows end (CAN-9910 run-advisor S1).
   */
  onWriteStart(
    executionId: string,
    listener: (snapshot: PipelineAdvisorSnapshot) => void,
  ): () => void {
    let listeners = this.writeListeners.get(executionId);
    if (!listeners) {
      listeners = new Set();
      this.writeListeners.set(executionId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.writeListeners.get(executionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.writeListeners.delete(executionId);
    };
  }

  /**
   * Sets how a watch that writes nothing follows core-daemon's snapshot of
   * the run it took over (CAN-9910): read-only, through the daemon's
   * redacted advisor reads, until it settles or main writes.
   */
  setHandoverFollow(
    follow: (
      executionId: string,
      getWindow: () => BrowserWindow | null,
    ) => void,
  ): void {
    this.handoverFollow = follow;
  }

  watchExecution(options: WatchPipelineExecutionForAdvisorOptions): void {
    const existing = this.active.get(options.handle.id);
    if (existing) {
      if (existing.handle === options.handle) {
        return;
      }

      const existingStatus = existing.getState().status;
      const nextStatus = options.handle.getState().status;
      if (
        isTerminalPipelineStatus(existingStatus) &&
        !isTerminalPipelineStatus(nextStatus)
      ) {
        this.interruptActive(existing, 'Workflow Advisor interrupted by retry');
      } else {
        return;
      }
    }

    const active: ActiveAdvisor = {
      ...options,
      executionId: options.handle.id,
      getState: () => options.handle.getState(),
      snapshot: createInitialAdvisorSnapshot(
        options.runtime.executionsDir,
        options.handle.id,
        options.handle.getState().started_at,
      ),
      timer: null,
      running: false,
      periodicPending: false,
      finalPending: false,
      shuttingDown: false,
      initialized: false,
      oneShot: false,
      failedOnly: false,
      persisted: false,
      writeStarted: false,
    };
    this.active.set(options.handle.id, active);

    void this.initialize(active).catch((error: unknown): void => {
      if (active.shuttingDown) {
        return;
      }
      active.snapshot = applyAdvisorFailure(active.snapshot, error, false);
      if (this.retireRefusedSetup(active, error)) return;
      void this.persistAndEmit(active);
    });

    void options.handle.waitForCompletion().then(
      () => {
        this.requestFinalTurn(active);
      },
      () => {
        this.requestFinalTurn(active);
      },
    );
  }

  async runForExistingExecution(
    options: RunPipelineAdvisorForExistingExecutionOptions,
  ): Promise<PipelineAdvisorSnapshot> {
    const existing = this.active.get(options.executionId);
    if (existing) {
      return this.runForExistingActiveAdvisor(existing);
    }

    const preferences = await readPreferencesFile();
    const state = await loadExecutionState(
      options.executionId,
      options.runtime.executionsDir,
    );
    if (!state) {
      throw new Error(`Execution "${options.executionId}" not found`);
    }

    const active: ActiveAdvisor = {
      executionId: state.id,
      runtime: options.runtime,
      getWindow: options.getWindow,
      getState: () => state,
      snapshot: createInitialAdvisorSnapshot(
        options.runtime.executionsDir,
        state.id,
        state.started_at,
      ),
      timer: null,
      running: false,
      periodicPending: false,
      finalPending: false,
      shuttingDown: false,
      initialized: true,
      oneShot: true,
      failedOnly: false,
      persisted: false,
      writeStarted: false,
    };
    this.active.set(state.id, active);

    try {
      active.snapshot = await this.loadOrCreateSnapshot(active, preferences);
      const turnKind = isTerminalPipelineStatus(state.status)
        ? 'final'
        : 'initial';
      if (turnKind === 'final' && shouldSkipFinalTurn(active.snapshot, state)) {
        this.active.delete(state.id);
        return active.snapshot;
      }
      active.snapshot = {
        ...active.snapshot,
        status: 'starting',
        nextUpdateAt: undefined,
        lastUpdatedAt: new Date().toISOString(),
      };
      await this.persistAndEmit(active);
      void this.runTurn(active, turnKind);
      return active.snapshot;
    } catch (error) {
      this.active.delete(state.id);
      throw error;
    }
  }

  private async runForExistingActiveAdvisor(
    active: ActiveAdvisor,
  ): Promise<PipelineAdvisorSnapshot> {
    if (active.running || active.shuttingDown) {
      return active.snapshot;
    }

    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = null;
    }

    if (active.failedOnly) {
      // A failed-runs-only watch has not loaded its snapshot yet. The manual
      // turn runs now and the watch keeps waiting for a failure after it.
      // Busy while loading, so a second request or the run's end waits.
      active.running = true;
      try {
        active.snapshot = await this.loadOrCreateSnapshot(
          active,
          await readPreferencesFile(),
        );
      } catch (error) {
        active.running = false;
        // A run that ended while loading must still get its failure review.
        if (active.finalPending) {
          active.finalPending = false;
          this.requestFinalTurn(active);
        }
        throw error;
      }
      active.running = false;
      // A run that ended while loading left finalPending, which afterTurn
      // runs once this manual turn is done.
      if (active.shuttingDown) {
        return active.snapshot;
      }
    }

    const state = await this.getFreshState(active);
    // A setup refused while this read was pending retired the entry; saving
    // its placeholder would let a later Run start on it (CAN-4706).
    if (active.shuttingDown || this.active.get(active.executionId) !== active) {
      return active.snapshot;
    }
    const turnKind: PipelineAdvisorTurnKind = isTerminalPipelineStatus(
      state.status,
    )
      ? 'final'
      : active.snapshot.reports.length === 0
        ? 'initial'
        : 'periodic';

    if (turnKind === 'final' && shouldSkipFinalTurn(active.snapshot, state)) {
      this.active.delete(active.executionId);
      return active.snapshot;
    }

    active.initialized = true;
    active.snapshot = {
      ...active.snapshot,
      status: 'starting',
      nextUpdateAt: undefined,
      lastUpdatedAt: new Date().toISOString(),
    };
    await this.persistAndEmit(active);
    void this.runTurn(active, turnKind, { manual: true });
    return active.snapshot;
  }

  shutdown(reason: 'app-quit' | 'fatal-exit' = 'app-quit'): void {
    const message =
      reason === 'app-quit'
        ? 'Workflow Advisor interrupted by app shutdown'
        : 'Workflow Advisor interrupted by fatal exit';
    for (const active of Array.from(this.active.values())) {
      this.interruptActive(active, message);
    }
    this.active.clear();
  }

  private interruptActive(active: ActiveAdvisor, message: string): void {
    active.shuttingDown = true;
    active.abortController?.abort();
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = null;
    }
    if (active.activeTaskKey) {
      getExecutionObservabilityIngest().finalizeObservedTask(
        active.activeTaskKey,
        'interrupted',
        message,
      );
    }
    this.active.delete(active.executionId);
  }

  private async initialize(active: ActiveAdvisor): Promise<void> {
    const preferences = await readPreferencesFile();
    if (active.shuttingDown) {
      return;
    }
    if (!preferences.pipelineAdvisorEnabled) {
      active.shuttingDown = true;
      this.active.delete(active.executionId);
      // A review core-daemon ran before the hand-over still settles in view.
      if (!active.writeStarted && !active.running) {
        this.handoverFollow?.(active.executionId, active.getWindow);
      }
      return;
    }

    if (preferences.pipelineAdvisorAutomaticRuns === 'failed') {
      // Nothing is written or run until the run ends; requestFinalTurn then
      // runs one turn only if it failed. Until then a review core-daemon ran
      // before the hand-over still settles in view.
      active.failedOnly = true;
      if (!active.writeStarted && !active.running) {
        this.handoverFollow?.(active.executionId, active.getWindow);
      }
      active.initialized = true;
      if (active.finalPending) {
        active.finalPending = false;
        this.requestFinalTurn(active);
      }
      return;
    }

    const snapshot = await this.loadOrCreateSnapshot(active, preferences);
    if (active.shuttingDown) {
      return;
    }
    active.snapshot = snapshot;
    await this.persistAndEmit(active);
    if (active.shuttingDown) {
      return;
    }
    active.initialized = true;
    if (active.finalPending) {
      active.finalPending = false;
      this.requestFinalTurn(active);
      return;
    }
    active.timer = setTimeout(() => {
      active.timer = null;
      const state = active.getState();
      if (isTerminalPipelineStatus(state.status)) {
        this.requestFinalTurn(active);
      } else {
        void this.runTurn(active, 'initial');
      }
    }, INITIAL_DELAY_MS);
  }

  private async loadOrCreateSnapshot(
    active: ActiveAdvisor,
    preferences: PreferencesData,
  ): Promise<PipelineAdvisorSnapshot> {
    const existing = await readPipelineAdvisorSnapshot(
      active.runtime.executionsDir,
      active.executionId,
    );
    const model = existing?.model ?? preferences.pipelineAdvisorModel;
    let snapshot: PipelineAdvisorSnapshot;
    if (existing) {
      const pipelineStartedAt = active.getState().started_at;
      if (
        isTerminalAdvisorStatus(existing.status) &&
        !isTerminalPipelineStatus(active.getState().status)
      ) {
        snapshot = resetTerminalAdvisorSnapshotForActivePipeline(
          existing,
          pipelineStartedAt,
        );
      } else {
        snapshot = {
          ...existing,
          pipelineStartedAt: existing.pipelineStartedAt ?? pipelineStartedAt,
        };
      }
    } else {
      const resolvedHarness = resolveFreshPinHarness(model, {
        intent: 'workflow-advisor',
      });
      if (resolvedHarness !== 'claude' && resolvedHarness !== 'codex') {
        throw new Error(
          `Configured Workflow Advisor model has no execution harness: ${model}`,
        );
      }
      snapshot = {
        ...active.snapshot,
        pipelineStartedAt: active.getState().started_at,
        provider: resolvedHarness,
        model,
        // Settings no longer offers this level, so the saved value is the
        // default; clamp it here to what the chosen model supports.
        thinkingLevel: thinkingLevelForChosenModel(
          model,
          preferences.pipelineAdvisorThinkingLevel,
        ),
        lastUpdatedAt: new Date().toISOString(),
      };
    }
    const state = active.getState();
    const workOwner = await resolveHelperWorkOwner({
      workspaceId: state.project_id,
      executionContext: state.execution_context,
    });
    if (
      (await isModelBlockedByStoredPolicy(model, workOwner)) &&
      !shouldSkipFinalTurn(snapshot, active.getState())
    ) {
      return applyAdvisorFailure(
        snapshot,
        new Error(MODEL_BLOCKED_MESSAGE),
        false,
      );
    }
    return snapshot;
  }

  private requestFinalTurn(active: ActiveAdvisor): void {
    if (active.shuttingDown || this.active.get(active.executionId) !== active) {
      return;
    }
    if (!active.initialized) {
      active.finalPending = true;
      return;
    }
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = null;
    }
    if (active.running) {
      active.finalPending = true;
      return;
    }
    void this.runTurn(active, 'final');
  }

  private requestPeriodicTurn(active: ActiveAdvisor): void {
    if (active.shuttingDown) {
      return;
    }
    if (active.running) {
      active.periodicPending = true;
      return;
    }
    void this.runTurn(active, 'periodic');
  }

  private async runTurn(
    active: ActiveAdvisor,
    kind: PipelineAdvisorTurnKind,
    options: { readonly manual?: boolean } = {},
  ): Promise<void> {
    if (active.running || active.shuttingDown) {
      if (kind === 'final') {
        active.finalPending = true;
      } else {
        active.periodicPending = true;
      }
      return;
    }

    const state = await this.getFreshState(active);
    if (kind !== 'final' && isTerminalPipelineStatus(state.status)) {
      kind = 'final';
    }
    if (active.failedOnly && !options.manual) {
      if (kind !== 'final' || state.status !== 'failure') {
        if (kind === 'final') {
          // A manual turn earlier in this run left a snapshot waiting; settle
          // it without another turn.
          if (active.persisted) {
            active.snapshot = {
              ...active.snapshot,
              status:
                state.status === 'cancelled'
                  ? 'cancelled'
                  : active.snapshot.reports.length > 0
                    ? 'completed'
                    : 'failed',
              nextUpdateAt: undefined,
              lastUpdatedAt: new Date().toISOString(),
            };
            await this.persistAndEmit(active);
          }
          this.active.delete(active.executionId);
        }
        return;
      }
      active.running = true;
      try {
        const preferences = await readPreferencesFile();
        // Monitoring turned off while the run went on: no review.
        if (!preferences.pipelineAdvisorEnabled) {
          this.active.delete(active.executionId);
          return;
        }
        active.snapshot = await this.loadOrCreateSnapshot(active, preferences);
      } catch (error) {
        if (!active.shuttingDown) {
          active.snapshot = applyAdvisorFailure(active.snapshot, error, true);
          if (!this.retireRefusedSetup(active, error))
            await this.persistAndEmit(active);
        }
        this.active.delete(active.executionId);
        return;
      } finally {
        active.running = false;
      }
      if (active.shuttingDown) {
        return;
      }
    }
    if (kind === 'final' && shouldSkipFinalTurn(active.snapshot, state)) {
      this.active.delete(active.executionId);
      return;
    }

    active.running = true;
    const abortController = new AbortController();
    active.abortController = abortController;
    active.snapshot = {
      ...active.snapshot,
      status: 'running',
      nextUpdateAt: undefined,
      lastUpdatedAt: new Date().toISOString(),
    };
    await this.persistAndEmit(active);

    const buildPrompt = (digest: string): string =>
      buildAdvisorPrompt(kind, {
        executionId: active.snapshot.executionId,
        pipelineStatus: state.status,
        digest,
      });
    // Replaced by the real digest once the model, and so its window, is known.
    let userPrompt = buildPrompt('(The run digest was not built.)');
    const startedAt = new Date().toISOString();
    const taskKey = `pipeline-advisor:${state.id}:${kind}:${startedAt}`;
    active.activeTaskKey = taskKey;
    const observability = getExecutionObservabilityIngest();
    void loadNestedRootPipelineExecutionId(
      state,
      async (executionId) =>
        (await loadExecutionState(executionId, active.runtime.executionsDir)) ??
        undefined,
    )
      .then((rootPipelineExecutionId) => {
        if (rootPipelineExecutionId !== undefined) {
          observability.updateObservedTask(taskKey, {
            rootPipelineExecutionId,
          });
        }
      })
      .catch(() => undefined);
    observability.startObservedTask(
      taskKey,
      createAuditEntry({
        taskKey,
        startedAt,
        state,
        snapshot: active.snapshot,
      }),
    );
    let transcriptSeeded = false;
    const seedTranscript = (
      provider: PipelineAdvisorSnapshot['provider'],
    ): void => {
      observability.seedTranscript(taskKey, {
        provider,
        originalText: userPrompt,
        submittedText: `${PIPELINE_ADVISOR_SYSTEM_PROMPT}\n\n${userPrompt}`,
        planMode: false,
        injectedPrompts: [
          {
            kind: 'system_prompt_append',
            provider,
            applicationCondition: 'helper_task_system_prompt',
            text: PIPELINE_ADVISOR_SYSTEM_PROMPT,
          },
        ],
      });
      transcriptSeeded = true;
    };

    let turnUsage: HelperUsage = {};
    let disposeInvocation: (() => void) | undefined;
    try {
      const workOwner = await resolveHelperWorkOwner({
        workspaceId: state.project_id,
        executionContext: state.execution_context,
      });
      if (
        await isModelBlockedByStoredPolicy(active.snapshot.model, workOwner)
      ) {
        throw new Error(MODEL_BLOCKED_MESSAGE);
      }
      const invocation = await resolveHelperInvocation(
        active.snapshot.model,
        undefined,
        {
          allowNoNativeAuthFallback: false,
          workspaceId: state.project_id,
          executionContext: state.execution_context,
          signal: abortController.signal,
        },
      );
      disposeInvocation = invocation.dispose;
      if (active.shuttingDown) {
        return;
      }
      if (active.snapshot.provider !== invocation.harness) {
        active.snapshot = {
          ...active.snapshot,
          provider: invocation.harness,
          sdkSessionId: undefined,
          thinkingLevel: normalizeThinkingForProvider(
            active.snapshot.thinkingLevel,
            invocation.harness,
          ),
          lastUpdatedAt: new Date().toISOString(),
        };
        await this.persistAndEmit(active);
        if (active.shuttingDown) {
          return;
        }
      }
      const runtimeModel = invocation.sdkModel ?? active.snapshot.model;
      const budget = resolvePipelineAdvisorInputBudget({
        contextWindow: advisorContextWindow(
          active.snapshot.model,
          runtimeModel,
          invocation,
        ),
        instructions: `${PIPELINE_ADVISOR_SYSTEM_PROMPT}\n${JSON.stringify(
          PIPELINE_ADVISOR_REPORT_SCHEMA,
        )}\n${buildPrompt('')}`,
      });
      const digest = await buildPipelineAdvisorDigest({
        state,
        executionDataDir: active.snapshot.executionDataDir,
        digestTokens: budget.digestTokens,
        previousReport: active.snapshot.latestReport,
      });
      userPrompt = buildPrompt(digest.text);
      seedTranscript(invocation.harness);
      observability.updateObservedTask(taskKey, {
        provider: invocation.providerType,
        modelSource: invocation.source,
        executionHarness: invocation.harness,
        serviceTier:
          invocation.harness === 'codex'
            ? codexServiceTierForModelConfig(state.model_config)
            : undefined,
        ...(invocation.aiCreditsRouted ? { aiCreditsRouted: true } : {}),
      });
      // A proxy account served the turn, not the user's own login (CAN-4030).
      if (invocation.accountProxyRouted) {
        observability.markObservedTaskAccountProxyRouted(taskKey);
      }
      const result = await runHelperThroughWorker({
        kind: 'pipeline_advisor',
        model: active.snapshot.model,
        scope: {
          ...(state.project_id !== undefined
            ? { workspaceId: state.project_id }
            : {}),
          ...(state.worktree_id !== undefined
            ? { worktreeId: state.worktree_id }
            : {}),
          executionId: state.id,
        },
        origin: 'system',
        workOwner,
        signal: abortController.signal,
        launch: async (workerSignal) => {
          const unlink = linkHelperAbort(workerSignal, abortController);
          try {
            return await runPipelineAdvisorSdkTurn({
              abortController,
              waitForQuotaRecovery: invocation.waitForQuotaRecovery,
              provider: invocation.harness,
              providerType: invocation.providerType,
              model: runtimeModel,
              modelConfig: state.model_config,
              envOverride: invocation.envOverride,
              codexConfig: invocation.codexConfig,
              codexSpeedRoute: {
                selectedModel: active.snapshot.model,
                modelSource: invocation.source,
                providerType: invocation.providerType,
                gateway: invocation.aiCreditsRouted ? 'ai-credits' : null,
              },
              thinkingLevel: active.snapshot.thinkingLevel,
              executionDataDir: active.snapshot.executionDataDir,
              systemPrompt: PIPELINE_ADVISOR_SYSTEM_PROMPT,
              userPrompt,
              schema: PIPELINE_ADVISOR_REPORT_SCHEMA,
              observabilityTaskKey: taskKey,
              workspaceId: state.project_id,
            });
          } finally {
            unlink();
          }
        },
        usageOf: (result) => result.usage,
      });
      turnUsage = result.usage;
      if (active.shuttingDown) {
        return;
      }
      observability.updateObservedTask(taskKey, {
        sdkSessionId: result.sdkSessionId,
        model: active.snapshot.model,
      });
      const latestState = await this.getFreshState(active);
      const report = normalizeAdvisorReport({
        value: result.report,
        executionId: active.snapshot.executionId,
        kind,
        pipelineStatus: latestState.status,
        state: latestState,
      });
      active.snapshot = applyAdvisorSuccess(
        active.snapshot,
        report,
        result.sdkSessionId,
        latestState,
      );
      await this.persistAndEmit(active);
      observability.finalizeObservedTask(
        taskKey,
        'success',
        undefined,
        result.usage,
      );
    } catch (error) {
      if (active.shuttingDown) {
        return;
      }
      if (!transcriptSeeded) {
        seedTranscript(active.snapshot.provider);
      }
      turnUsage = readHelperUsage(error) ?? turnUsage;
      // A run keeps its advisor model, so a window too small for the digest
      // fails every later turn too: end this watch with the failure.
      const unrecoverable =
        error instanceof PipelineAdvisorContextTooSmallError;
      active.snapshot = applyAdvisorFailure(
        active.snapshot,
        error,
        kind === 'final' || unrecoverable,
        !unrecoverable,
      );
      await this.persistAndEmit(active);
      if (unrecoverable) {
        active.shuttingDown = true;
        this.active.delete(active.executionId);
      }
      observability.finalizeObservedTask(
        taskKey,
        'failure',
        error instanceof Error ? error.message : String(error),
        turnUsage,
      );
    } finally {
      disposeInvocation?.();
      active.running = false;
      active.activeTaskKey = undefined;
      active.abortController = undefined;
      if (!active.shuttingDown) {
        await this.afterTurn(active, kind);
      }
    }
  }

  private async afterTurn(
    active: ActiveAdvisor,
    kind: PipelineAdvisorTurnKind,
  ): Promise<void> {
    if (active.finalPending) {
      active.finalPending = false;
      await this.runTurn(active, 'final');
      return;
    }
    if (kind === 'final') {
      this.active.delete(active.executionId);
      return;
    }
    const state = await this.getFreshState(active);
    if (isTerminalPipelineStatus(state.status)) {
      await this.runTurn(active, 'final');
      return;
    }
    if (active.failedOnly) {
      // Back to waiting for the run to end; no periodic turns.
      return;
    }
    if (active.oneShot) {
      const preferences = await readPreferencesFile();
      if (
        !preferences.pipelineAdvisorEnabled ||
        preferences.pipelineAdvisorAutomaticRuns === 'failed' ||
        active.snapshot.reports.length === 0
      ) {
        this.active.delete(active.executionId);
        return;
      }
      active.oneShot = false;
    }
    if (active.periodicPending) {
      active.periodicPending = false;
      await this.runTurn(active, 'periodic');
      return;
    }
    this.schedulePeriodic(active);
  }

  private schedulePeriodic(active: ActiveAdvisor): void {
    const delay =
      BACKOFF_MS[Math.min(active.snapshot.backoffIndex, BACKOFF_MS.length - 1)];
    const nextUpdateAt = new Date(Date.now() + delay).toISOString();
    active.snapshot = {
      ...active.snapshot,
      status: active.snapshot.status === 'failed' ? 'failed' : 'waiting',
      nextUpdateAt,
      backoffIndex: active.snapshot.backoffIndex + 1,
      lastUpdatedAt: new Date().toISOString(),
    };
    void this.persistAndEmit(active);
    active.timer = setTimeout(() => {
      active.timer = null;
      this.requestPeriodicTurn(active);
    }, delay);
  }

  private async getFreshState(active: ActiveAdvisor): Promise<ExecutionState> {
    const live = active.getState();
    const stored = await loadExecutionState(
      active.executionId,
      active.runtime.executionsDir,
    ).catch(() => null);
    // A watched run's handle knows it ended before its state file may say so.
    if (
      !stored ||
      (active.handle &&
        isTerminalPipelineStatus(live.status) &&
        !isTerminalPipelineStatus(stored.status))
    ) {
      return live;
    }
    return stored;
  }

  /**
   * A setup refused because main hasn't read the model harness assignments
   * (CAN-4706) shows its failure but saves nothing and retires the entry: a
   * saved placeholder would let a manual Run start on it. The next Run sets
   * up again and is refused until the assignments are read.
   */
  private retireRefusedSetup(active: ActiveAdvisor, error: unknown): boolean {
    if (findModelHarnessAssignmentsRefusal(error) === undefined) return false;
    active.shuttingDown = true;
    if (this.active.get(active.executionId) === active)
      this.active.delete(active.executionId);
    emitAdvisorEvent(active.getWindow, active.snapshot);
    return true;
  }

  private async persistAndEmit(active: ActiveAdvisor): Promise<void> {
    // Marked and notified first: a daemon read in flight is never relayed
    // after this, and initialize never starts a hand-over follow afterward.
    active.writeStarted = true;
    const listeners = this.writeListeners.get(active.executionId);
    if (listeners) {
      for (const listener of [...listeners]) {
        listener(active.snapshot);
      }
    }
    await writePipelineAdvisorSnapshot(
      active.runtime.executionsDir,
      active.snapshot,
    );
    active.persisted = true;
    emitAdvisorEvent(active.getWindow, active.snapshot);
  }
}

export function emitAdvisorEvent(
  getWindow: () => BrowserWindow | null,
  snapshot: PipelineAdvisorSnapshot,
): void {
  const event: PipelineAdvisorEvent = {
    executionId: snapshot.executionId,
    snapshot,
    timestamp: new Date().toISOString(),
  };
  sendToWindow(getWindow(), PIPELINE_CHANNELS.ADVISOR_EVENT, event);
}

/**
 * The context window of the route that runs the advisor: an organization
 * gateway's listed window, else the model catalog's for the native or AI
 * Credits route. Unknown windows fall back to a conservative size.
 */
function advisorContextWindow(
  selectedModel: string,
  runtimeModel: string,
  invocation: { aiCreditsRouted: boolean; modelGatewayRouted?: boolean },
): number | undefined {
  if (invocation.modelGatewayRouted) {
    const gatewayWindow =
      resolveGatewayModelEntry(selectedModel)?.contextWindow ??
      resolveGatewayModelEntry(runtimeModel)?.contextWindow;
    if (gatewayWindow !== undefined) return gatewayWindow;
  }
  return (
    getEffectiveModelContextWindow(selectedModel, invocation.aiCreditsRouted) ??
    getEffectiveModelContextWindow(runtimeModel, invocation.aiCreditsRouted)
  );
}

function createAuditEntry(args: {
  taskKey: string;
  startedAt: string;
  state: ExecutionState;
  snapshot: PipelineAdvisorSnapshot;
}): AgentAuditEntry {
  const configuredProvider =
    getProviderForModel(args.snapshot.model) ?? args.snapshot.provider;
  return {
    id: `${args.taskKey}:${args.startedAt}`,
    eventType: 'pipeline_advisor',
    status: 'running',
    provider: configuredProvider,
    modelSource: getModelSource(args.snapshot.model),
    executionHarness: args.snapshot.provider,
    label: 'Workflow Advisor',
    startedAt: args.startedAt,
    model: args.snapshot.model,
    serviceTier:
      args.snapshot.provider === 'codex'
        ? codexServiceTierForModelConfig(args.state.model_config)
        : undefined,
    tokens: defaultTokens(),
    messageCount: 0,
    assistantMessageCount: 0,
    toolUseCount: 0,
    subAgentCount: 0,
    hasTranscript: false,
    toolCounts: defaultToolCounts(),
    projectId: args.state.project_id,
    worktreeId: args.state.worktree_id,
    pipelineId: args.state.pipeline_id,
    // Names the run in cost views when the advisor is its only cost, as for a
    // workflow with no agent steps (CAN-10327).
    pipelineName: args.state.pipeline_snapshot.name,
    pipelineExecutionId: args.state.id,
    linkTarget: {
      page: 'pipelines',
      kind: 'pipeline-execution',
      pipelineExecutionId: args.state.id,
    },
  };
}

function defaultTokens(): AgentAuditEntry['tokens'] {
  return {
    input: 0,
    output: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
  };
}

function defaultToolCounts(): AgentAuditToolCounts {
  return {
    thinking: 0,
    bash: 0,
    read: 0,
    readLines: 0,
    writeEdit: 0,
    plan: 0,
    fileEdit: 0,
    fileAdd: 0,
    fileDelete: 0,
    search: 0,
    grep: 0,
    web: 0,
    agent: 0,
    workflow: 0,
    tasks: 0,
    taskStop: 0,
    skills: 0,
    monitor: 0,
    claude: 0,
    scheduleWakeup: 0,
    askUser: 0,
    scriptOutput: 0,
    watcher: 0,
    canopy: 0,
    graph: 0,
    appAdvisor: 0,
    pipelineEditor: 0,
    mcp: 0,
    other: 0,
  };
}

const pipelineAdvisorService = new PipelineAdvisorService();
