import type { LedgerPendingTitleRecord } from '@canopy/core-runtime/node/ledger/store';
import {
  getExecutionHarnessForModel,
  requireProviderForModel,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import type {
  LedgerContainer,
  LedgerEntry,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol';
import {
  BACKGROUND_HELPER_PRIORITIES,
  enqueueBackgroundHelperTask,
  type BackgroundHelperPriority,
} from '../lib/background-helper-queue';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { ledgerDatabaseMayExist } from './lifecycle';
import { LEDGER_PENDING_TITLES_ON_DAEMON } from './daemon-ledger-lifecycle-route';
import { ledgerTaskViewScopeForContainer } from './view-scope';
import { generateChatSummary } from '@canopy/core-runtime/node/agent/session';

export const PENDING_TITLE_MAX_ATTEMPTS = 3;
export const PENDING_TITLE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const PENDING_TITLE_STARTUP_DELAY_MS = 15 * 1000;
export const PENDING_TITLE_SWEEP_INTERVAL_MS = 60 * 1000;
export const PENDING_TITLE_GENERATION_TIMEOUT_MS = 30 * 1000;

export interface PendingTitleEntryContext {
  readonly container: LedgerContainer;
  readonly entry: Pick<LedgerEntry, 'entryId' | 'content'>;
}

export interface PendingTitleOrchestratorHost {
  databaseMayExist(): Promise<boolean>;
  isEnabled(): boolean;
  listPendingTitles(): Promise<LedgerPendingTitleRecord[]>;
  recordPendingTitleAttempt(input: {
    readonly entryId: string;
  }): Promise<LedgerPendingTitleRecord | null>;
  readEntry(
    record: LedgerPendingTitleRecord,
  ): Promise<PendingTitleEntryContext | null>;
  resolvePendingTitle(input: {
    readonly entryId: string;
    readonly title: string | null;
  }): Promise<unknown>;
}

export interface PendingTitleGenerationInput {
  readonly record: LedgerPendingTitleRecord;
  readonly container: LedgerContainer;
  readonly entry: Pick<LedgerEntry, 'entryId' | 'content'>;
}

export interface PendingTitleSummaryInvocation {
  readonly projectId: string;
  readonly cwd: string;
  readonly observabilityTaskKey: string;
  readonly model?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly modelConfig?: AgentModelConfig;
  readonly workOwner: WorkOwner | null;
}

export interface PendingTitleSummarySettings {
  readonly model?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly modelConfig?: AgentModelConfig;
}

export interface PendingTitleSummaryGeneratorHost {
  readSettings(): Promise<PendingTitleSummarySettings>;
  resolveScope(container: LedgerContainer): {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly cwd: string;
  } | null;
  resolveWorkOwner(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Promise<WorkOwner | undefined>;
  generateChatSummary(
    text: string,
    invocation: PendingTitleSummaryInvocation,
  ): Promise<{
    readonly text: string;
    readonly fallback?: { readonly skipped?: true };
  }>;
}

export type PendingTitleSummaryGenerator = (
  input: PendingTitleGenerationInput,
) => Promise<string | null>;

export class PendingTitleGenerationSkippedError extends Error {
  constructor() {
    super('The title helper was skipped.');
    this.name = 'PendingTitleGenerationSkippedError';
  }
}

export function createPendingTitleSummaryGenerator(
  host: PendingTitleSummaryGeneratorHost,
): PendingTitleSummaryGenerator {
  return async (input: PendingTitleGenerationInput): Promise<string | null> => {
    const scope = host.resolveScope(input.container);
    if (scope === null) return null;
    const settings = await host.readSettings();
    let workOwner: WorkOwner | undefined;
    try {
      workOwner = await host.resolveWorkOwner({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch {}
    const result = await host.generateChatSummary(input.entry.content, {
      projectId: scope.projectId,
      cwd: scope.cwd,
      observabilityTaskKey: `helper:ledger-title:${input.record.ledgerId}/${input.record.entryId}`,
      ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: settings.thinkingLevel }),
      ...(settings.modelConfig === undefined
        ? {}
        : { modelConfig: settings.modelConfig }),
      workOwner: workOwner ?? null,
    });
    if (result.fallback?.skipped === true) {
      throw new PendingTitleGenerationSkippedError();
    }
    if (result.fallback !== undefined) return null;
    const title = result.text.trim();
    return title.length === 0 ? null : title;
  };
}

type GenerationOutcome =
  | { readonly timedOut: false; readonly title: string | null }
  | { readonly timedOut: true };

export interface PendingTitleOrchestratorOptions {
  readonly host: PendingTitleOrchestratorHost;
  readonly generateTitle: PendingTitleSummaryGenerator;
  readonly enqueue: (
    task: () => Promise<void>,
    priority: BackgroundHelperPriority,
  ) => Promise<unknown> | void;
  readonly isGenerationSkipped?: (
    readEntry: () => Promise<PendingTitleEntryContext | null>,
  ) => Promise<boolean>;
}

export class PendingTitleOrchestrator {
  private readonly options: PendingTitleOrchestratorOptions;
  private readonly scheduled = new Set<string>();
  private readonly activeStorage = new Set<Promise<unknown>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sweepInProgress: Promise<void> | undefined;
  private stopped = false;

  constructor(options: PendingTitleOrchestratorOptions) {
    this.options = options;
  }

  start(): void {
    if (this.stopped || this.timer !== undefined) return;
    this.scheduleSweep(PENDING_TITLE_STARTUP_DELAY_MS);
  }

  enqueue(record: LedgerPendingTitleRecord): void {
    if (this.stopped || this.scheduled.has(record.entryId)) return;
    const cleanupOnly = this.needsCleanup(record);
    if (!cleanupOnly && !this.isEnabled()) return;
    this.scheduled.add(record.entryId);
    const task = async (): Promise<void> => {
      try {
        await this.process(record);
      } catch {
      } finally {
        this.scheduled.delete(record.entryId);
      }
    };
    try {
      const queued = this.options.enqueue(
        task,
        BACKGROUND_HELPER_PRIORITIES.chatMetadata,
      );
      void Promise.resolve(queued).catch((): void => {
        this.scheduled.delete(record.entryId);
      });
    } catch {
      this.scheduled.delete(record.entryId);
    }
  }

  async sweep(): Promise<void> {
    if (this.stopped) return;
    if (this.sweepInProgress !== undefined) return this.sweepInProgress;
    const sweep = this.runSweep();
    this.sweepInProgress = sweep;
    try {
      await sweep;
    } finally {
      if (this.sweepInProgress === sweep) this.sweepInProgress = undefined;
    }
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    while (this.activeStorage.size > 0) {
      await Promise.allSettled(Array.from(this.activeStorage));
    }
  }

  private scheduleSweep(delayMs: number): void {
    const sweepTimer = setTimeout((): void => {
      void this.sweep()
        .catch((): void => undefined)
        .finally((): void => {
          if (!this.stopped && this.timer === sweepTimer) {
            this.scheduleSweep(PENDING_TITLE_SWEEP_INTERVAL_MS);
          }
        });
    }, delayMs);
    sweepTimer.unref?.();
    this.timer = sweepTimer;
  }

  private async runSweep(): Promise<void> {
    if (!this.isEnabled()) return;
    let mayExist = false;
    try {
      mayExist = await this.options.host.databaseMayExist();
    } catch {
      return;
    }
    if (this.stopped || !mayExist) return;
    let records: LedgerPendingTitleRecord[];
    try {
      records = await this.withStorage(() =>
        this.options.host.listPendingTitles(),
      );
    } catch {
      return;
    }
    if (this.stopped) return;
    for (const record of records) {
      if (this.needsCleanup(record)) {
        try {
          await this.resolve(record, null);
        } catch {}
      } else {
        this.enqueue(record);
      }
    }
  }

  private async process(record: LedgerPendingTitleRecord): Promise<void> {
    if (this.stopped) return;
    if (this.isStale(record) || record.attempts >= PENDING_TITLE_MAX_ATTEMPTS) {
      await this.resolve(record, null);
      return;
    }
    if (!this.isEnabled()) return;
    if (await this.isGenerationSkipped(record)) return;

    const attempted = await this.withStorage(() =>
      this.options.host.recordPendingTitleAttempt({ entryId: record.entryId }),
    );
    if (this.stopped || attempted === null) return;
    if (attempted.attempts > PENDING_TITLE_MAX_ATTEMPTS) {
      await this.resolve(record, null);
      return;
    }

    const context = await this.withStorage(() =>
      this.options.host.readEntry(attempted),
    );
    if (this.stopped) return;
    if (context === null) {
      await this.resolve(record, null);
      return;
    }

    const generation = this.options.generateTitle({
      record: attempted,
      container: context.container,
      entry: context.entry,
    });
    let title: string | null;
    let timedOut = false;
    try {
      const outcome = await this.raceDeadline(generation);
      timedOut = outcome.timedOut;
      title = outcome.timedOut ? null : outcome.title;
    } catch (error) {
      if (
        !(error instanceof PendingTitleGenerationSkippedError) &&
        attempted.attempts >= PENDING_TITLE_MAX_ATTEMPTS
      ) {
        await this.resolve(record, null);
      }
      return;
    }
    if (!this.stopped) {
      if (title !== null && title.trim().length > 0) {
        await this.resolve(record, title.trim());
      } else {
        await this.resolve(record, null);
      }
    }
    if (timedOut) await generation.catch((): null => null);
  }

  private async raceDeadline(
    generation: Promise<string | null>,
  ): Promise<GenerationOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<GenerationOutcome>((resolve) => {
      timer = setTimeout(
        () => resolve({ timedOut: true }),
        PENDING_TITLE_GENERATION_TIMEOUT_MS,
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([
        generation.then((title): GenerationOutcome => ({
          timedOut: false,
          title,
        })),
        deadline,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async resolve(
    record: Pick<LedgerPendingTitleRecord, 'entryId'>,
    title: string | null,
  ): Promise<void> {
    if (this.stopped) return;
    const { entryId } = record;
    await this.withStorage(() =>
      this.options.host.resolvePendingTitle({ entryId, title }),
    );
  }

  private withStorage<Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const work = Promise.resolve().then(operation);
    this.activeStorage.add(work);
    void work
      .finally((): void => {
        this.activeStorage.delete(work);
      })
      .catch((): void => undefined);
    return work;
  }

  private isEnabled(): boolean {
    try {
      return this.options.host.isEnabled();
    } catch {
      return false;
    }
  }

  private async isGenerationSkipped(
    record: LedgerPendingTitleRecord,
  ): Promise<boolean> {
    try {
      return (
        (await this.options.isGenerationSkipped?.(() =>
          this.withStorage(() => this.options.host.readEntry(record)),
        )) === true
      );
    } catch {
      return false;
    }
  }

  private isStale(record: LedgerPendingTitleRecord): boolean {
    const createdAt = Date.parse(record.createdAt);
    return (
      !Number.isFinite(createdAt) ||
      Date.now() - createdAt >= PENDING_TITLE_MAX_AGE_MS
    );
  }

  private needsCleanup(record: LedgerPendingTitleRecord): boolean {
    return (
      this.isStale(record) || record.attempts >= PENDING_TITLE_MAX_ATTEMPTS
    );
  }
}

let desktopOrchestrator: PendingTitleOrchestrator | undefined;

export function startDesktopPendingTitleOrchestrator(options: {
  readonly isEnabled: () => boolean;
}): void {
  if (desktopOrchestrator !== undefined) return;
  const readSettings = async (): Promise<PendingTitleSummarySettings> => {
    const { readPreferencesFile } = await import('../lib/preferences-store');
    const preferences = await readPreferencesFile();
    const model = preferences.summaryModel;
    const thinkingLevel = preferences.summaryThinkingLevel;
    const modelConfig =
      getExecutionHarnessForModel(model) === 'codex'
        ? resolveProviderModelConfig(
            'codex',
            { thinkingLevel },
            preferences.providerModelConfigDefaults,
          )
        : undefined;
    return {
      model,
      thinkingLevel,
      ...(modelConfig === undefined ? {} : { modelConfig }),
    };
  };
  const generateTitle = createPendingTitleSummaryGenerator({
    readSettings,
    resolveScope: (
      container: LedgerContainer,
    ): {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly cwd: string;
    } | null => {
      const scope = ledgerTaskViewScopeForContainer(container);
      return scope === null
        ? null
        : {
            ...scope,
            cwd: resolveWorktreeCwd(scope.projectId, scope.worktreeId),
          };
    },
    resolveWorkOwner: async (scope: {
      readonly projectId: string;
      readonly worktreeId: string;
    }): Promise<WorkOwner | undefined> => {
      const { resolveInvocationWorkOwner } =
        await import('../agents/work-owner');
      return resolveInvocationWorkOwner(scope);
    },
    generateChatSummary: async (
      text: string,
      invocation: PendingTitleSummaryInvocation,
    ): Promise<{
      readonly text: string;
      readonly fallback?: { readonly skipped?: true };
    }> => {
      return generateChatSummary(text, {
        model: invocation.model,
        thinkingLevel: invocation.thinkingLevel,
        modelConfig: invocation.modelConfig,
        cwd: invocation.cwd,
        workspaceId: invocation.projectId,
        workOwner: invocation.workOwner,
        observabilityTaskKey: invocation.observabilityTaskKey,
      });
    },
  });

  const host: PendingTitleOrchestratorHost = {
    databaseMayExist: ledgerDatabaseMayExist,
    isEnabled: options.isEnabled,
    listPendingTitles: () => LEDGER_PENDING_TITLES_ON_DAEMON.list(),
    recordPendingTitleAttempt: ({ entryId }) =>
      LEDGER_PENDING_TITLES_ON_DAEMON.attempt(entryId),
    readEntry: async (record): Promise<PendingTitleEntryContext | null> => {
      const read = await LEDGER_PENDING_TITLES_ON_DAEMON.read(
        record.ledgerId,
        record.entryId,
      );
      return read === null
        ? null
        : {
            container: read.container,
            entry: { entryId: read.entryId, content: read.content },
          };
    },
    resolvePendingTitle: ({ entryId, title }) =>
      LEDGER_PENDING_TITLES_ON_DAEMON.resolve(entryId, title),
  };

  const isGenerationSkipped = async (
    readEntry: () => Promise<PendingTitleEntryContext | null>,
  ): Promise<boolean> => {
    const { model } = await readSettings();
    if (model === undefined) return false;
    const provider = requireProviderForModel(model);
    const { isHelperNoBillingSourceRefusalCached } =
      await import('../agents/no-billing-source-refusal');
    if (!isHelperNoBillingSourceRefusalCached({ model }, provider))
      return false;
    const context = await readEntry();
    const scope =
      context === null
        ? null
        : ledgerTaskViewScopeForContainer(context.container);
    if (scope === null) return false;
    return isHelperNoBillingSourceRefusalCached(
      { model, projectId: scope.projectId },
      provider,
    );
  };

  desktopOrchestrator = new PendingTitleOrchestrator({
    host,
    generateTitle,
    isGenerationSkipped,
    enqueue: (task, priority): Promise<void> =>
      enqueueBackgroundHelperTask({
        priority,
        task,
      }),
  });
  desktopOrchestrator.start();
}

export function enqueueDesktopPendingTitle(
  record: LedgerPendingTitleRecord,
): void {
  desktopOrchestrator?.enqueue(record);
}

export async function shutdownDesktopPendingTitleOrchestrator(): Promise<void> {
  const orchestrator = desktopOrchestrator;
  desktopOrchestrator = undefined;
  await orchestrator?.shutdown();
}
