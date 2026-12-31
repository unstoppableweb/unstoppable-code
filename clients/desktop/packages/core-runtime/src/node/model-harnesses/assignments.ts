import {
  CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS,
  type CanopyErrorKind,
  type CoreModelHarness,
  type CoreModelHarnessAssignmentSnapshot,
  type CoreModelHarnessAssignmentsErrorCode,
  type CoreModelHarnessAssignmentsReadyState,
  type CoreModelHarnessAssignmentsState,
  type CoreModelHarnessCatalogFacts,
  type CoreModelHarnessCatalogHostFactsPublishParams,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  asOperationError,
  ModelHarnessOverridesFileConflictError,
  ModelHarnessOverridesFileNewerError,
  type ModelHarnessOverrideFileStore,
} from './overrides';

// ---------------------------------------------------------------------------
// The model harness assignment policy on the core (CAN-9905, catalog
// CAN-5092), served as `core.model.harnessAssignments.*`.
//
// The core reads the saved overrides from the overrides store it writes and
// projects them over the latest model catalog a host published
// (`core.model.catalog.hostFacts.publish`). The policy itself is the pure
// execution-engine policy, injected by the daemon (core-runtime cannot import
// execution-engine). A change runs the policy and the overrides
// compare-and-swap together under this module's queue; when another writer
// (the desktop CLI) changed the file in between, it reads again, three times.
// `core.model.harnessAssignments.overrides.get` answers the saved overrides
// alone, for a caller that runs the policy over its own catalog (the desktop
// CLI, CAN-4706); it never needs a published catalog.
// ---------------------------------------------------------------------------

/** The policy's refusal codes (execution-engine `ModelHarnessPolicyError`). */
export type ModelHarnessPolicyRefusalCode =
  | 'INVALID_MODEL_ID'
  | 'UNKNOWN_MODEL'
  | 'NOT_CONFIGURABLE'
  | 'INVALID_HARNESS';

/** Thrown by the policy port; its message is the policy's own. */
export class ModelHarnessPolicyRefusal extends Error {
  constructor(
    readonly code: ModelHarnessPolicyRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'ModelHarnessPolicyRefusal';
  }
}

type Overrides = Record<string, CoreModelHarness>;

/** The pure assignment policy (execution-engine `model-harnesses`). */
export interface ModelHarnessPolicyPort {
  normalize(
    overrides: Readonly<Overrides>,
    aliases: Readonly<Record<string, string>> | undefined,
  ): Overrides;
  build(input: {
    catalog: CoreModelHarnessCatalogFacts;
    overrides: Readonly<Overrides>;
    revision: number;
  }): CoreModelHarnessAssignmentSnapshot;
  /** Throws {@link ModelHarnessPolicyRefusal}. */
  applyMutation(input: {
    modelId: string;
    harness?: CoreModelHarness;
    reset: boolean;
    catalog: CoreModelHarnessCatalogFacts;
    overrides: Readonly<Overrides>;
  }): { overrides: Overrides };
}

/** How many times one change reads again after another writer got in first. */
const MAX_WRITE_ATTEMPTS = 3;

const POLICY_REFUSALS: Readonly<
  Record<
    ModelHarnessPolicyRefusalCode,
    { kind: CanopyErrorKind; code: CoreModelHarnessAssignmentsErrorCode }
  >
> = {
  INVALID_MODEL_ID: {
    kind: 'invalid_argument',
    code: 'core.model.harnessAssignments.invalidModelId',
  },
  UNKNOWN_MODEL: {
    kind: 'not_found',
    code: 'core.model.harnessAssignments.unknownModel',
  },
  NOT_CONFIGURABLE: {
    kind: 'failed_precondition',
    code: 'core.model.harnessAssignments.notConfigurable',
  },
  INVALID_HARNESS: {
    kind: 'invalid_argument',
    code: 'core.model.harnessAssignments.invalidHarness',
  },
};

function refusal(error: unknown): unknown {
  if (error instanceof ModelHarnessPolicyRefusal)
    return new CanopyOperationError({
      ...POLICY_REFUSALS[error.code],
      message: error.message,
      retry: { kind: 'never' },
    });
  return asOperationError(error);
}

function catalogPending(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.model.harnessAssignments.catalogPending',
    message:
      'The model catalog has not been published since the background service started',
    retry: { kind: 'never' },
  });
}

/** `core.model.harnessAssignments.*` and `core.model.catalog.hostFacts.publish`. */
export function createCoreModelHarnessAssignmentsModule(options: {
  readonly store: ModelHarnessOverrideFileStore;
  readonly policy: ModelHarnessPolicyPort;
}): RuntimeModule {
  const { store, policy } = options;
  let facts:
    | Omit<CoreModelHarnessCatalogHostFactsPublishParams, 'revisionFloor'>
    | undefined;
  let revision = 0;
  let projected: string | undefined;
  let current: CoreModelHarnessAssignmentsReadyState | undefined;
  const listeners = new Set<(item: CoreModelHarnessAssignmentsState) => void>();
  let queue: Promise<void> = Promise.resolve();

  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result.catch((error: unknown) => {
      throw refusal(error);
    });
  };

  /** The saved overrides; a newer-version file reads as none. */
  const readOverrides = async (
    catalog: CoreModelHarnessCatalogFacts,
  ): Promise<Overrides> => {
    const saved = await store.get();
    return saved.state === 'ok'
      ? policy.normalize(saved.overrides, catalog.modelAliases)
      : {};
  };

  /** One snapshot; the revision rises whenever the assignments change. */
  const project = (
    published: NonNullable<typeof facts>,
    overrides: Overrides,
  ): CoreModelHarnessAssignmentsReadyState => {
    const snapshot = policy.build({
      catalog: published.catalog,
      overrides,
      revision,
    });
    const key = JSON.stringify(snapshot.assignments);
    if (key !== projected) {
      revision += 1;
      projected = key;
    }
    snapshot.revision = revision;
    const next: CoreModelHarnessAssignmentsReadyState = {
      state: 'ready',
      hostInstanceId: published.hostInstanceId,
      epoch: published.epoch,
      snapshot,
      overrides,
    };
    const changed =
      current?.snapshot.revision !== revision ||
      current.epoch !== next.epoch ||
      current.hostInstanceId !== next.hostInstanceId;
    current = next;
    if (changed)
      for (const listener of Array.from(listeners)) {
        try {
          listener(next);
        } catch {
          // A failing stream listener never blocks its siblings.
        }
      }
    return next;
  };

  const change = (input: {
    modelId: string;
    harness?: CoreModelHarness;
    reset: boolean;
  }): Promise<CoreModelHarnessAssignmentsReadyState> =>
    serialized(async () => {
      for (let attempt = 1; ; attempt += 1) {
        const published = facts;
        if (!published) throw catalogPending();
        const saved = await store.get();
        if (saved.state === 'unsupportedVersion')
          throw new ModelHarnessOverridesFileNewerError(saved.version);
        const before = policy.normalize(
          saved.overrides,
          published.catalog.modelAliases,
        );
        const { overrides } = policy.applyMutation({
          ...input,
          catalog: published.catalog,
          overrides: before,
        });
        if (
          saved.cleanup ||
          JSON.stringify(overrides) !== JSON.stringify(before)
        ) {
          try {
            await store.replace(saved.hash, overrides);
          } catch (error) {
            if (
              error instanceof ModelHarnessOverridesFileConflictError &&
              attempt < MAX_WRITE_ATTEMPTS
            )
              continue;
            throw error;
          }
        }
        return project(published, overrides);
      }
    });

  return defineRuntimeModule({
    name: 'core.model.harnessAssignments',
    plane: 'core',
    definitions: {
      queries: CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS,
      instructions: CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
      streams: CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        // A newer-version file reads as none, as the ready state reads it.
        'core.model.harnessAssignments.overrides.get': async () => {
          try {
            const saved = await store.get();
            return {
              overrides: saved.state === 'ok' ? { ...saved.overrides } : {},
            };
          } catch (error) {
            throw refusal(error);
          }
        },
      },
      instructions: {
        'core.model.harnessAssignments.set': ({ modelId, harness }) =>
          change({ modelId, harness, reset: false }),
        'core.model.harnessAssignments.reset': ({ modelId }) =>
          change({ modelId, reset: true }),
        'core.model.catalog.hostFacts.publish': ({
          hostInstanceId,
          epoch,
          revisionFloor,
          catalog,
        }) =>
          serialized(async () => {
            // A new host replaces the facts; the same host only moves forward.
            if (
              !facts ||
              facts.hostInstanceId !== hostInstanceId ||
              epoch > facts.epoch
            ) {
              facts = { hostInstanceId, epoch, catalog };
              revision = Math.max(revision, revisionFloor);
            }
            const published = facts;
            return project(published, await readOverrides(published.catalog));
          }),
      },
      streams: {
        'core.model.harnessAssignments.events': (_params, _context, sink) => {
          const listener = (item: CoreModelHarnessAssignmentsState): void => {
            if (sink.emit(item) === null) listeners.delete(listener);
          };
          listeners.add(listener);
          // Opens on the current state, so a reattach after a restart sees
          // `catalogPending` and publishes again.
          listener(current ?? { state: 'catalogPending' });
          return Promise.resolve(() => {
            listeners.delete(listener);
          });
        },
      },
    },
  });
}
