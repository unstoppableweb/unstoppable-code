import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CanopyClientError } from '@canopy/core-client';
import {
  CANOPY_OUTCOME_UNKNOWN_MESSAGE,
  isCanopyAnswer,
} from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { DAEMON_LEASE_FENCED_MESSAGES } from '@canopy/core-runtime/runtime/errors';
import { PIPELINE_PLUGIN_CHOICES_UNCONFIRMED_MESSAGE } from '@canopy/desktop-shared/lib/pipeline-preference-save';
import {
  normalizePipelineModelAliasPreferences,
  normalizePipelinePluginCollectionPreferences,
} from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import type {
  PipelineModelAliasPreference,
  PipelinePluginCollectionPreference,
  PipelinePreferenceLocator,
  SaveModelAliasPreferencesResponse,
  SavePluginCollectionPreferencesResponse,
} from '@canopy/execution-engine/types/pipeline';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  isReservedPipelinePluginCollectionId,
  PIPELINE_MODEL_ALIAS_MAX,
  PIPELINE_PREFERENCE_GRANTS,
  PipelineModelAliasesSetParamsSchema,
  PipelinePluginCollectionsSetParamsSchema,
  type PipelineModelAliasesGetResult,
  type PipelineModelAliasesSetParams,
  type PipelinePluginCollectionsSetParams,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * Electron main's pipeline preferences on core-daemon (CAN-9910):
 * - `core.pipeline.preferences.modelAliases.get`
 * - `core.pipeline.preferences.modelAliases.set`
 * - `core.pipeline.preferences.pluginCollections.set`
 *
 * The model alias IPC reads and saves, and the plugin collection save IPC
 * saves, only here, as the launching desktop's proven peer, on every desktop
 * platform. They fail closed: an outage, a missing grant or a daemon on
 * another data folder is a typed refusal, and main never writes the
 * preferences in process instead.
 *
 * Each save gets one fresh idempotency key and one dispatch. If the reply
 * is lost, the caller must check what was saved before saving again.
 */

const GET = 'core.pipeline.preferences.modelAliases.get';
const SET = 'core.pipeline.preferences.modelAliases.set';
const SET_PLUGIN_COLLECTIONS =
  'core.pipeline.preferences.pluginCollections.set';

/** Every desktop platform routes; Windows main is its daemon's proven peer. */
export const DAEMON_PIPELINE_PREFERENCE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export function selectDaemonPipelinePreferences(): boolean {
  try {
    return (
      DAEMON_PIPELINE_PREFERENCE_PLATFORMS[hostPlatformOperatingSystem()] ===
      true
    );
  } catch {
    return false;
  }
}

type RouteOperation = typeof GET | typeof SET | typeof SET_PLUGIN_COLLECTIONS;

const PLUGIN_REFUSAL_MESSAGES = {
  unavailable:
    "Couldn't save the workflow's plugin choices because the app's background service isn't available. Try again in a moment.",
  notOffered:
    "Couldn't save the workflow's plugin choices because the app's background service doesn't offer them. Quit and reopen the app.",
} as const;

const routeRefusals = new WeakMap<
  CanopyOperationError,
  keyof typeof PLUGIN_REFUSAL_MESSAGES
>();

function unavailable(cause?: unknown): CanopyOperationError {
  const error = new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "Couldn't reach the workflow models because the app's background service isn't available. Try again in a moment.",
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
  routeRefusals.set(error, 'unavailable');
  return error;
}

const UNCONFIRMED_MESSAGES = {
  [SET]:
    "Couldn't confirm the workflow models were saved because the app's background service stopped answering. Reopen the workflow to check them before saving again.",
  // The renderer recognizes this exact message (pipeline-preference-save.ts).
  [SET_PLUGIN_COLLECTIONS]: PIPELINE_PLUGIN_CHOICES_UNCONFIRMED_MESSAGE,
} as const;

function unconfirmed(
  operation: keyof typeof UNCONFIRMED_MESSAGES,
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: UNCONFIRMED_MESSAGES[operation],
      retry: { kind: 'never' },
    },
    cause,
  );
}

// A lease fence answers the RPC while the admitted writer can still commit.
// Classify it before the shared session maps cancellation to unavailable.
function definitiveAnswer(error: unknown): boolean {
  if (!isCanopyAnswer(error)) return false;
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  ) {
    const { kind, code, message, retry } = error.payload;
    // A daemon deadline after queue admission answers the RPC but does
    // not stop the writer. Older daemons sent the same sentinel without a
    // code. Other unavailable/never replies include data-root refusals.
    if (
      kind === 'unavailable' &&
      retry.kind === 'never' &&
      (code === CANOPY_OUTCOME_UNKNOWN_CODE ||
        (code === undefined && message === CANOPY_OUTCOME_UNKNOWN_MESSAGE))
    )
      return false;
    if (
      kind === 'cancelled' ||
      (kind === 'not_found' &&
        message === DAEMON_LEASE_FENCED_MESSAGES.evicted) ||
      (kind === 'failed_precondition' &&
        message === DAEMON_LEASE_FENCED_MESSAGES.moved)
    )
      return false;
  }
  return true;
}

function notOffered(): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "Couldn't reach the workflow models because the app's background service doesn't offer them. Quit and reopen the app.",
    retry: { kind: 'never' },
  });
  routeRefusals.set(error, 'notOffered');
  return error;
}

function forOperation(operation: RouteOperation, error: unknown): unknown {
  const refusal =
    operation === SET_PLUGIN_COLLECTIONS &&
    error instanceof CanopyOperationError
      ? routeRefusals.get(error)
      : undefined;
  return refusal && error instanceof CanopyOperationError
    ? new CanopyOperationError(
        { ...error.payload, message: PLUGIN_REFUSAL_MESSAGES[refusal] },
        refusal === 'unavailable' ? error.runtimeCause : undefined,
      )
    : error;
}

type Choices = PipelineModelAliasesSetParams['preferences'];
type Stored = PipelineModelAliasesGetResult['preferences'];

/** The calls, sent on main's route session. */
export interface DaemonPipelinePreferenceSender {
  get(locator: PipelinePreferenceLocator): Promise<Stored>;
  set(
    params: PipelineModelAliasesSetParams,
    idempotencyKey: string,
  ): Promise<SaveModelAliasPreferencesResponse>;
  setPluginCollections(
    params: PipelinePluginCollectionsSetParams,
    idempotencyKey: string,
  ): Promise<SavePluginCollectionPreferencesResponse>;
}

/**
 * After a verified handover the shared route replaces its old handshake
 * once the socket is idle. Only acquisition can wait for that replacement.
 */
export function pipelinePreferenceSender(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): DaemonPipelinePreferenceSender {
  const sessions = createElectronDaemonRouteSessions<ElectronDaemonClient>({
    ...host,
    operations: [GET, SET, SET_PLUGIN_COLLECTIONS],
    clientInstanceId: 'electron-main:pipeline-preferences',
    grants: [PIPELINE_PREFERENCE_GRANTS.read, PIPELINE_PREFERENCE_GRANTS.write],
    unavailable,
    notOffered,
  });
  const run = async <T>(
    operation: RouteOperation,
    call: Parameters<typeof sessions.run<T>>[1],
  ): Promise<T> => {
    const deadline = AbortSignal.timeout(10_000);
    let acquired = false;
    for (;;) {
      try {
        return await sessions.run(operation, (session, options) => {
          acquired = true;
          return call(session, options);
        });
      } catch (error) {
        if (acquired) throw forOperation(operation, error);
        const busy =
          error instanceof CanopyOperationError ? error.runtimeCause : null;
        if (
          typeof busy !== 'object' ||
          busy === null ||
          !(await host.connections().idle?.(busy, deadline))
        )
          throw forOperation(operation, error);
      }
    }
  };
  return {
    get: async (locator) =>
      (
        await run(GET, (session, options) =>
          session.query(GET, { locator }, options),
        )
      ).preferences,
    set: (params, idempotencyKey) =>
      save(SET, (session, options) =>
        session.instruction(SET, params, {
          ...options,
          metadata: { ...options.metadata, idempotencyKey },
        }),
      ),
    setPluginCollections: (params, idempotencyKey) =>
      save(SET_PLUGIN_COLLECTIONS, (session, options) =>
        session.instruction(SET_PLUGIN_COLLECTIONS, params, {
          ...options,
          metadata: { ...options.metadata, idempotencyKey },
        }),
      ),
  };

  /**
   * One dispatch of a keyed save. A refusal before dispatch, or a definitive
   * daemon answer after it, keeps its typed error. A dispatched save whose
   * reply is lost, timed out, lease-fenced or past the daemon's queued-writer
   * deadline is unconfirmed: it may have committed, and is never resent.
   */
  async function save<T>(
    operation: typeof SET | typeof SET_PLUGIN_COLLECTIONS,
    call: (
      session: Parameters<Parameters<typeof sessions.run<T>>[1]>[0],
      options: Parameters<Parameters<typeof sessions.run<T>>[1]>[1] & {
        readonly markDispatched: () => void;
      },
    ) => Promise<T>,
  ): Promise<T> {
    let dispatched = false;
    let answered = false;
    try {
      return await run<T>(operation, async (session, options) => {
        try {
          return await call(session, {
            ...options,
            markDispatched: () => {
              dispatched = true;
            },
          });
        } catch (error) {
          answered = definitiveAnswer(error);
          throw error;
        }
      });
    } catch (error) {
      if (dispatched && !answered) throw unconfirmed(operation, error);
      throw error;
    }
  }
}

/**
 * The IPC's choices as the in-process store took them: an alias it would drop
 * (a blank inline base, say) is left out rather than refusing the whole save,
 * alias ids are trimmed, and a reset stays a reset.
 */
function toChoices(
  preferences: Readonly<Record<string, PipelineModelAliasPreference>>,
  comparison?: { base: Choices; explicit: Set<string> },
): Choices {
  // Prefer a valid exact spelling, then the first valid spelling in UTF-16
  // order. Use the same rule for the submitted field and its base.
  const values = new Map<string, PipelineModelAliasPreference>();
  const resets = new Set<string>();
  for (const key of Object.keys(preferences).sort()) {
    const id = key.trim();
    const choice = preferences[key];
    if (!id || !choice || typeof choice !== 'object') continue;
    if (choice.mode === 'reset') {
      resets.add(id);
      continue;
    }
    if (key !== id && values.has(id)) continue;
    const normalized = normalizePipelineModelAliasPreferences({
      [key]: choice,
    });
    if (Object.prototype.hasOwnProperty.call(normalized, id))
      values.set(id, normalized[id]);
  }

  const choices: Choices = Object.fromEntries(values);
  let count = values.size;
  for (const id of resets) {
    if (!values.has(id)) {
      choices[id] = { mode: 'reset' };
      count++;
    }
  }
  // A colliding reset makes an unchanged value an explicit edit during
  // three-way merge. The store trims keys, so one space is sufficient.
  // Keep the original base for comparison when a second spelling cannot fit.
  if (comparison) {
    const { base, explicit } = comparison;
    for (const id of resets) {
      if (!values.has(id) || !isDeepStrictEqual(values.get(id), base[id]))
        continue;
      const padded = ' ' + id;
      if (
        count < PIPELINE_MODEL_ALIAS_MAX &&
        PipelineModelAliasesSetParamsSchema.shape.preferences.keyType.safeParse(
          padded,
        ).success
      ) {
        choices[padded] = { mode: 'reset' };
        count++;
      } else {
        explicit.add(id);
      }
    }
  }
  return choices;
}

interface ModelAliasSave {
  readonly locator: PipelinePreferenceLocator;
  readonly preferences: Readonly<Record<string, PipelineModelAliasPreference>>;
  readonly aliasIds?: readonly string[];
  readonly base?: Readonly<Record<string, PipelineModelAliasPreference>>;
}

let sender: DaemonPipelinePreferenceSender | undefined;

function production(): DaemonPipelinePreferenceSender {
  return (sender ??= pipelinePreferenceSender({
    selected: selectDaemonPipelinePreferences,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    // Nothing runs in process, so there is no fallback to note.
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('pipelines', true),
      noteFallback: () => undefined,
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  }));
}

/** Tests only: the sender the IPC uses, or undefined for production's. */
export function setDaemonPipelinePreferenceSenderForTests(
  next: DaemonPipelinePreferenceSender | undefined,
): void {
  sender = next;
}

/** The locator's saved model alias choices, read by core-daemon. */
export async function loadPipelineModelAliasesInDaemon(
  locator: PipelinePreferenceLocator,
): Promise<Stored> {
  return production().get(locator);
}

/** Saves the choices on core-daemon, their writer for this desktop. */
export async function savePipelineModelAliasesInDaemon(
  request: ModelAliasSave,
): Promise<SaveModelAliasPreferencesResponse> {
  const { locator } = request;
  const base = request.base && toChoices(request.base);
  const explicit = new Set<string>();
  const preferences = toChoices(
    request.preferences,
    base && { base, explicit },
  );
  const aliasIds = request.aliasIds?.map((id) => id.trim()).filter(Boolean);
  // Preserve the full base. The writer compares it with the same locked
  // snapshot it merges into, including edits that need a separate marker.
  return production().set(
    {
      locator,
      preferences,
      ...(aliasIds && { aliasIds }),
      ...(explicit.size && { explicitAliasIds: [...explicit] }),
      ...(base && { base }),
    },
    randomUUID(),
  );
}

interface PluginCollectionSave {
  readonly locator: PipelinePreferenceLocator;
  readonly preferences: Readonly<
    Record<string, PipelinePluginCollectionPreference>
  >;
  readonly base?: Readonly<Record<string, PipelinePluginCollectionPreference>>;
}

function assertNoReservedCollectionKeys(
  map: Readonly<Record<string, unknown>> | undefined,
): void {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  if (Object.keys(map).some(isReservedPipelinePluginCollectionId))
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message:
        "Couldn't save the workflow's plugin choices because a plugin collection ID isn't allowed.",
      retry: { kind: 'never' },
    });
}

/**
 * Saves the plugin collection preferences on core-daemon, their writer for
 * this desktop. Both maps go as the in-process store normalized them, so a
 * collection it would drop is left out rather than refusing the whole save.
 */
export async function savePipelinePluginCollectionsInDaemon(
  request: PluginCollectionSave,
): Promise<SavePluginCollectionPreferencesResponse> {
  assertNoReservedCollectionKeys(request.preferences);
  assertNoReservedCollectionKeys(request.base);
  const preferences = normalizePipelinePluginCollectionPreferences(
    request.preferences,
  );
  const base =
    request.base && normalizePipelinePluginCollectionPreferences(request.base);
  const params = {
    locator: request.locator,
    preferences,
    ...(base && { base }),
  };
  // A stored preference over the request limits cannot be sent back as the
  // base. Refuse before any dispatch, so nothing is written.
  if (!PipelinePluginCollectionsSetParamsSchema.safeParse(params).success)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message:
        "Couldn't save the workflow's plugin choices because they're larger than the app can save.",
      retry: { kind: 'never' },
    });
  return production().setPluginCollections(params, randomUUID());
}
