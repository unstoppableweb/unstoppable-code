// The code review scheduler: when an armed review regenerates its artifacts,
// and how. The host supplies every effect through the ports below. Each port
// returns its underlying call's promise as it is, so a run awaits exactly what
// the desktop scheduler awaited, in the same order.

export interface ReviewSchedulerScope {
  projectId: string;
  worktreeId: string;
}

export type ReviewArtifactKey = 'annotations' | 'logicDiff' | 'dataModelDiff';

/** Each artifact's data, as the host's store types it. */
export interface ReviewArtifactData {
  annotations: unknown;
  logicDiff: unknown;
  dataModelDiff: unknown;
}

export interface ReviewArtifact<Data> {
  status: string;
  data: Data | null;
  derivedFromFingerprint: string;
  generatedAt?: string;
  error?: string;
}

/** An artifact the scheduler writes. */
export interface WrittenReviewArtifact<Data> extends ReviewArtifact<Data> {
  status: 'generating' | 'ready' | 'error';
}

export type ReviewArtifactWrite<D extends ReviewArtifactData> = {
  [K in ReviewArtifactKey]: { key: K; artifact: WrittenReviewArtifact<D[K]> };
}[ReviewArtifactKey];

/** The review as the scheduler reads it; the store owns the full shape. */
export interface ReviewFileView<D extends ReviewArtifactData> {
  armed: boolean;
  annotations?: ReviewArtifact<D['annotations']>;
  diagrams: {
    logicDiff?: ReviewArtifact<D['logicDiff']>;
    dataModelDiff?: ReviewArtifact<D['dataModelDiff']>;
  };
}

export type ReviewGenerationResult =
  | { status: 'generated' | 'fresh' | 'empty' | 'queued' | 'stopped' }
  | { status: 'error'; error: string };

export interface ReviewRepoRef {
  repoPath: string;
}

export interface ReviewStorePort<
  D extends ReviewArtifactData,
  File extends ReviewFileView<D>,
> {
  projection(scope: ReviewSchedulerScope): Promise<{
    review: { armed: boolean };
    mutationFailure?: unknown;
  }>;
  file(scope: ReviewSchedulerScope): Promise<File>;
  setArmed(scope: ReviewSchedulerScope): Promise<File | null>;
  setArtifact(
    scope: ReviewSchedulerScope,
    write: ReviewArtifactWrite<D>,
  ): Promise<File | null>;
  removeDiagram(
    scope: ReviewSchedulerScope,
    key: 'dataModelDiff',
    fingerprint: string,
  ): Promise<File | null>;
  reevaluateAnchors(scope: ReviewSchedulerScope): Promise<File | null>;
}

export interface ReviewDiffPort<Repo extends ReviewRepoRef> {
  repos(scope: ReviewSchedulerScope): Promise<Repo[]>;
  fingerprint(repos: Repo[]): Promise<string>;
  bundle(repos: Repo[]): Promise<{ text: string }>;
}

/** The host's model choice for review runs; opaque to the scheduler. */
export interface ReviewSettingsPort<Settings, Selection> {
  read(): Promise<Settings>;
  /** Throws when the configured model has no way to run. */
  select(settings: Settings): Selection;
}

export interface ReviewGenerationRequest<Repo, Selection> {
  scope: ReviewSchedulerScope;
  taskKey: string;
  diffBundleText: string;
  repoPath: string;
  repos: Repo[];
  selection: Selection;
  userInitiated: boolean;
  signal?: AbortSignal;
}

export interface ReviewGenerated<Value, Usage> {
  value: Value | null | undefined;
  usage: Usage;
}

export interface ReviewDataModelValue<Diagram> {
  applicable: boolean;
  diagram?: Diagram | null;
}

export interface ReviewGeneratorPort<
  D extends ReviewArtifactData,
  Repo,
  Selection,
  Usage,
> {
  annotations(
    request: ReviewGenerationRequest<Repo, Selection>,
  ): Promise<ReviewGenerated<D['annotations'], Usage>>;
  sanitizeAnnotations(
    value: D['annotations'],
    repos: Repo[],
  ): Promise<D['annotations']>;
  logicDiff(
    request: ReviewGenerationRequest<Repo, Selection>,
  ): Promise<ReviewGenerated<D['logicDiff'], Usage>>;
  dataModelDiff(
    request: ReviewGenerationRequest<Repo, Selection>,
  ): Promise<ReviewGenerated<ReviewDataModelValue<D['dataModelDiff']>, Usage>>;
}

/** Observability for one artifact run; never throws. */
export interface ReviewObservePort<Selection, Usage> {
  start(
    key: ReviewArtifactKey,
    scope: ReviewSchedulerScope,
    fingerprint: string,
    selection: Selection,
  ): string;
  finalize(
    taskKey: string,
    outcome: 'success' | 'failure',
    message?: string,
    usage?: Usage,
  ): void;
}

export interface ReviewRegistryPort {
  /** The real scope a turn's composite key names, or null. */
  resolve(scopeKey: string): ReviewSchedulerScope | null;
}

export interface ReviewFencePort {
  stopped(scope: ReviewSchedulerScope): boolean;
  run<T>(
    scope: ReviewSchedulerScope,
    task: () => Promise<T>,
    onStopped: () => T,
  ): Promise<T>;
  drain(scope: ReviewSchedulerScope): Promise<void>;
}

export interface ReviewPublishPort<File> {
  /** Announces a durable write; never throws. */
  publish(scope: ReviewSchedulerScope, review: File, fingerprint: string): void;
}

export interface ReviewClockPort<Timer> {
  setTimeout(run: () => void, ms: number): Timer;
  clearTimeout(handle: Timer): void;
  /** The host keeps an idle interval from holding the process open. */
  setInterval(run: () => void, ms: number): Timer;
  clearInterval(handle: Timer): void;
  nowIso(): string;
}

export interface ReviewLogPort {
  backgroundFailure(scope: ReviewSchedulerScope, error: unknown): void;
}

export interface ReviewSchedulerPorts<
  D extends ReviewArtifactData,
  File extends ReviewFileView<D>,
  Repo extends ReviewRepoRef,
  Settings,
  Selection,
  Usage,
  Timer,
> {
  store: ReviewStorePort<D, File>;
  diff: ReviewDiffPort<Repo>;
  settings: ReviewSettingsPort<Settings, Selection>;
  generator: ReviewGeneratorPort<D, Repo, Selection, Usage>;
  observe: ReviewObservePort<Selection, Usage>;
  registry: ReviewRegistryPort;
  fence: ReviewFencePort;
  publish: ReviewPublishPort<File>;
  clock: ReviewClockPort<Timer>;
  log: ReviewLogPort;
}

export interface ReviewScheduler {
  arm(
    scope: ReviewSchedulerScope,
    signal?: AbortSignal,
  ): Promise<ReviewGenerationResult>;
  refresh(
    scope: ReviewSchedulerScope,
    signal?: AbortSignal,
  ): Promise<ReviewGenerationResult>;
  noteActivity(scope: ReviewSchedulerScope): void;
  turnStart(scopeKey: string): void;
  turnEnd(scopeKey: string): void;
  setViewOpen(
    scope: ReviewSchedulerScope,
    open: boolean,
    consumerId?: string,
  ): void;
  drain(scope: ReviewSchedulerScope): Promise<void>;
  /** Clears every timer and all state; for tests and shutdown. */
  reset(): void;
}

export const REVIEW_IDLE_DEBOUNCE_MS = 30_000;
export const REVIEW_POLL_INTERVAL_MS = 25_000;

const DATA_MODEL_DIFF_HINT_PATTERN =
  /\b(schema\.prisma|migration|migrations|CREATE TABLE|ALTER TABLE|drizzle|sequelize|typeorm|foreign key|primary key)\b/i;

interface ScopeState<Timer> {
  scope: ReviewSchedulerScope;
  idleTimer: Timer | null;
  activeTurns: number;
  pendingWhileTurnActive: boolean;
  inFlight: boolean;
  pendingRerun: boolean;
  // The attendedness of the calls that queued the rerun, not of the run in
  // flight: sticky-true, so a queued user request is never downgraded and a
  // background trigger never inherits a user's permission.
  pendingRerunUserInitiated: boolean;
  lastGeneratedFingerprint: string | null;
  consumers: Set<string>;
}

export function createReviewScheduler<
  D extends ReviewArtifactData,
  File extends ReviewFileView<D>,
  Repo extends ReviewRepoRef,
  Settings,
  Selection,
  Usage,
  Timer,
>(
  ports: ReviewSchedulerPorts<D, File, Repo, Settings, Selection, Usage, Timer>,
): ReviewScheduler {
  const { store, diff, settings, generator, observe, fence, clock } = ports;
  const states = new Map<string, ScopeState<Timer>>();
  let pollTimer: Timer | null = null;

  function keyOf({ projectId, worktreeId }: ReviewSchedulerScope): string {
    return `${projectId}/${worktreeId}`;
  }

  function stateOf(scope: ReviewSchedulerScope): ScopeState<Timer> {
    const key = keyOf(scope);
    let state = states.get(key);
    if (!state) {
      state = {
        scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
        idleTimer: null,
        activeTurns: 0,
        pendingWhileTurnActive: false,
        inFlight: false,
        pendingRerun: false,
        pendingRerunUserInitiated: false,
        lastGeneratedFingerprint: null,
        consumers: new Set(),
      };
      states.set(key, state);
    }
    return state;
  }

  function clearIdle(state: ScopeState<Timer>): void {
    if (state.idleTimer !== null) clock.clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }

  function emit(
    scope: ReviewSchedulerScope,
    review: File | null,
    fingerprint: string,
  ): void {
    if (review) ports.publish.publish(scope, review, fingerprint);
  }

  function track(
    scope: ReviewSchedulerScope,
    run: () => Promise<void>,
  ): Promise<void> {
    return fence
      .run(scope, run, () => undefined)
      .catch((error: unknown) => {
        ports.log.backgroundFailure(scope, error);
      });
  }

  function stopPollIfIdle(): void {
    const anyOpen = Array.from(states.values()).some(
      (state) => state.consumers.size > 0,
    );
    if (!anyOpen && pollTimer !== null) {
      clock.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPoll(): void {
    if (pollTimer !== null) return;
    pollTimer = clock.setInterval(() => {
      for (const state of Array.from(states.values())) {
        if (state.consumers.size > 0 && state.scope.projectId) {
          noteActivity(state.scope);
        }
      }
    }, REVIEW_POLL_INTERVAL_MS);
  }

  async function checkActivity(scope: ReviewSchedulerScope): Promise<void> {
    if (fence.stopped(scope)) return;
    const state = stateOf(scope);
    const { review, mutationFailure } = await store.projection(scope);
    if (mutationFailure || !review.armed) return;
    const repos = await diff.repos(scope);
    const fingerprint = await diff.fingerprint(repos);
    if (fence.stopped(scope)) return;
    if (fingerprint === state.lastGeneratedFingerprint) return;
    if (state.idleTimer !== null) clock.clearTimeout(state.idleTimer);
    state.idleTimer = clock.setTimeout(() => {
      state.idleTimer = null;
      if (state.activeTurns > 0) {
        state.pendingWhileTurnActive = true;
        return;
      }
      void track(scope, async () => {
        await runNow(scope);
      });
    }, REVIEW_IDLE_DEBOUNCE_MS);
  }

  function noteActivity(scope: ReviewSchedulerScope): void {
    const target = { projectId: scope.projectId, worktreeId: scope.worktreeId };
    void track(target, async () => {
      await checkActivity(target);
    });
  }

  async function runNow(
    scope: ReviewSchedulerScope,
    userInitiated = false,
    signal?: AbortSignal,
  ): Promise<ReviewGenerationResult> {
    if (fence.stopped(scope) || signal?.aborted) return { status: 'stopped' };
    const state = stateOf(scope);
    if (state.inFlight) {
      state.pendingRerun = true;
      state.pendingRerunUserInitiated =
        state.pendingRerunUserInitiated || userInitiated;
      return { status: 'queued' };
    }
    state.inFlight = true;
    try {
      return await generate(scope, userInitiated, signal);
    } finally {
      state.inFlight = false;
      if (state.pendingRerun) {
        state.pendingRerun = false;
        const queuedUserInitiated = state.pendingRerunUserInitiated;
        state.pendingRerunUserInitiated = false;
        void track(scope, async () => {
          await runNow(scope, queuedUserInitiated);
        });
      }
    }
  }

  function allFresh(file: File, fingerprint: string): boolean {
    const ready = (artifact: ReviewArtifact<unknown> | undefined): boolean =>
      artifact?.status === 'ready' &&
      artifact.derivedFromFingerprint === fingerprint;
    return (
      ready(file.annotations) &&
      ready(file.diagrams.logicDiff) &&
      (file.diagrams.dataModelDiff === undefined ||
        ready(file.diagrams.dataModelDiff))
    );
  }

  function generatingFrom<Data>(
    fingerprint: string,
    previous: ReviewArtifact<Data> | undefined,
  ): WrittenReviewArtifact<Data> {
    return {
      data: previous?.data ?? null,
      derivedFromFingerprint: previous?.derivedFromFingerprint ?? fingerprint,
      status: 'generating',
      ...(previous?.generatedAt ? { generatedAt: previous.generatedAt } : {}),
    };
  }

  function errorFrom<Data>(
    fingerprint: string,
    previous: ReviewArtifact<Data> | undefined,
    error: string,
  ): WrittenReviewArtifact<Data> {
    return {
      data: previous?.data ?? null,
      derivedFromFingerprint: fingerprint,
      status: 'error',
      error,
      ...(previous?.generatedAt ? { generatedAt: previous.generatedAt } : {}),
    };
  }

  function cancelledFrom<Data>(
    fingerprint: string,
    previous: ReviewArtifact<Data> | undefined,
  ): WrittenReviewArtifact<Data> {
    if (
      previous &&
      (previous.status === 'ready' || previous.status === 'error')
    ) {
      return {
        data: previous.data,
        derivedFromFingerprint: previous.derivedFromFingerprint,
        status: previous.status,
        ...(previous.generatedAt !== undefined
          ? { generatedAt: previous.generatedAt }
          : {}),
        ...(previous.error !== undefined ? { error: previous.error } : {}),
      };
    }
    return errorFrom(
      fingerprint,
      previous,
      'Code review generation was cancelled.',
    );
  }

  function readyWith<Data>(
    data: Data,
    fingerprint: string,
  ): WrittenReviewArtifact<Data> {
    return {
      data,
      derivedFromFingerprint: fingerprint,
      status: 'ready',
      generatedAt: clock.nowIso(),
    };
  }

  async function persist(
    scope: ReviewSchedulerScope,
    write: ReviewArtifactWrite<D>,
    fingerprint: string,
  ): Promise<void> {
    const updated = await store.setArtifact(scope, write);
    emit(scope, updated, fingerprint);
  }

  interface Run {
    scope: ReviewSchedulerScope;
    fingerprint: string;
    request: (taskKey: string) => ReviewGenerationRequest<Repo, Selection>;
    selection: Selection;
    repos: Repo[];
    signal?: AbortSignal;
  }

  function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async function failArtifact(
    run: Run,
    write: ReviewArtifactWrite<D>,
    taskKey: string,
    message: string,
  ): Promise<void> {
    try {
      await persist(run.scope, write, run.fingerprint);
    } finally {
      observe.finalize(taskKey, 'failure', message);
    }
  }

  async function runAnnotations(
    run: Run,
    previous: ReviewArtifact<D['annotations']> | undefined,
  ): Promise<void> {
    if (run.signal?.aborted) return;
    const { scope, fingerprint } = run;
    const taskKey = observe.start(
      'annotations',
      scope,
      fingerprint,
      run.selection,
    );
    try {
      const { value, usage } = await generator.annotations(
        run.request(taskKey),
      );
      if (run.signal?.aborted) {
        observe.finalize(taskKey, 'failure', 'Cancelled', usage);
        return;
      }
      if (value) {
        const sanitized = await generator.sanitizeAnnotations(value, run.repos);
        if (run.signal?.aborted) {
          observe.finalize(taskKey, 'failure', 'Cancelled', usage);
          return;
        }
        await persist(
          scope,
          { key: 'annotations', artifact: readyWith(sanitized, fingerprint) },
          fingerprint,
        );
        observe.finalize(taskKey, 'success', undefined, usage);
      } else {
        const message = 'Review annotation generation returned no result';
        await persist(
          scope,
          {
            key: 'annotations',
            artifact: errorFrom(fingerprint, previous, message),
          },
          fingerprint,
        );
        observe.finalize(taskKey, 'failure', message, usage);
      }
    } catch (error) {
      if (run.signal?.aborted) {
        observe.finalize(taskKey, 'failure', 'Cancelled');
        return;
      }
      const message = messageOf(error);
      await failArtifact(
        run,
        {
          key: 'annotations',
          artifact: errorFrom(run.fingerprint, previous, message),
        },
        taskKey,
        message,
      );
    }
  }

  async function runLogicDiff(
    run: Run,
    previous: ReviewArtifact<D['logicDiff']> | undefined,
  ): Promise<void> {
    if (run.signal?.aborted) return;
    const { scope, fingerprint } = run;
    const taskKey = observe.start(
      'logicDiff',
      scope,
      fingerprint,
      run.selection,
    );
    try {
      const { value, usage } = await generator.logicDiff(run.request(taskKey));
      if (run.signal?.aborted) {
        observe.finalize(taskKey, 'failure', 'Cancelled', usage);
        return;
      }
      if (value) {
        await persist(
          scope,
          { key: 'logicDiff', artifact: readyWith(value, fingerprint) },
          fingerprint,
        );
        observe.finalize(taskKey, 'success', undefined, usage);
      } else {
        const message = 'Logic diagram generation returned no graph';
        await persist(
          scope,
          {
            key: 'logicDiff',
            artifact: errorFrom(fingerprint, previous, message),
          },
          fingerprint,
        );
        observe.finalize(taskKey, 'failure', message, usage);
      }
    } catch (error) {
      if (run.signal?.aborted) {
        observe.finalize(taskKey, 'failure', 'Cancelled');
        return;
      }
      const message = messageOf(error);
      await failArtifact(
        run,
        {
          key: 'logicDiff',
          artifact: errorFrom(run.fingerprint, previous, message),
        },
        taskKey,
        message,
      );
    }
  }

  async function runDataModel(
    run: Run,
    previous: ReviewArtifact<D['dataModelDiff']> | undefined,
  ): Promise<void> {
    if (run.signal?.aborted) return;
    const { scope, fingerprint } = run;
    const taskKey = observe.start(
      'dataModelDiff',
      scope,
      fingerprint,
      run.selection,
    );
    try {
      const { value, usage } = await generator.dataModelDiff(
        run.request(taskKey),
      );
      if (run.signal?.aborted) {
        observe.finalize(taskKey, 'failure', 'Cancelled', usage);
        return;
      }
      if (value?.applicable === true && value.diagram) {
        await persist(
          scope,
          {
            key: 'dataModelDiff',
            artifact: readyWith(value.diagram, fingerprint),
          },
          fingerprint,
        );
        observe.finalize(taskKey, 'success', undefined, usage);
        return;
      }
      if (value?.applicable === false) {
        if (previous) {
          const updated = await store.removeDiagram(
            scope,
            'dataModelDiff',
            fingerprint,
          );
          emit(scope, updated, fingerprint);
        }
        observe.finalize(taskKey, 'success', undefined, usage);
        return;
      }
      const message =
        value?.applicable === true
          ? 'Data model diagram generation returned no diagram'
          : 'Data model diagram generation returned no result';
      await persist(
        scope,
        {
          key: 'dataModelDiff',
          artifact: errorFrom(fingerprint, previous, message),
        },
        fingerprint,
      );
      observe.finalize(taskKey, 'failure', message, usage);
    } catch (error) {
      if (run.signal?.aborted) {
        observe.finalize(taskKey, 'failure', 'Cancelled');
        return;
      }
      const message = messageOf(error);
      await failArtifact(
        run,
        {
          key: 'dataModelDiff',
          artifact: errorFrom(run.fingerprint, previous, message),
        },
        taskKey,
        message,
      );
    }
  }

  async function generate(
    scope: ReviewSchedulerScope,
    userInitiated: boolean,
    signal?: AbortSignal,
  ): Promise<ReviewGenerationResult> {
    const state = stateOf(scope);
    if (signal?.aborted) return { status: 'stopped' };
    const repos = await diff.repos(scope);
    if (signal?.aborted) return { status: 'stopped' };
    const [fingerprint, file, current] = await Promise.all([
      diff.fingerprint(repos),
      store.file(scope),
      settings.read(),
    ]);
    if (signal?.aborted) return { status: 'stopped' };
    if (allFresh(file, fingerprint)) {
      state.lastGeneratedFingerprint = fingerprint;
      return { status: 'fresh' };
    }
    const bundle = await diff.bundle(repos);
    if (signal?.aborted) return { status: 'stopped' };
    if (bundle.text.length === 0) {
      // An armed review with nothing to review settles here instead of
      // rebuilding the bundle on every poll; any change moves the fingerprint.
      state.lastGeneratedFingerprint = fingerprint;
      return { status: 'empty' };
    }
    const selection = settings.select(current);
    if (signal?.aborted) return { status: 'stopped' };
    const repoPath = repos[0]?.repoPath ?? '';
    const shouldRunDataModel =
      Boolean(file.diagrams.dataModelDiff) ||
      DATA_MODEL_DIFF_HINT_PATTERN.test(bundle.text);
    const run: Run = {
      scope,
      fingerprint,
      selection,
      repos,
      ...(signal ? { signal } : {}),
      request: (taskKey) => ({
        scope,
        taskKey,
        diffBundleText: bundle.text,
        repoPath,
        repos,
        selection,
        userInitiated,
        ...(signal ? { signal } : {}),
      }),
    };

    const clearGeneratingOnCancel = async (written: {
      annotations: boolean;
      logicDiff: boolean;
      dataModelDiff: boolean;
    }): Promise<ReviewGenerationResult> => {
      if (!fence.stopped(scope)) {
        const latest = await store.file(scope);
        if (
          written.annotations &&
          latest.annotations?.status === 'generating'
        ) {
          await persist(
            scope,
            {
              key: 'annotations',
              artifact: cancelledFrom(fingerprint, file.annotations),
            },
            fingerprint,
          );
        }
        if (
          written.logicDiff &&
          latest.diagrams.logicDiff?.status === 'generating'
        ) {
          await persist(
            scope,
            {
              key: 'logicDiff',
              artifact: cancelledFrom(fingerprint, file.diagrams.logicDiff),
            },
            fingerprint,
          );
        }
        if (
          written.dataModelDiff &&
          latest.diagrams.dataModelDiff?.status === 'generating'
        ) {
          await persist(
            scope,
            {
              key: 'dataModelDiff',
              artifact: cancelledFrom(fingerprint, file.diagrams.dataModelDiff),
            },
            fingerprint,
          );
        }
      }
      return { status: 'stopped' };
    };

    const written = {
      annotations: false,
      logicDiff: false,
      dataModelDiff: false,
    };

    // A first data-model run writes its result directly: a placeholder would
    // strand a 'generating' entry when the model answers not applicable.
    await persist(
      scope,
      {
        key: 'annotations',
        artifact: generatingFrom(fingerprint, file.annotations),
      },
      fingerprint,
    );
    written.annotations = true;
    if (signal?.aborted) return clearGeneratingOnCancel(written);
    await persist(
      scope,
      {
        key: 'logicDiff',
        artifact: generatingFrom(fingerprint, file.diagrams.logicDiff),
      },
      fingerprint,
    );
    written.logicDiff = true;
    if (signal?.aborted) return clearGeneratingOnCancel(written);
    if (file.diagrams.dataModelDiff) {
      await persist(
        scope,
        {
          key: 'dataModelDiff',
          artifact: generatingFrom(fingerprint, file.diagrams.dataModelDiff),
        },
        fingerprint,
      );
      written.dataModelDiff = true;
      if (signal?.aborted) return clearGeneratingOnCancel(written);
    }

    const runs: Array<Promise<void>> = [
      runAnnotations(run, file.annotations),
      runLogicDiff(run, file.diagrams.logicDiff),
    ];
    if (shouldRunDataModel) {
      runs.push(runDataModel(run, file.diagrams.dataModelDiff));
    }
    await Promise.allSettled(runs);
    if (signal?.aborted) return clearGeneratingOnCancel(written);

    state.lastGeneratedFingerprint = fingerprint;
    const reevaluated = await store.reevaluateAnchors(scope);
    if (signal?.aborted) return clearGeneratingOnCancel(written);
    const finalReview = reevaluated ?? (await store.file(scope));
    if (signal?.aborted) return clearGeneratingOnCancel(written);
    emit(scope, finalReview, fingerprint);
    const failed = [
      finalReview.annotations,
      finalReview.diagrams.logicDiff,
      finalReview.diagrams.dataModelDiff,
    ].filter((artifact) => artifact?.status === 'error');
    if (failed.length > 0) {
      return {
        status: 'error',
        error:
          failed
            .map((artifact) => artifact?.error)
            .filter((message): message is string => Boolean(message))
            .join('\n') || 'Unable to generate diagrams.',
      };
    }
    return { status: 'generated' };
  }

  async function armNow(
    scope: ReviewSchedulerScope,
    signal?: AbortSignal,
  ): Promise<ReviewGenerationResult> {
    if (signal?.aborted) return { status: 'stopped' };
    const repos = await diff.repos(scope);
    if (signal?.aborted) return { status: 'stopped' };
    const [review, fingerprint] = await Promise.all([
      store.setArmed(scope),
      diff.fingerprint(repos),
    ]);
    emit(scope, review, fingerprint);
    if (signal?.aborted) return { status: 'stopped' };
    // The run owns freshness: an unchanged fingerprint or an empty diff must
    // leave ready artifacts as they are, so nothing is marked stale here.
    return runNow(scope, true, signal);
  }

  return {
    arm(scope, signal) {
      if (signal?.aborted) return Promise.resolve({ status: 'stopped' });
      return fence.run(
        scope,
        () => armNow(scope, signal),
        () => ({ status: 'stopped' }),
      );
    },
    // async like the desktop's refresh, so a caller's await settles on the
    // same turn and an equivalence run interleaves identically.
    async refresh(scope, signal) {
      if (signal?.aborted) return { status: 'stopped' };
      const state = stateOf(scope);
      clearIdle(state);
      state.pendingWhileTurnActive = false;
      return fence.run(
        scope,
        () => runNow(scope, true, signal),
        () => ({ status: 'stopped' }),
      );
    },
    noteActivity,
    turnStart(scopeKey) {
      const scope = ports.registry.resolve(scopeKey);
      if (!scope) return;
      stateOf(scope).activeTurns += 1;
    },
    turnEnd(scopeKey) {
      const resolved = ports.registry.resolve(scopeKey);
      if (!resolved) return;
      const state = stateOf(resolved);
      state.activeTurns = Math.max(0, state.activeTurns - 1);
      if (state.activeTurns === 0 && state.pendingWhileTurnActive) {
        state.pendingWhileTurnActive = false;
        const scope = {
          projectId: resolved.projectId,
          worktreeId: resolved.worktreeId,
        };
        void track(scope, async () => {
          await runNow(scope);
        });
      }
    },
    setViewOpen(scope, open, consumerId = 'legacy') {
      if (fence.stopped(scope)) return;
      const state = stateOf(scope);
      if (open) {
        state.consumers.add(consumerId);
        startPoll();
      } else {
        state.consumers.delete(consumerId);
        stopPollIfIdle();
      }
    },
    async drain(scope) {
      const key = keyOf(scope);
      const state = states.get(key);
      if (state) {
        clearIdle(state);
        state.pendingRerun = false;
        state.pendingWhileTurnActive = false;
        state.consumers.clear();
      }
      stopPollIfIdle();
      await fence.drain(scope);
      states.delete(key);
    },
    reset() {
      for (const state of Array.from(states.values())) clearIdle(state);
      states.clear();
      if (pollTimer !== null) clock.clearInterval(pollTimer);
      pollTimer = null;
    },
  };
}
