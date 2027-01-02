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

export type ModelHarnessPolicyRefusalCode =
  | 'INVALID_MODEL_ID'
  | 'UNKNOWN_MODEL'
  | 'NOT_CONFIGURABLE'
  | 'INVALID_HARNESS';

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
  applyMutation(input: {
    modelId: string;
    harness?: CoreModelHarness;
    reset: boolean;
    catalog: CoreModelHarnessCatalogFacts;
    overrides: Readonly<Overrides>;
  }): { overrides: Overrides };
}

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

  const readOverrides = async (
    catalog: CoreModelHarnessCatalogFacts,
  ): Promise<Overrides> => {
    const saved = await store.get();
    return saved.state === 'ok'
      ? policy.normalize(saved.overrides, catalog.modelAliases)
      : {};
  };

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
        } catch {}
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
          listener(current ?? { state: 'catalogPending' });
          return Promise.resolve(() => {
            listeners.delete(listener);
          });
        },
      },
    },
  });
}
