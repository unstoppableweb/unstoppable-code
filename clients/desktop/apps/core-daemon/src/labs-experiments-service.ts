import {
  LABS_EXPERIMENTS,
  parseLabsExperimentFixtures,
  validateLabsExperiments,
  type LabsExperiment,
  type LabsExperimentsSnapshot,
} from '@canopy/desktop-shared/lib/labs-experiments';
import {
  EARLY_ACCESS_EXPERIMENT_ID,
  LOCAL_SANDBOX_EXPERIMENT_ID,
  isLabsExperimentAvailability,
  labsExperimentChoiceRequestSchema,
  labsExperimentChoiceResultSchema,
  labsExperimentChoicesSchema,
  localLabsChoicesFileSchema,
  migrateExtractedLabsChoices,
  resolveLabsExperiment,
  type LabsExperimentAvailability,
  type LabsExperimentChoiceRequest,
} from '@canopy/protocol/experiments';
import {
  LocalLabsChoicesWriteUncertainError,
  trackDesktopLocalSandboxAvailabilityWrite,
  writeLocalLabsChoices,
} from '@canopy/core-platform/local-sandbox/labs-choice';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import { z } from 'zod';
import type {
  LabsAvailabilityFallbackPolicy,
  LabsAvailabilityState,
  ResolvedLabsAvailability,
} from './labs-availability';
import { resolveLabsAvailabilityWithSource } from './labs-availability';

declare const __CANOPY_E2E__: boolean | undefined;

function accountOnly(
  choices: Record<string, boolean>,
): Record<string, boolean> {
  return Object.fromEntries(
    Object.entries(choices).filter(
      ([id]) => id !== LOCAL_SANDBOX_EXPERIMENT_ID,
    ),
  );
}
const availabilityFileSchema = z.strictObject({
  version: z.literal(1),
  contexts: z.record(
    z.string().regex(/^[a-f0-9]{64}$/),
    z.record(z.string(), z.enum(['hidden', 'offered', 'on'])),
  ),
});
// Signed-in choices committed locally but not yet confirmed by the account
// service. The value to send is always the account's current local choice.
const pendingSyncFileSchema = z.strictObject({
  version: z.literal(1),
  accounts: z.record(z.string(), z.array(z.string())),
});
type ChoicesFile = z.output<typeof localLabsChoicesFileSchema>;
type AvailabilityFile = z.output<typeof availabilityFileSchema>;
export interface LabsAccountSession {
  scope: string;
  signedIn: boolean;
  ready: boolean;
}
export interface LabsExperimentsDependencies {
  choicesPath: string;
  availabilityPath: string;
  pendingSyncPath: string;
  read(path: string): unknown;
  write(
    path: string,
    data: string,
    options?: { recoverByDisablingSandbox?: boolean },
  ): Promise<void>;
  availability(): LabsAvailabilityState;
  availabilityFallback?: LabsAvailabilityFallbackPolicy;
  trackSandboxAvailabilityWrite?(write: Promise<void>): void;
  fetchChoices(session: LabsAccountSession): Promise<unknown>;
  putChoice(
    session: LabsAccountSession,
    request: LabsExperimentChoiceRequest,
  ): Promise<unknown>;
  diagnostic(error: unknown): void;
  mirror(enabled: boolean): void;
  /** A PUT refusal the account service will repeat, such as the choice cap. */
  isPermanentRejection?(error: unknown): boolean;
}
export class LabsExperimentError extends Error {
  constructor(
    readonly code:
      | 'invalid_payload'
      | 'missing_capability'
      | 'surface_unavailable',
    message: string,
  ) {
    super(message);
  }
}

/** Core-daemon's one Labs evaluator and writer (CAN-9905); main mirrors it. */
export class LabsExperimentsService {
  private accounts: ChoicesFile['accounts'];
  private pendingSync: Record<string, string[]>;
  private contexts: AvailabilityFile['contexts'];
  private session: LabsAccountSession;
  private generation = 0;
  private loadTicket = 0;
  private revision = 0;
  private choicesReady = false;
  private listeners = new Set<(snapshot: LabsExperimentsSnapshot) => void>();
  private writes = new Map<string, Promise<unknown>>();
  private syncs = new Map<string, Promise<void>>();
  private queuedSyncs = new Map<string, Promise<void>>();
  private syncSessions = new Map<string, LabsAccountSession>();
  private loads = new Set<Promise<void>>();
  private writeVersions = new Map<string, number>();
  private persistence: Promise<unknown> = Promise.resolve();
  private localSandboxChoice: boolean | undefined;
  private savedSandboxAvailability: LabsExperimentAvailability | undefined;
  private sandboxAvailabilityWrite: Promise<void> | undefined;
  private invalidChoicesFile: boolean;
  private snapshot: LabsExperimentsSnapshot;

  constructor(
    private readonly deps: LabsExperimentsDependencies,
    session: LabsAccountSession,
    private readonly entries: readonly LabsExperiment[] = LABS_EXPERIMENTS,
  ) {
    validateLabsExperiments(entries, true);
    this.session = { ...session };
    const rawChoices = deps.read(deps.choicesPath);
    const parsedChoices = localLabsChoicesFileSchema.safeParse(rawChoices);
    this.invalidChoicesFile =
      rawChoices !== undefined && !parsedChoices.success;
    this.localSandboxChoice =
      parsedChoices.data?.desktop?.[LOCAL_SANDBOX_EXPERIMENT_ID];
    this.savedSandboxAvailability =
      parsedChoices.data?.desktop?.localSandboxAvailability;
    const cachedAccounts =
      parsedChoices.data?.accounts ??
      localLabsChoicesFileSchema.omit({ desktop: true }).safeParse(rawChoices)
        .data?.accounts ??
      {};
    // The old choice is already durable. Materialize the same preference in
    // its own scope before any later mutation of Early access can change it.
    this.accounts = Object.fromEntries(
      Object.entries(cachedAccounts).map(([scope, choices]) => [
        scope,
        migrateExtractedLabsChoices(accountOnly(choices)),
      ]),
    );
    if (
      !session.signedIn &&
      !Object.prototype.hasOwnProperty.call(this.accounts, session.scope)
    )
      this.accounts[session.scope] = migrateExtractedLabsChoices({});
    const rawPendingSync = deps.read(deps.pendingSyncPath);
    const parsedPendingSync = pendingSyncFileSchema.safeParse(rawPendingSync);
    this.pendingSync = Object.fromEntries(
      Object.entries(parsedPendingSync.data?.accounts ?? {}).map(
        ([scope, ids]) => [
          scope,
          ids.filter((id) => id !== LOCAL_SANDBOX_EXPERIMENT_ID),
        ],
      ),
    );
    if (rawPendingSync !== undefined && !parsedPendingSync.success)
      deps.diagnostic(
        new Error(
          'Ignored an unreadable Labs pending-sync file; unsynced choices stay local until they change again.',
        ),
      );
    this.contexts = Object.fromEntries(
      Object.entries(
        availabilityFileSchema.safeParse(deps.read(deps.availabilityPath)).data
          ?.contexts ?? {},
      ).slice(-32),
    );
    this.choicesReady = this.hasLocalChoices(session);
    this.snapshot = this.evaluate();
    this.syncSandboxAvailability();
    if (this.sandboxAvailabilityWrite) this.snapshot.sandboxWritePending = true;
    deps.mirror(this.snapshot.earlyAccessEnabled);
    if (
      (parsedChoices.success || rawChoices === undefined) &&
      JSON.stringify(cachedAccounts) !== JSON.stringify(this.accounts)
    ) {
      // Serialize this durable upgrade ahead of normal saves. The initial
      // effective value is unchanged from the already durable old preference.
      void this.persistChoices().catch((error) => deps.diagnostic(error));
    }
  }
  getSnapshot(): LabsExperimentsSnapshot {
    return structuredClone(this.snapshot);
  }
  isExperimentEnabled(id: string): boolean {
    return (
      this.snapshot.ready &&
      this.snapshot.experiments.some(
        (entry) => entry.id === id && entry.enabled === true,
      )
    );
  }
  onSnapshotChanged(
    listener: (snapshot: LabsExperimentsSnapshot) => void,
  ): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }
  activate(session: LabsAccountSession): Promise<void> {
    this.generation++;
    this.session = { ...session };
    if (
      !session.signedIn &&
      !Object.prototype.hasOwnProperty.call(this.accounts, session.scope)
    )
      this.accounts[session.scope] = migrateExtractedLabsChoices({});
    this.choicesReady = this.hasLocalChoices(session);
    this.publish();
    return this.refreshChoices();
  }
  refreshChoices(): Promise<void> {
    const load = this.loadChoices();
    this.loads.add(load);
    void load
      .finally(() => {
        this.loads.delete(load);
      })
      .catch(() => undefined);
    return load;
  }
  private async loadChoices(): Promise<void> {
    const [session, generation, ticket] = [
      this.session,
      this.generation,
      ++this.loadTicket,
    ];
    if (!session.signedIn || !session.ready) return;
    await this.writes.get(session.scope)?.catch(() => undefined);
    // Offer unsynced local choices first so the GET can reflect them.
    await this.syncPending(session);
    const version = this.writeVersions.get(session.scope) ?? 0;
    // A newer load (a new credential), account or committed write wins.
    const current = (): boolean =>
      generation === this.generation &&
      ticket === this.loadTicket &&
      version === (this.writeVersions.get(session.scope) ?? 0);
    if (!current()) return;
    try {
      const response = z
        .strictObject({ choices: labsExperimentChoicesSchema })
        .parse(await this.deps.fetchChoices(session));
      if (!current()) return;
      this.accounts = {
        ...this.accounts,
        [session.scope]: this.withPendingChoices(
          session.scope,
          response.choices,
        ),
      };
      this.choicesReady = true;
      this.publish();
      await this.persistChoices();
    } catch (error) {
      this.deps.diagnostic(error);
      if (current()) {
        this.choicesReady = true;
        this.publish();
      }
    }
  }
  availabilityChanged(): void {
    const state = this.deps.availability();
    if (state.contextIdentity) {
      const cached = Object.prototype.hasOwnProperty.call(
        this.contexts,
        state.contextIdentity,
      )
        ? (this.contexts[state.contextIdentity] ?? {})
        : {};
      const values: Record<string, LabsExperimentAvailability> = { ...cached };
      for (const entry of this.entries) {
        const live = state.liveValues[entry.flagKey];
        if (
          entry.fixtureAvailability === undefined &&
          isLabsExperimentAvailability(live)
        )
          values[entry.flagKey] = live;
      }
      if (JSON.stringify(values) !== JSON.stringify(cached)) {
        const contexts = { ...this.contexts };
        delete contexts[state.contextIdentity];
        contexts[state.contextIdentity] = values;
        this.contexts = Object.fromEntries(Object.entries(contexts).slice(-32));
        void this.queuePersistence(() =>
          this.deps.write(
            this.deps.availabilityPath,
            JSON.stringify({ version: 1, contexts: this.contexts }),
          ),
        ).catch((error) => this.deps.diagnostic(error));
      }
    }
    this.publish();
  }
  setChoice(
    raw: LabsExperimentChoiceRequest,
  ): Promise<LabsExperimentsSnapshot> {
    const request = labsExperimentChoiceRequestSchema.safeParse(raw);
    if (!request.success)
      return Promise.reject(
        new LabsExperimentError(
          'invalid_payload',
          'Invalid experiment choice.',
        ),
      );
    const session = this.session;
    const generation = this.generation;
    const { experimentId, enabled } = request.data;
    const deviceLocal = experimentId === LOCAL_SANDBOX_EXPERIMENT_ID;
    const disablingSandbox = deviceLocal && !enabled;
    if (!deviceLocal)
      this.writeVersions.set(
        session.scope,
        (this.writeVersions.get(session.scope) ?? 0) + 1,
      );
    const previous = deviceLocal
      ? Promise.resolve()
      : (this.writes.get(session.scope) ?? Promise.resolve());
    const write = previous
      .catch(() => undefined)
      .then(async (): Promise<LabsExperimentsSnapshot> => {
        if (!deviceLocal) this.assertGeneration(generation);
        const current = this.snapshot.experiments.find(
          (entry) => entry.id === request.data.experimentId,
        );
        if (!current)
          throw new LabsExperimentError(
            'invalid_payload',
            'Unknown experiment.',
          );
        if (!disablingSandbox && (!this.snapshot.ready || !session.ready))
          throw new LabsExperimentError(
            'surface_unavailable',
            'Experiment state is not ready.',
          );
        if (request.data.enabled && current.blockedBy !== undefined)
          throw new LabsExperimentError(
            'missing_capability',
            'Experiment is unavailable.',
          );
        if (
          !disablingSandbox &&
          (current.availability === 'hidden' ||
            (current.requiresEarlyAccess &&
              enabled &&
              !this.snapshot.earlyAccessEnabled))
        )
          throw new LabsExperimentError(
            'missing_capability',
            'Experiment is unavailable.',
          );
        // The local commit is the save for every scope; the account service
        // is synchronized in the background and never gates the switch.
        if (deviceLocal) {
          await this.queuePersistence(async (): Promise<void> => {
            await this.writeChoices(this.accounts, enabled, !enabled);
            this.localSandboxChoice = enabled;
            this.publish();
          });
          return this.getSnapshot();
        }
        await this.queuePersistence(async (): Promise<void> => {
          this.assertGeneration(generation);
          this.assertReadableChoices();
          if (session.signedIn)
            // Mark it pending on disk before the choice lands: a spare pending
            // id only re-sends the current value, while a choice without one
            // would be replaced by the next GET.
            await this.deps.write(
              this.deps.pendingSyncPath,
              JSON.stringify({
                version: 1,
                accounts: this.withPendingId(session.scope, experimentId),
              }),
            );
          try {
            await this.writeChoices(
              {
                ...this.accounts,
                [session.scope]: {
                  ...this.accountChoices(session.scope),
                  [experimentId]: enabled,
                },
              },
              this.localSandboxChoice,
            );
          } catch (error) {
            // A failed save must not leave its id to re-send the old value.
            if (session.signedIn)
              await this.deps
                .write(
                  this.deps.pendingSyncPath,
                  JSON.stringify({ version: 1, accounts: this.pendingSync }),
                )
                .catch((cleanupError) => this.deps.diagnostic(cleanupError));
            throw error;
          }
          // Apply both in one step, from current state: a sync pass that ran
          // during the writes may have merged a server map or cleared this id
          // after sending the previous value.
          this.accounts = {
            ...this.accounts,
            [session.scope]: {
              ...this.accountChoices(session.scope),
              [experimentId]: enabled,
            },
          };
          if (session.signedIn)
            this.pendingSync = this.withPendingId(session.scope, experimentId);
        });
        if (session.signedIn) void this.syncPending(session);
        this.assertGeneration(generation);
        if (session.signedIn) this.choicesReady = true;
        this.publish();
        this.assertGeneration(generation);
        return this.getSnapshot();
      });
    if (deviceLocal) return write;
    this.writes.set(session.scope, write);
    void write
      .finally(() => {
        if (this.writes.get(session.scope) === write)
          this.writes.delete(session.scope);
      })
      .catch(() => undefined);
    return write;
  }
  /** Pushes the current account's unsynced choices; failures stay pending. */
  retryPendingSync(): Promise<void> {
    return this.syncPending(this.session);
  }
  hasPendingSync(): boolean {
    return (this.pendingSync[this.session.scope]?.length ?? 0) > 0;
  }
  /** Settles local work; background syncs are already durable as pending ids. */
  async flush(): Promise<void> {
    await Promise.allSettled([
      ...Array.from(this.writes.values()),
      ...Array.from(this.loads),
    ]);
    await this.persistence;
  }
  private hasLocalChoices(session: LabsAccountSession): boolean {
    return (
      !session.signedIn ||
      Object.prototype.hasOwnProperty.call(this.accounts, session.scope)
    );
  }
  private withPendingId(
    scope: string,
    experimentId: string,
  ): Record<string, string[]> {
    const pending = this.pendingSync[scope] ?? [];
    return pending.includes(experimentId)
      ? this.pendingSync
      : { ...this.pendingSync, [scope]: [...pending, experimentId] };
  }
  private persistPendingSync(): Promise<void> {
    return this.queuePersistence(() =>
      this.deps.write(
        this.deps.pendingSyncPath,
        JSON.stringify({ version: 1, accounts: this.pendingSync }),
      ),
    );
  }
  /** Server choices with this account's unsynced local choices on top. */
  private withPendingChoices(
    scope: string,
    server: Record<string, boolean>,
  ): Record<string, boolean> {
    const local = this.accountChoices(scope);
    const merged = accountOnly(server);
    for (const id of this.pendingSync[scope] ?? [])
      if (Object.prototype.hasOwnProperty.call(local, id))
        merged[id] = local[id] ?? false;
    return merged;
  }
  /** Best effort and never rejects; at most one pass waits per account. */
  private syncPending(session: LabsAccountSession): Promise<void> {
    if (!session.signedIn || !session.ready) return Promise.resolve();
    const scope = session.scope;
    // The newest credentials win; a waiting pass reads every id at its start.
    this.syncSessions.set(scope, session);
    const queued = this.queuedSyncs.get(scope);
    if (queued) return queued;
    const previous = this.syncs.get(scope) ?? Promise.resolve();
    const sync = previous
      .catch(() => undefined)
      .then(() => {
        this.queuedSyncs.delete(scope);
        return this.pushPending(this.syncSessions.get(scope) ?? session);
      })
      .catch((error) => this.deps.diagnostic(error));
    this.queuedSyncs.set(scope, sync);
    this.syncs.set(scope, sync);
    void sync.finally(() => {
      if (this.syncs.get(scope) === sync) this.syncs.delete(scope);
    });
    return sync;
  }
  private async pushPending(session: LabsAccountSession): Promise<void> {
    const scope = session.scope;
    for (;;) {
      const experimentId = this.pendingSync[scope]?.[0];
      if (experimentId === undefined) return;
      const choices = this.accountChoices(scope);
      const enabled = Object.prototype.hasOwnProperty.call(
        choices,
        experimentId,
      )
        ? choices[experimentId]
        : undefined;
      let committed: Record<string, boolean> | undefined;
      let sent = false;
      if (enabled !== undefined) {
        try {
          const result = labsExperimentChoiceResultSchema.parse(
            await this.deps.putChoice(session, { experimentId, enabled }),
          );
          if (
            result.experimentId !== experimentId ||
            result.enabled !== enabled ||
            (result.choices !== undefined &&
              result.choices[experimentId] !== enabled)
          )
            throw new Error('Invalid experiment choice response.');
          committed = result.choices;
          sent = true;
        } catch (error) {
          this.deps.diagnostic(error);
          // Offline or transient: keep it pending for the next attempt. A
          // refusal the server will repeat drops the id so it cannot hold back
          // the account's other choices; the local choice then lasts until
          // the next account refresh replaces it.
          if (!this.deps.isPermanentRejection?.(error)) return;
        }
      }
      // A newer local change to the same id stays pending for the next pass.
      if (this.accountChoices(scope)[experimentId] === enabled) {
        const rest = (this.pendingSync[scope] ?? []).filter(
          (id) => id !== experimentId,
        );
        const pendingSync = { ...this.pendingSync };
        if (rest.length > 0) pendingSync[scope] = rest;
        else delete pendingSync[scope];
        this.pendingSync = pendingSync;
      }
      // A GET issued before this commit must not replace it.
      if (sent)
        this.writeVersions.set(scope, (this.writeVersions.get(scope) ?? 0) + 1);
      if (committed) {
        const next = this.withPendingChoices(scope, committed);
        if (
          JSON.stringify(next) !== JSON.stringify(this.accountChoices(scope))
        ) {
          this.accounts = { ...this.accounts, [scope]: next };
          if (scope === this.session.scope) this.publish();
        }
        await this.persistChoices().catch((error) =>
          this.deps.diagnostic(error),
        );
      }
      await this.persistPendingSync().catch((error) =>
        this.deps.diagnostic(error),
      );
    }
  }
  private assertGeneration(generation: number): void {
    if (generation !== this.generation)
      throw new LabsExperimentError(
        'surface_unavailable',
        'Account changed during the request.',
      );
  }
  private accountChoices(scope: string): Record<string, boolean> {
    return Object.prototype.hasOwnProperty.call(this.accounts, scope)
      ? (this.accounts[scope] ?? {})
      : {};
  }
  private queuePersistence(operation: () => Promise<void>): Promise<void> {
    const pending = this.persistence.catch(() => undefined).then(operation);
    this.persistence = pending;
    return pending;
  }
  private assertReadableChoices(): void {
    if (this.invalidChoicesFile)
      throw new LabsExperimentError(
        'surface_unavailable',
        'Saved experiment choices could not be read.',
      );
  }
  private async writeChoices(
    accounts: Record<string, Record<string, boolean>>,
    localSandbox: boolean | undefined,
    recoverByDisablingSandbox = false,
  ): Promise<void> {
    if (!recoverByDisablingSandbox) this.assertReadableChoices();
    const localSandboxAvailability = localSandbox
      ? this.sandboxAvailability()
      : undefined;
    const choices: ChoicesFile = {
      version: 1,
      accounts,
      ...(localSandbox === undefined
        ? {}
        : {
            desktop: {
              [LOCAL_SANDBOX_EXPERIMENT_ID]: localSandbox,
              localSandboxAvailability,
            },
          }),
    };
    try {
      if (recoverByDisablingSandbox)
        await this.deps.write(this.deps.choicesPath, JSON.stringify(choices), {
          recoverByDisablingSandbox: true,
        });
      else
        await this.deps.write(this.deps.choicesPath, JSON.stringify(choices));
    } catch (error) {
      if (error instanceof LocalLabsChoicesWriteUncertainError) {
        if (error.installed) {
          this.invalidChoicesFile = false;
          this.localSandboxChoice =
            error.installed.desktop?.[LOCAL_SANDBOX_EXPERIMENT_ID];
          this.savedSandboxAvailability =
            error.installed.desktop?.localSandboxAvailability;
          this.publish();
        } else {
          this.invalidChoicesFile = true;
        }
      }
      throw error;
    }
    this.invalidChoicesFile = false;
    this.savedSandboxAvailability = localSandboxAvailability;
  }
  private sandboxAvailability(): LabsExperimentAvailability | undefined {
    if (!this.snapshot.ready) return this.savedSandboxAvailability;
    const entry = this.snapshot.experiments.find(
      ({ id }) => id === LOCAL_SANDBOX_EXPERIMENT_ID,
    );
    return entry?.listed && entry.blockedBy === undefined
      ? entry.availability
      : 'hidden';
  }
  private needsSandboxAvailabilitySave(): boolean {
    return (
      !this.invalidChoicesFile &&
      this.localSandboxChoice === true &&
      this.sandboxAvailability() !== this.savedSandboxAvailability
    );
  }
  private syncSandboxAvailability(): void {
    if (this.sandboxAvailabilityWrite || !this.needsSandboxAvailabilitySave())
      return;
    const pending = this.queuePersistence(async () => {
      while (this.needsSandboxAvailabilitySave())
        await this.writeChoices(this.accounts, this.localSandboxChoice);
    });
    this.sandboxAvailabilityWrite = pending;
    void pending.then(
      () => {
        this.sandboxAvailabilityWrite = undefined;
        // Readers of choices.json (main's sandbox gate) re-read on a snapshot.
        this.publish();
      },
      (error: unknown) => {
        this.sandboxAvailabilityWrite = undefined;
        this.deps.diagnostic(error);
        this.publish(false);
      },
    );
    this.deps.trackSandboxAvailabilityWrite?.(pending);
  }
  private persistChoices(): Promise<void> {
    return this.queuePersistence(() =>
      this.writeChoices(this.accounts, this.localSandboxChoice),
    );
  }
  private evaluate(): LabsExperimentsSnapshot {
    const state = this.deps.availability();
    const cached =
      state.contextIdentity &&
      Object.prototype.hasOwnProperty.call(this.contexts, state.contextIdentity)
        ? (this.contexts[state.contextIdentity] ?? {})
        : {};
    const choices = this.accountChoices(this.session.scope);
    const ready =
      this.session.ready &&
      (state.snapshot.status === 'not_configured' ||
        state.contextIdentity !== null ||
        Object.keys(state.liveValues).length > 0);
    const availability = (entry: LabsExperiment): ResolvedLabsAvailability =>
      resolveLabsAvailabilityWithSource(
        entry,
        state,
        cached,
        this.deps.availabilityFallback,
      );
    const choice = (id: string): boolean | null =>
      id === LOCAL_SANDBOX_EXPERIMENT_ID
        ? (this.localSandboxChoice ?? null)
        : Object.prototype.hasOwnProperty.call(choices, id)
          ? (choices[id] ?? null)
          : null;
    const early = this.entries.find(
      (entry) => entry.id === EARLY_ACCESS_EXPERIMENT_ID,
    );
    const earlyAccessEnabled =
      ready &&
      !!early &&
      resolveLabsExperiment({
        availability: availability(early).availability,
        choice: choice(early.id),
        earlyAccessEnabled: false,
        requiresEarlyAccess: false,
      }).enabled;
    const own = (entry: LabsExperiment): boolean =>
      ready &&
      resolveLabsExperiment({
        experimentId: entry.id,
        availability: availability(entry).availability,
        choice: choice(entry.id),
        earlyAccessEnabled,
        requiresEarlyAccess: entry.requiresEarlyAccess,
      }).enabled;
    return {
      generation: this.generation,
      revision: this.revision,
      scope: this.session.scope,
      ready,
      choicesReady: this.choicesReady,
      earlyAccessEnabled,
      updatedAt: new Date().toISOString(),
      experiments: this.entries.map((entry) => {
        const resolved = availability(entry);
        // Prerequisites are single level (validateLabsExperiments), so the
        // target's own resolution is its effective state.
        const prerequisite = this.entries.find(
          (candidate) => candidate.id === entry.requiresExperiment,
        );
        const prerequisiteEnabled =
          entry.requiresExperiment === undefined ||
          (!!prerequisite && own(prerequisite));
        const blockedBy = prerequisiteEnabled
          ? undefined
          : entry.requiresExperiment;
        return {
          ...entry,
          pages: [...entry.pages],
          sidebarKeys: [...entry.sidebarKeys],
          availability: resolved.availability,
          availabilitySource: resolved.source,
          choice: choice(entry.id),
          ...(!ready
            ? { listed: false, enabled: false }
            : resolveLabsExperiment({
                experimentId: entry.id,
                availability: resolved.availability,
                choice: choice(entry.id),
                earlyAccessEnabled,
                requiresEarlyAccess: entry.requiresEarlyAccess,
                prerequisiteEnabled,
              })),
          ...(blockedBy === undefined ? {} : { blockedBy }),
        };
      }),
    };
  }
  private publish(save = true): void {
    this.revision++;
    this.snapshot = this.evaluate();
    if (save) this.syncSandboxAvailability();
    // Main's sandbox gate waits while choices.json is being written.
    if (this.sandboxAvailabilityWrite) this.snapshot.sandboxWritePending = true;
    try {
      this.deps.mirror(this.snapshot.earlyAccessEnabled);
    } catch (error) {
      this.deps.diagnostic(error);
    }
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(this.getSnapshot());
      } catch (error) {
        this.deps.diagnostic(error);
      }
    }
  }
}

function readCache(path: string): unknown {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.size > 512 * 1024)
      return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return undefined;
    return null;
  }
}
export function labsExperimentRegistry(): readonly LabsExperiment[] {
  if (
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    process.env.CANOPY_E2E_LABS_EXPERIMENTS
  )
    return [
      ...LABS_EXPERIMENTS,
      ...parseLabsExperimentFixtures(
        JSON.parse(process.env.CANOPY_E2E_LABS_EXPERIMENTS),
      ),
    ];
  return LABS_EXPERIMENTS;
}
export function labsExperimentStorageDependencies(
  dataRoot: string,
): Pick<
  LabsExperimentsDependencies,
  | 'choicesPath'
  | 'availabilityPath'
  | 'pendingSyncPath'
  | 'read'
  | 'write'
  | 'trackSandboxAvailabilityWrite'
  | 'mirror'
> {
  const choicesPath = join(dataRoot, 'labs-experiments', 'choices.json');
  return {
    choicesPath,
    pendingSyncPath: join(dataRoot, 'labs-experiments', 'pending-sync.json'),
    availabilityPath: join(
      dataRoot,
      'feature-flags',
      'labs-experiments-cache.json',
    ),
    read: readCache,
    trackSandboxAvailabilityWrite: (write) =>
      trackDesktopLocalSandboxAvailabilityWrite(dataRoot, write),
    write: async (path, data, options): Promise<void> => {
      if (path === choicesPath) {
        await writeLocalLabsChoices(dataRoot, JSON.parse(data), options);
        return;
      }
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomically(path, data, {
        durable: true,
        encoding: 'utf8',
        mode: 0o600,
      });
    },
    // Electron main mirrors Early access from the snapshot it receives.
    mirror: (): void => undefined,
  };
}
