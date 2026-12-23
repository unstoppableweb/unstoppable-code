import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
} from '@canopy/protocol/canopy-core';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CANOPY_CONNECTION_DEFAULTS,
  CanopyClientError,
  deliverCanopy,
  toCanopyClientError,
  type CanopyClientInstructionOptions,
} from '@canopy/core-client';
import {
  CANOPY_OUTCOME_UNKNOWN_MESSAGE,
  CanopyOutcomeUnknownError,
} from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  PIPELINE_DEFINITION_OWNER_EFFECTS_FAILED,
  pipelineDefinitionChecksum,
  pipelineDefinitionError,
  pipelineDefinitionOwnerKey,
  pipelineDefinitionReplayKey,
  pipelineDefinitionRequestFingerprint,
  PipelineDefinitionSourceError,
} from '@canopy/core-runtime/node/pipeline';
import {
  isUnknownKeyedWriteOutcome,
  PIPELINE_DEFINITION_IMPORT_GRANTS,
  PIPELINE_DEFINITION_LIST_MAX_LIMIT,
  PIPELINE_GRANTS,
  PipelineDefinitionImportPreparedSchema,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type PipelineDefinition,
  type PipelineDefinitionDeleteParams,
  type PipelineDefinitionDeleteResult,
  type PipelineDefinitionDuplicateParams,
  type PipelineDefinitionDuplicateResult,
  type PipelineDefinitionImportParams,
  type PipelineDefinitionImportPrepared,
  type PipelineDefinitionImportResult,
  type PipelineDefinitionListParams,
  type PipelineDefinitionRemoteClearParams,
  type PipelineDefinitionRemoteClearResult,
  type PipelineDefinitionRemoteSetParams,
  type PipelineDefinitionRemoteSetResult,
  type PipelineDefinitionSetEnabledParams,
  type PipelineDefinitionSetEnabledResult,
  type PipelineDefinitionSource,
  type PipelineDefinitionSummary,
  type PipelineDefinitionUpsertParams,
  type PipelineDefinitionUpsertResult,
} from '@canopy/protocol/canopy-core';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import type {
  IPCResultWithOutcome,
  Pipeline,
  PipelineAgentAuthor,
  PipelineData,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import {
  getStoredPipelineIndexEntry,
  listStoredPipelines,
  type StoredPipelineInfo,
} from '@canopy/execution-engine/pipelines/store-read';
import { getDataDir } from '../lib/paths';
import {
  clearBoundPipelineRetirement,
  hasBoundPipelineRetirement,
} from '../pipelines/pipeline-package-install-store';
import {
  removeStoredPipeline,
  removeUnlistedStoredPipelineDocument,
  saveStoredPipeline,
  type StoredPipelineWriteResult,
  writeStoredPipeline,
} from '@canopy/execution-engine/pipelines/store';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
import {
  routedRemoteImports,
  type RoutedRemoteImport,
} from '../pipelines/installed-definition-writes';
import {
  pendingDefinitionMarkHeldByOther,
  registerJournalUndoWrite,
  registerRecoveryWrite,
  registerOwnerlessDefinitionWrite,
  registerPendingDefinitionOwner,
  settlePendingDefinitionMark,
  type PendingDefinitionOwner,
} from '../pipelines/daemon-definition-pending-owners';
import {
  clearUserPipelineMarkerWritePending,
  recordUserPipelineMarkerUnconfirmed,
  setUserPipelineAgentAuthorIfCurrent,
} from '../pipelines/pipeline-local-metadata-store';
import { withRequiredUserPipelineMarker } from '../pipelines/pipeline-local-metadata-store';
import {
  withPipelineImportBoundaryContext,
  withPipelineUpsertBoundaryContext,
  type PipelineImportBoundaryContext,
  type PipelineUpsertBoundaryContext,
} from '../pipelines/core-pipeline-definition-sources';
import {
  getPipelineUpsertIntentStore,
  recoverPendingPipelineUpsertIntents,
  type PipelineUpsertRecoveryOutcome,
} from '../pipelines/pipeline-upsert-intents';
import {
  listUnresolvedCommittedImportReceipts,
  recoverInterruptedPipelineInstalls,
  resumeCommittedImportIntent,
  settleLiveCommittedImportIntent,
  whenPipelineInstallsRecovered,
} from '../pipelines/pipeline-install-intents';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type {
  WorkflowProvenanceAuthor,
  WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import {
  adoptRoutedPipelineEnablement,
  withPipelineEnablementCommit,
} from '../pipelines/pipeline-enablement-commit';
import {
  withPipelinePresentation,
  type PipelinePresentation,
} from '../pipelines/pipeline-definition-presentation';
import { buildSharedPipelineInfo } from '../pipelines/shared-pipeline-info';
import { getDesktopCanopyRuntime } from './desktop-runtime-access';
import { withPipelineScheduleGuard } from '../pipelines/pipeline-schedule-guard';
import { isSharedBotWorkflowId } from '../automations/review-hold';
import { withAgentPlace, type AgentPlace } from './agent-place';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

/*
 * The `core.pipeline.definition.*` projection shared by the pipeline IPC
 * handlers, the Portal and the agent pipeline actions. Each caller keeps its
 * legacy result shape and records the owner and agent author of what it
 * wrote; core resolves, validates and lists definitions, refuses stale
 * revisions and read-only sources, and runs the store's effects.
 */

/** Electron main writing on behalf of the desktop window. */
export const PIPELINE_DEFINITION_DESKTOP_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-pipeline-definitions',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [
    PIPELINE_GRANTS.read,
    PIPELINE_GRANTS.write,
    ...PIPELINE_DEFINITION_IMPORT_GRANTS,
  ],
};

/** The Portal reading definitions for a paired browser. */
export const PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER: CanopyCallerDescriptor =
  {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main-portal',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'portal',
    grants: [PIPELINE_GRANTS.read],
  };

/** An agent pipeline action through the injected Canopy tools. */
export const PIPELINE_DEFINITION_AGENT_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-agent-actions',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'mcp',
  grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
};

/**
 * A routed write's owner (CAN-7507), or how to read it when the write is
 * routed: an in-process write never reads it.
 */
export type PendingDefinitionOwnerSource =
  | PendingDefinitionOwner
  | (() => Promise<PendingDefinitionOwner | undefined>);

/** The definition writes main can send to a daemon route (CAN-7507). */
export type PipelineDefinitionWriteOperation =
  | 'upsert'
  | 'delete'
  | 'duplicate'
  | 'setEnabled'
  | 'import'
  | 'remoteSet'
  | 'remoteClear';

/** Allow the old daemon its 30 s idle grace and time to start its replacement. */
export const DAEMON_DEFINITION_CAPABLE_WAIT_MS = 35_000;

export interface DefinitionInstructionOptions extends CanopyClientInstructionOptions {
  /** Called synchronously at the instruction, after all admission checks. */
  readonly markDispatched?: () => void;
}

/**
 * The daemon route for main's definition writes. `serves` is the routing
 * decision alone, read at each call: a session that is down still answers
 * true, and the write then fails with the route's typed error.
 */
export interface PipelineDefinitionWriteRoute {
  serves(operation: PipelineDefinitionWriteOperation): boolean;
  /**
   * Whether the daemon raises a marked write's owner effect before it
   * commits the operation, so main marks an agent's write pending first: it
   * advertises the owner-keyed revision of it. Read at each call; absent or
   * false, a marked write is refused, never sent.
   */
  claimsOwnerBeforeCommit?(
    operation: PipelineDefinitionWriteOperation,
  ): boolean;
  /**
   * The client instance the daemon knows this route's connection by, so a
   * routed write's owner is registered under the key the daemon derives.
   */
  readonly clientInstanceId: string;
  /**
   * The client instance the import is sent as, where it rides another
   * connection than the route's (CAN-7524); else `clientInstanceId`.
   */
  readonly importClientInstanceId?: string;
  upsert(
    params: PipelineDefinitionUpsertParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionUpsertResult>;
  delete(
    params: PipelineDefinitionDeleteParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionDeleteResult>;
  duplicate(
    params: PipelineDefinitionDuplicateParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionDuplicateResult>;
  setEnabled(
    params: PipelineDefinitionSetEnabledParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionSetEnabledResult>;
  import(
    params: PipelineDefinitionImportParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionImportResult>;
  /**
   * Resolves once the daemon accepts an import the app prepared (CAN-7524);
   * throws typed, before the app reads or stages anything, when it doesn't.
   * Absent, the route takes no prepared import.
   */
  preparedImports?(signal?: AbortSignal): Promise<void>;
  /** A route that serves `remoteSet` sends it here. */
  remoteSet?(
    params: PipelineDefinitionRemoteSetParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionRemoteSetResult>;
  /** A route that serves `remoteClear` sends it here. */
  remoteClear?(
    params: PipelineDefinitionRemoteClearParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionRemoteClearResult>;
}

let definitionWriteRoute: (() => PipelineDefinitionWriteRoute | null) | null =
  null;
let defaultDefinitionWriteRoute:
  | (() => PipelineDefinitionWriteRoute | null)
  | null = null;

/**
 * What a write with a marker tells its route: whether it creates a
 * definition, the definition an edit names, and the definition its answer
 * saved.
 */
interface MarkedDefinitionWrite<Result> {
  readonly isNew: boolean;
  readonly definitionId?: string;
  readonly saved: (result: Result) => PipelineDefinition;
}

/**
 * The replay key a desktop definition write's receipt is kept under
 * (CAN-9910). A write main routes commits on its route's leased session,
 * as main's principal, so the daemon keys the receipt by that session's
 * client instance rather than the caller's; a write that stays in process
 * keeps the caller's own key. Recovery looks a receipt up by this key.
 */
export function desktopDefinitionReplayKey(
  operation: PipelineDefinitionWriteOperation,
  idempotencyKey: string,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
): string {
  const route =
    (definitionWriteRoute ?? defaultDefinitionWriteRoute)?.() ?? null;
  if (!route?.serves(operation))
    return pipelineDefinitionReplayKey(caller, idempotencyKey);
  // The daemon names the caller itself: an import rides the owner session,
  // every other write main's leased definitions session.
  return pipelineDefinitionReplayKey(
    operation === 'import'
      ? {
          principalId: CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
          clientInstanceId:
            route.importClientInstanceId ?? route.clientInstanceId,
        }
      : {
          principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
          clientInstanceId: route.clientInstanceId,
        },
    idempotencyKey,
  );
}

/**
 * Registers the desktop runtime's default daemon route provider (CAN-9910).
 * An explicit `setPipelineDefinitionRouteProvider` override (e.g., tests)
 * takes precedence over the default without throwing on repeated runtime
 * construction.
 */
export function setDefaultPipelineDefinitionRouteProvider(
  provider: (() => PipelineDefinitionWriteRoute | null) | null,
): void {
  defaultDefinitionWriteRoute = provider;
}

/**
 * Where main's definition writes go, set once: the same provider again is
 * ignored and another one throws. With no provider, or a null route, the
 * writes stay in process.
 */
export function setPipelineDefinitionRouteProvider(
  provider: () => PipelineDefinitionWriteRoute | null,
): void {
  if (definitionWriteRoute === provider) return;
  if (definitionWriteRoute !== null)
    throw new Error('The pipeline definition route provider is already set.');
  definitionWriteRoute = provider;
}

/**
 * Sends one keyed write in process, or on the daemon route when it serves
 * the operation. A routed write is resent with the same key when its reply
 * is lost, so a retry answers with the first write's outcome. A routed write
 * that may have landed fails as {@link CanopyOutcomeUnknownError} and is
 * never resent under another key: once any attempt ends unknown, even if a
 * later attempt is refused, or when delivery ends with an attempt still
 * out, such as a reply that never comes before the deadline. It never falls
 * back to the in-process writer: a daemon failure is the caller's typed
 * error.
 */
async function sendDefinitionWrite<Result>(
  operation: PipelineDefinitionWriteOperation,
  idempotencyKey: string,
  inProcess: () => Promise<Result>,
  routed: (
    route: PipelineDefinitionWriteRoute,
    options: DefinitionInstructionOptions,
  ) => Promise<Result>,
  {
    marker,
    owner,
  }: {
    marker?: RequiredUserPipelineMarker;
    owner?: PendingDefinitionOwnerSource;
  } = {},
  write?: MarkedDefinitionWrite<Result>,
): Promise<Result> {
  const route =
    (definitionWriteRoute ?? defaultDefinitionWriteRoute)?.() ?? null;
  // A marker's write is sent only to a daemon that raises its owner effect
  // before the commit; any other served one is refused below.
  if (
    marker &&
    write &&
    route?.serves(operation) &&
    route.claimsOwnerBeforeCommit?.(operation) === true
  )
    return sendRoutedDefinitionWrite(route, idempotencyKey, routed, {
      operation,
      pending: markedWriteOwner(marker, write.isNew),
      marked: {
        marker,
        write,
        previousName: routedPreviousName(marker, write.definitionId),
      },
    });
  if (marker) {
    if (route?.serves(operation))
      throw new PipelineDefinitionSourceError(
        'core.pipeline.sourceUnavailable',
        'The workflow’s author could not be recorded by its writer.',
        { reason: 'finalization_failed' },
      );
    return withRequiredUserPipelineMarker(
      marker.author,
      marker.owner,
      inProcess,
      marker.preservePending,
      marker.provenance,
      marker.restoreProvenance,
    );
  }
  if (!route?.serves(operation)) return inProcess();
  if (!routeImplements(route, operation)) throw unservedRouteWrite();
  const pending = typeof owner === 'function' ? await owner() : owner;
  return sendRoutedDefinitionWrite(route, idempotencyKey, routed, {
    operation,
    pending,
  });
}

export function assertInterfaceDelete(
  params: PipelineDefinitionDeleteParams,
): void {
  if (params.unlisted !== undefined)
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only recovery may remove an unlisted workflow.',
      retry: { kind: 'never' },
    });
}

/**
 * A definition write main's own dispatcher runs for an interface, such as
 * the renderer relay or Remote Control: on a route that serves it, the
 * routed send main's IPC writes use, under the caller's key, so it commits
 * on the daemon; with no route, the dispatcher's in-process handler. An
 * agent's write, or one with no key, stays in process: the route sends as
 * main and would lose its author (CAN-7524).
 */
export function sendDispatcherDefinitionWrite<Result>(
  operation: PipelineDefinitionWriteOperation,
  caller: CanopyCallerDescriptor,
  idempotencyKey: string | undefined,
  inProcess: () => Promise<Result>,
  routed: (
    route: PipelineDefinitionWriteRoute,
    options: DefinitionInstructionOptions,
  ) => Promise<Result>,
): Promise<Result> {
  if (caller.interfaceKind === 'mcp' || !idempotencyKey) return inProcess();
  // Main's dispatcher passes on only operation errors, so the daemon's typed
  // answer keeps its payload rather than failing as an untyped one.
  return sendDefinitionWrite(
    operation,
    idempotencyKey,
    inProcess,
    (route, options) =>
      routed(
        operation === 'delete'
          ? {
              ...route,
              delete: async (params, opts) => {
                assertInterfaceDelete(params);
                return route.delete(params, opts);
              },
            }
          : route,
        options,
      ),
  ).catch((error: unknown) => {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  });
}

/**
 * A definition write main's runtime runs for an interface, such as the
 * renderer relay or Remote Control, once the daemon owns the definitions
 * (CAN-9910): sent on main's write route under the call's key and
 * registered, as main's own writes are, as a write with no owner to record,
 * so the owner answers the effect the daemon marks it with rather than
 * refusing it. A route that doesn't serve it refuses, typed, and nothing is
 * sent; nothing runs in process.
 */
export async function sendRuntimeDefinitionWrite<Result>(
  route: PipelineDefinitionWriteRoute | null,
  operation: PipelineDefinitionWriteOperation,
  idempotencyKey: string,
  routed: (
    route: PipelineDefinitionWriteRoute,
    options: DefinitionInstructionOptions,
  ) => Promise<Result>,
  delivery: DefinitionInstructionOptions,
): Promise<Result> {
  if (!route?.serves(operation))
    throw pipelineDefinitionError(
      'core.pipeline.sourceUnavailable',
      'The background service cannot change workflows yet.',
    );
  if (!routeImplements(route, operation)) throw unservedRouteWrite();
  try {
    return await sendRoutedDefinitionWrite(route, idempotencyKey, routed, {
      operation,
      pending: undefined,
      delivery,
    });
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** Whether a route that serves a write has the method that sends it. */
function routeImplements(
  route: PipelineDefinitionWriteRoute,
  operation: PipelineDefinitionWriteOperation,
): boolean {
  if (operation === 'remoteSet') return route.remoteSet !== undefined;
  if (operation === 'remoteClear') return route.remoteClear !== undefined;
  return true;
}

/**
 * Sends one write on the route, with what main registered for it under its
 * owner key. A marker's write is recorded once it answers, with the call a
 * required marker's finalize makes in process; while another write out on
 * the same definition marked it pending before its commit, the mark stays
 * for that write's own answer to confirm. A definite refusal committed
 * nothing, so the pending mark an agent write's effect set before the
 * commit is taken back; an unknown outcome keeps it, and the content stays
 * refused for runs until a later save is confirmed.
 */
async function sendRoutedDefinitionWrite<Result>(
  route: PipelineDefinitionWriteRoute,
  idempotencyKey: string,
  routed: (
    route: PipelineDefinitionWriteRoute,
    options: DefinitionInstructionOptions,
  ) => Promise<Result>,
  {
    operation,
    pending,
    marked,
    delivery,
    sentAs = route.clientInstanceId,
  }: {
    operation?: PipelineDefinitionWriteOperation;
    pending: PendingDefinitionOwner | undefined;
    marked?: {
      readonly marker: RequiredUserPipelineMarker;
      readonly write: MarkedDefinitionWrite<Result>;
      readonly previousName: string | undefined;
    };
    /** The client instance the write is sent as: the daemon keys its owner by it. */
    sentAs?: string;
    delivery?: DefinitionInstructionOptions;
  },
): Promise<Result> {
  // A routed create's id is the daemon's, so its owner is recorded before
  // the commit from what is registered here (CAN-7507). The caller still
  // records it once the write answers.
  const ownerKey = pipelineDefinitionOwnerKey(sentAs, idempotencyKey);
  const retirement =
    operation === 'upsert' || operation === 'delete'
      ? { op: operation, ownerKey }
      : undefined;
  const clearRetirementBinding = async (): Promise<void> => {
    if (retirement === undefined) return;
    await clearBoundPipelineRetirement(getDataDir(), retirement).catch(
      () => undefined,
    );
  };
  // CAN-9910: a binding already on disk belongs to an earlier attempt of this
  // key, which may have committed and still owe its retirement, so a refusal
  // clears only a binding absent before this attempt, and only when the write
  // itself was refused. An unreadable state keeps the binding. The read runs
  // beside the send, never ahead of it: one that observes this attempt's own
  // binding only keeps it, the same as an unreadable state.
  const boundBefore: Promise<boolean> =
    retirement === undefined
      ? Promise.resolve(false)
      : hasBoundPipelineRetirement(getDataDir(), retirement).catch(() => true);
  // A write with no owner to record is registered as such (CAN-7524), so its
  // marked effect is answered rather than refused.
  const release = pending
    ? registerPendingDefinitionOwner(ownerKey, pending)
    : registerOwnerlessDefinitionWrite(ownerKey);
  let result: Result;
  try {
    result = await deliverDefinitionWrite(
      route,
      idempotencyKey,
      routed,
      delivery,
    );
  } catch (error) {
    const unknown = error instanceof CanopyOutcomeUnknownError;
    // CAN-9910: a committed write whose owner effects failed is no refusal.
    // Its author was never recorded, so the mark stays held and the content
    // stays refused for runs until a later save is confirmed; a resend of
    // this key still finds its owner.
    const committed =
      !unknown &&
      (error instanceof CanopyClientError ||
        error instanceof CanopyOperationError) &&
      isOwnerEffectsFailure(error.payload);
    const cleared = settlePendingDefinitionMark(
      ownerKey,
      unknown ? 'unknown' : committed ? 'unconfirmed' : 'refused',
    );
    if (cleared !== undefined) clearUserPipelineMarkerWritePending(cleared);
    release?.(unknown || committed ? 'unknown' : 'settled');
    // Only the write's own refusal (a `core.pipeline.*` code) says this key
    // committed nothing. A replay refusal, such as a conflicting payload, a
    // superseded or expired key, or a send that never went out, can answer
    // while another attempt of the key committed and still owes retirement.
    const writeRefused =
      (error instanceof CanopyClientError ||
        error instanceof CanopyOperationError) &&
      typeof error.payload.code === 'string' &&
      error.payload.code.startsWith('core.pipeline.');
    if (!unknown && !committed && writeRefused && !(await boundBefore))
      await clearRetirementBinding();
    throw error;
  }
  try {
    if (marked)
      recordMarkedWriteAfterAnswer(
        marked.marker,
        marked.write.saved(result),
        marked.previousName,
        ownerKey,
      );
    else settlePendingDefinitionMark(ownerKey, 'answered');
  } finally {
    release?.('settled');
    await clearRetirementBinding();
  }
  return result;
}

/**
 * What a marker's routed write registers: its author, and its owner when it
 * has one, which a new definition must. An edit without an owner keeps the
 * stored one. A new definition with no owner is refused, typed, and nothing
 * is sent.
 */
function markedWriteOwner(
  marker: RequiredUserPipelineMarker,
  isNew: boolean,
): PendingDefinitionOwner {
  if (isNew && marker.owner === undefined)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      'The workflow’s author could not be recorded by its writer.',
      { reason: 'finalization_failed' },
    );
  return {
    ...(marker.owner !== undefined && { owner: marker.owner }),
    agentAuthor: marker.author,
  };
}

/**
 * The name a routed edit replaces, which its provenance event compares, read
 * before it is sent; a new definition has none. Nothing is sent when the
 * edited workflow can't be read.
 */
function routedPreviousName(
  marker: RequiredUserPipelineMarker,
  definitionId: string | undefined,
): string | undefined {
  if (marker.provenance === undefined || definitionId === undefined)
    return undefined;
  const stored = getStoredPipelineBySource('user', definitionId);
  if (!stored.data)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      'The workflow’s author could not be recorded.',
      { reason: 'finalization_failed' },
    );
  return stored.data.info.name;
}

/**
 * Records a marker's routed write once it answers, as finalize does in
 * process. Anything but a durable record leaves the write unconfirmed, and
 * a record whose restore can't be confirmed refuses runs, as in process.
 */
function recordMarkedWriteAfterAnswer(
  marker: RequiredUserPipelineMarker,
  saved: PipelineDefinition,
  previousName: string | undefined,
  ownerKey: string,
): void {
  const keepPending =
    marker.preservePending === true ||
    pendingDefinitionMarkHeldByOther(ownerKey, saved.definitionId);
  const outcome = setUserPipelineAgentAuthorIfCurrent(
    saved.definitionId,
    marker.author,
    {
      revision: saved.revision,
      requireDurable: true,
      ...(keepPending && { preservePending: true }),
      ...(marker.restoreProvenance && {
        restoreProvenance: marker.restoreProvenance,
      }),
      ...(marker.provenance && {
        provenance: {
          author: marker.provenance,
          previousName,
          savedName: saved.name,
          savedAt: saved.updatedAt ?? new Date().toISOString(),
        },
      }),
    },
    marker.owner,
  );
  if (outcome === 'written' || outcome === 'unchanged') {
    settlePendingDefinitionMark(
      ownerKey,
      marker.preservePending === true ? 'kept' : 'confirmed',
      saved.definitionId,
    );
    return;
  }
  if (outcome === 'newer_revision') {
    // A later write superseded this one: the mark goes only if nothing
    // else needs it.
    const cleared = settlePendingDefinitionMark(
      ownerKey,
      'superseded',
      saved.definitionId,
    );
    if (cleared !== undefined) clearUserPipelineMarkerWritePending(cleared);
  } else {
    // The daemon committed the write, so nothing rolls its content back as
    // a failed finalize does in process: the mark stays on disk, and runs
    // are refused, until a later save records its author.
    settlePendingDefinitionMark(ownerKey, 'unconfirmed', saved.definitionId);
    recordUserPipelineMarkerUnconfirmed(saved.definitionId);
  }
  throw new PipelineDefinitionSourceError(
    'core.pipeline.sourceUnavailable',
    'The workflow was saved, but its author could not be recorded.',
    { reason: 'finalization_unconfirmed' },
  );
}

async function deliverDefinitionWrite<Result>(
  route: PipelineDefinitionWriteRoute,
  idempotencyKey: string,
  routed: (
    route: PipelineDefinitionWriteRoute,
    options: DefinitionInstructionOptions,
  ) => Promise<Result>,
  delivery?: DefinitionInstructionOptions,
): Promise<Result> {
  const deadlineAt = delivery?.metadata?.deadlineAt;
  const budget =
    DAEMON_DEFINITION_CAPABLE_WAIT_MS +
    CANOPY_CONNECTION_DEFAULTS.deliveryTimeoutMs;
  const timeoutMs = deadlineAt
    ? Math.min(budget, Date.parse(deadlineAt) - Date.now())
    : budget;
  if (!(timeoutMs > 0))
    throw new CanopyClientError({
      kind: 'deadline_exceeded',
      message: 'Workflow write expired.',
      retry: { kind: 'never' },
    });
  // `uncertain`: an earlier attempt may have landed. `inFlight`: the
  // current attempt's instruction went out. `mayHaveSent`: some attempt's
  // instruction went out, or failed unmarked, so may have; it outlives the
  // attempt (CAN-9910). Only then does an answer asking for the same key,
  // the delivery's own expiry inheriting an earlier retry included, read
  // unknown: attempts that each failed before the send, as their route
  // marked it, or were still waiting to send, leave the typed failure.
  let uncertain = false;
  let inFlight = false;
  let mayHaveSent = false;
  return deliverCanopy(
    async ({ signal }) => {
      inFlight = false;
      try {
        return await routed(route, {
          metadata: { idempotencyKey, ...(deadlineAt && { deadlineAt }) },
          signal,
          markDispatched: () => {
            inFlight = true;
            mayHaveSent = true;
            delivery?.markDispatched?.();
          },
        });
      } catch (error) {
        const failure = toCanopyClientError(error).payload;
        if (!inFlight && isDefinitionNotSent(error)) throw error;
        // The daemon's answer for this key: the write committed and its
        // owner's effects failed (CAN-9910). Definite, whatever an earlier
        // attempt left unknown; a resend finishes the effects.
        if (isOwnerEffectsFailure(failure)) {
          uncertain = false;
          inFlight = false;
          throw error;
        }
        mayHaveSent = true;
        // A cancel after the send is never the daemon's refusal: the session
        // fence answers it in place of whatever the daemon said once the
        // session closes (electron-daemon-connection.ts), and a daemon's own
        // cancel may follow its commit. So it stays unknown. A session already
        // closed at the send is refused before dispatch is marked
        // (`definitionSendOptions`), so the fence's zero-send refusal reads
        // as not sent above.
        if (
          isUnknownKeyedWriteOutcome(failure) ||
          (inFlight && failure.kind === 'cancelled')
        )
          uncertain = true;
        else if (!signal.aborted) inFlight = false;
        throw error;
      }
    },
    { replay: 'same_idempotency_key', signal: delivery?.signal, timeoutMs },
  ).catch((error: unknown) => {
    if (
      (error instanceof CanopyClientError ||
        error instanceof CanopyOperationError) &&
      isOwnerEffectsFailure(error.payload)
    )
      throw error;
    throw uncertain ||
      inFlight ||
      (mayHaveSent &&
        error instanceof CanopyClientError &&
        isUnknownKeyedWriteOutcome(error.payload))
      ? new CanopyOutcomeUnknownError()
      : error;
  });
}

/** A committed edit's or delete's failed owner effects (CAN-9910). */
function isOwnerEffectsFailure(payload: {
  readonly details?: unknown;
}): boolean {
  const { details } = payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, PIPELINE_DEFINITION_OWNER_EFFECTS_FAILED) === true
  );
}

/**
 * Whether a route marked a write's failure as raised before its instruction
 * went out (`markDefinitionNotSent` in daemon-pipeline-definition-import.ts,
 * the same registered symbol). An unmarked failure may follow a send.
 */
function isDefinitionNotSent(error: unknown): boolean {
  return (
    ((typeof error === 'object' && error !== null) ||
      typeof error === 'function') &&
    Reflect.get(error, Symbol.for('canopy.definition.notSent')) === true
  );
}

/** A value as JSON carries it: undefined keys dropped, nothing else changed. */
function asWireJson(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  const parsed: unknown = JSON.parse(text);
  return parsed;
}

export interface RequiredUserPipelineMarker {
  author: PipelineAgentAuthor | null;
  owner?: string;
  preservePending?: true;
  provenance?: WorkflowProvenanceAuthor;
  restoreProvenance?: { readonly log?: WorkflowProvenanceLog };
}

export type UserPipelineWriteResult =
  IPCResultWithOutcome<StoredPipelineInfo> & {
    markerRefused?: true;
    revisionRefused?: true;
  };

/** A failed write's result; an unknown outcome is reported as unknown. */
function failedDefinitionWrite(
  error: unknown,
): Omit<UserPipelineWriteResult, 'data'> {
  const failure =
    error instanceof PipelineDefinitionSourceError
      ? error.sourceCause
      : pipelineSourceFailure(error);
  if (typeof failure === 'object' && failure !== null && 'reason' in failure) {
    if (failure.reason === 'finalization_unconfirmed')
      return {
        success: false,
        outcome: 'unknown',
        error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
      };
    if (failure.reason === 'finalization_failed')
      return {
        success: false,
        markerRefused: true,
        error: pipelineWriteErrorMessage(error),
      };
  }
  if (
    (error instanceof CanopyOperationError ||
      error instanceof CanopyClientError) &&
    (error.payload.code === 'core.pipeline.revisionConflict' ||
      error.payload.code === 'core.pipeline.definitionNotFound')
  )
    return {
      success: false,
      revisionRefused: true,
      error: pipelineWriteErrorMessage(error),
    };
  return error instanceof CanopyOutcomeUnknownError
    ? {
        success: false,
        outcome: 'unknown',
        error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
      }
    : { success: false, error: pipelineWriteErrorMessage(error) };
}

export interface UserPipelineWrite {
  /** Absent creates a pipeline under a new id. */
  id?: string;
  /**
   * For a create, the id the new pipeline takes; an id in use refuses the
   * write. Only without `id`.
   */
  createId?: string;
  /** The revision the caller loaded; absent writes without a precondition. */
  expectedRevision?: number;
  name: string;
  description: string;
  icon: string;
  content: Pipeline;
  /** Validated bytes to keep verbatim instead of serializing `content`. */
  rawContent?: string;
  /** Absent keeps the pipeline's enabled state. */
  enabled?: boolean;
  /**
   * Who owns a new pipeline, recorded before a routed create commits
   * (CAN-7507); the caller still records it after the save.
   */
  owner?: PendingDefinitionOwnerSource;
  /** Caller-supplied idempotency key for keyed save recovery (CAN-8244). */
  idempotencyKey?: string;
  /** Draft workflow key when saving a workflow editor draft (CAN-8244). */
  draftKey?: string;
}

/** The message a legacy caller showed for a failed read or write. */
export function pipelineWriteErrorMessage(error: unknown): string {
  if (error instanceof CanopyOperationError) return error.payload.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether raw bytes parse to something other than the content sent beside
 * them. Core keeps the bytes, so the pair must agree, as the store required;
 * unparsable bytes are left for core to refuse.
 */
function rawContentMismatch(rawContent: string, content: Pipeline): boolean {
  let raw: Pipeline;
  try {
    raw = { ...parsePipelineText(rawContent) };
  } catch {
    return false;
  }
  const parsed = { ...content };
  delete raw.readonly;
  delete parsed.readonly;
  return !isDeepStrictEqual(raw, parsed);
}

/**
 * A saved pipeline an automation owns changes what that automation's chat
 * stands for (CAN-4551), and a save of any scheduled pipeline can change
 * whose restrictions its schedules' runs keep (CAN-8149), so windows get the
 * automations snapshot again and an open editor sees the change. Best
 * effort: a stale save is refused regardless.
 */
async function republishPipelineSchedules(pipelineId: string): Promise<void> {
  try {
    const { readPipelineLocalMetadata } =
      await import('../pipelines/pipeline-local-metadata-store');
    const { ownerAutomationId } = readPipelineLocalMetadata({
      type: 'stored',
      source: 'user',
      value: pipelineId,
    });
    const { getAutomationsService } = await import('../automations/service');
    const service = getAutomationsService();
    if (ownerAutomationId === undefined) {
      const { scheduledUserPipelineId } =
        await import('../automations/workflow-schedules');
      const activities = await service.allActivities();
      if (
        !activities.some(
          (activity) => scheduledUserPipelineId(activity) === pipelineId,
        )
      )
        return;
    }
    // CAN-5727: any save, an agent's or the editor's, may change what the
    // workflow bills, so its schedules stop waiting for credits. A failed
    // write stays queued in the service and the next due pass retries it.
    await service
      .endCreditsHoldsForPipeline(pipelineId)
      .catch((error: unknown) =>
        logMainProcessWarn(
          "[pipelines] A saved workflow's credits holds didn't end; retrying on the next due pass",
          error,
        ),
      );
    await service.republish();
  } catch {
    // Nothing to tell the windows; their next snapshot carries the change.
  }
}

/**
 * Saves a user pipeline through core and answers with the store's legacy
 * row, so callers keep their result shape.
 */
export async function saveUserPipeline(
  write: UserPipelineWrite,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
  marker?: RequiredUserPipelineMarker,
): Promise<UserPipelineWriteResult> {
  if (
    write.rawContent !== undefined &&
    rawContentMismatch(write.rawContent, write.content)
  )
    return {
      success: false,
      error: 'Raw pipeline document does not match parsed pipeline content.',
    };
  const idempotencyKey = write.idempotencyKey ?? randomUUID();
  const params: PipelineDefinitionUpsertParams = {
    definitionId: write.id ?? null,
    ...(write.createId !== undefined && { createId: write.createId }),
    expectedRevision: write.expectedRevision ?? null,
    scope: {},
    source: 'user',
    name: write.name,
    description: write.description,
    icon: write.icon,
    ...(write.enabled === undefined ? {} : { enabled: write.enabled }),
    format: 'yaml',
    document: write.rawContent ?? { pipeline: write.content },
    _meta: { idempotencyKey },
  };
  const hasKeyedUpsertBoundary =
    write.idempotencyKey !== undefined || write.draftKey !== undefined;
  const resolvedOwner = hasKeyedUpsertBoundary
    ? (marker?.owner ??
      (typeof write.owner === 'function'
        ? (await write.owner())?.owner
        : write.owner?.owner))
    : undefined;
  const upsertBoundary: PipelineUpsertBoundaryContext | undefined =
    hasKeyedUpsertBoundary
      ? {
          callerKey: desktopDefinitionReplayKey(
            'upsert',
            idempotencyKey,
            caller,
          ),
          idempotencyKey,
          requestFingerprint: pipelineDefinitionRequestFingerprint(params),
          ...(write.draftKey === undefined ? {} : { draftKey: write.draftKey }),
          ...(resolvedOwner === undefined ? {} : { owner: resolvedOwner }),
          ...(write.enabled === undefined
            ? {}
            : { desiredEnabled: write.enabled }),
        }
      : undefined;
  const executeUpsert = (): Promise<PipelineDefinitionUpsertResult> =>
    sendDefinitionWrite(
      'upsert',
      idempotencyKey,
      () => {
        const dispatch = (): Promise<PipelineDefinitionUpsertResult> =>
          getDesktopCanopyRuntime().instruction(
            'core.pipeline.definition.upsert',
            params,
            { caller, metadata: { idempotencyKey } },
          );
        return upsertBoundary
          ? withPipelineUpsertBoundaryContext(upsertBoundary, dispatch)
          : dispatch();
      },
      (route, options) => route.upsert(params, options),
      { marker, owner: write.id === undefined ? write.owner : undefined },
      {
        isNew: write.id === undefined,
        ...(write.id !== undefined && { definitionId: write.id }),
        saved: ({ definition }): PipelineDefinition => definition,
      },
    );
  try {
    const { definition } = await (write.id !== undefined
      ? withPipelineScheduleGuard(write.id, executeUpsert)
      : executeUpsert());
    if (upsertBoundary?.intentWritten) {
      const receiptStored =
        getDesktopCanopyRuntime().pipelineDefinitionReplays.isReceiptStored(
          'core.pipeline.definition.upsert',
          upsertBoundary.callerKey,
        );
      if (receiptStored) {
        // Draft-keyed upserts retain their sealed intent until the unified
        // finalizer durably records the workflow chat registry promotion or
        // post-promotion receipt (CAN-8244 phase 02a).
        if (upsertBoundary.draftKey === undefined) {
          await getPipelineUpsertIntentStore()
            .removeIntent(upsertBoundary.callerKey)
            .catch(() => undefined);
        }
      } else {
        logMainProcessWarn(
          '[pipelines] Replay receipt not durable after workflow upsert; retaining sealed upsert intent for recovery',
          { callerKey: upsertBoundary.callerKey },
        );
      }
    }
    void republishPipelineSchedules(definition.definitionId);
    return {
      success: true,
      data: savedPipelineInfo(definition, write.content),
    };
  } catch (error) {
    return failedDefinitionWrite(error);
  }
}

/**
 * The legacy row for a saved definition. Everything a save changes comes
 * from the snapshot core returned, so a later writer's revision is never
 * paired with this caller's content; the store supplies only what an id
 * fixes (file name, share link and curated origin).
 */
function savedPipelineInfo(
  definition: PipelineDefinition,
  content: Pipeline,
): StoredPipelineInfo {
  const stored = getStoredPipelineBySource('user', definition.definitionId);
  const row = stored.success ? stored.data?.info : undefined;
  return {
    id: definition.definitionId,
    name: definition.name,
    filename: row?.filename ?? `${definition.definitionId}.yaml`,
    description: definition.description,
    icon: definition.icon,
    createdAt: definition.createdAt ?? row?.createdAt ?? '',
    updatedAt: definition.updatedAt ?? row?.updatedAt ?? '',
    ...(row?.curatedOrigin ? { curatedOrigin: row.curatedOrigin } : {}),
    ...(row?.remote ? { remote: row.remote } : {}),
    triggerTypes: definition.triggerTypes,
    stepCount: Object.values(content.jobs).reduce(
      (count, job) => count + job.steps.length,
      0,
    ),
    scopes: definition.executionScopes,
    revision: definition.revision,
    textChecksum: pipelineDefinitionChecksum(definition.document),
    source: 'user',
    readonly: false,
  };
}

export interface RemotePipelineImport {
  /** The `curated:` or `shared:` definition to install. */
  remoteDefinitionId: string;
  /** The content hash the caller reviewed; `null` installs the current one. */
  expectedRemoteVersion: string | null;
  /** `null` keeps the remote's name. */
  nameOverride: string | null;
  /** A user pipeline the install replaces; absent creates one. */
  definitionId?: string;
  /** Who owns the installed pipeline, recorded before a routed import commits. */
  owner?: PendingDefinitionOwnerSource;
  /** Caller-supplied idempotency key for keyed import recovery (CAN-8244). */
  idempotencyKey?: string;
  /** Draft workflow key when importing a shared workflow into a draft (CAN-8244). */
  draftKey?: string;
}

/**
 * An install's definition write. With no route it is the store's own save.
 * On a route, it is the routed import this install runs under, carrying the
 * document in `prepared`: a create under the id the install noted, or, with
 * no such id, a replacement of `input.id`. Outside an import, a create under the id the
 * install's records hold, such as a container's, is a keyed upsert of that
 * id; anything else is refused, typed, and nothing is sent.
 */
export async function writeInstalledDefinition(
  input: Parameters<typeof saveStoredPipeline>[0] & {
    expectedRevision?: number;
  },
  trustedCreate?: { id: string },
): Promise<ReturnType<typeof saveStoredPipeline>> {
  const route =
    (definitionWriteRoute ?? defaultDefinitionWriteRoute)?.() ?? null;
  if (!route?.serves('import')) return saveStoredPipeline(input, trustedCreate);
  const routed = routedRemoteImports.getStore();
  if (
    !routed &&
    trustedCreate &&
    input.id === undefined &&
    route.serves('upsert')
  ) {
    const saved = await saveUserPipeline({
      ...input,
      createId: trustedCreate.id,
    });
    return saved.success && saved.data
      ? { success: true, data: saved.data }
      : {
          success: false,
          error: saved.error ?? 'Failed to save the workflow',
        };
  }
  if (
    !routed ||
    routed.remoteVersion === undefined ||
    input.rawContent === undefined
  )
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      'This workflow can only be installed through its import.',
    );
  // A trusted create is a create even when the install also names its id,
  // as the store's own save reads it.
  const replaces = trustedCreate ? null : (input.id ?? null);
  // Checked as the wire carries it: a key whose value is undefined is not
  // sent, so it must not refuse the install either.
  const manifest =
    routed.packageManifest === undefined
      ? undefined
      : PipelineDefinitionImportPreparedSchema.shape.packageManifest.safeParse(
          asWireJson(routed.packageManifest),
        );
  if (manifest && !manifest.success)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.definitionInvalid',
      `The workflow package could not be installed: ${
        manifest.error.issues[0]?.message ?? 'its manifest is not valid'
      }.`,
    );
  const prepared: PipelineDefinitionImportPrepared = {
    document: {
      name: input.name,
      description: input.description,
      icon: input.icon,
      format: 'yaml',
      text: input.rawContent,
    },
    remoteVersion: routed.remoteVersion,
    installTarget: replaces === null ? (routed.installTarget ?? null) : null,
    ...(replaces !== null && { expectedRevision: input.expectedRevision }),
    ...(replaces === null && trustedCreate && { createId: trustedCreate.id }),
    ...(manifest?.data !== undefined && { packageManifest: manifest.data }),
    ...(input.curatedOrigin && { curatedOrigin: input.curatedOrigin }),
  };
  const params: PipelineDefinitionImportParams = {
    ...routed.params,
    ...(routed.params.nameOverride != null && { nameOverride: input.name }),
    ...(replaces === null ? {} : { definitionId: replaces }),
    prepared,
  };
  const idempotencyKey = params._meta.idempotencyKey;
  const pending =
    typeof routed.owner === 'function' ? await routed.owner() : routed.owner;
  const { definition, receiptStored } = await sendRoutedDefinitionWrite(
    routed.route,
    idempotencyKey,
    (served, options) => served.import(params, options),
    {
      pending,
      delivery: routed.delivery,
      sentAs:
        routed.route.importClientInstanceId ?? routed.route.clientInstanceId,
    },
  );
  routed.receiptStored = receiptStored;
  return {
    success: true,
    data: savedPipelineInfo(definition, input.content),
  };
}

/**
 * Installs a curated or shared definition as a user pipeline through core,
 * which reads and validates the remote itself, and answers with the store's
 * legacy row. Where a daemon owns the definitions, main still reads and
 * prepares the remote, since only main can, and the install's definition
 * write is the routed import ({@link writeInstalledDefinition}); a daemon
 * that can't take a prepared import refuses it, typed, before anything is
 * read or staged. Throws core's typed error for the caller to word.
 */
export async function importRemotePipeline(
  input: RemotePipelineImport,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
): Promise<PipelineInfo> {
  const idempotencyKey = input.idempotencyKey ?? randomUUID();
  const params: PipelineDefinitionImportParams = {
    remoteDefinitionId: input.remoteDefinitionId,
    targetScope: {},
    expectedRemoteVersion: input.expectedRemoteVersion,
    nameOverride: input.nameOverride,
    ...(input.definitionId === undefined
      ? {}
      : { definitionId: input.definitionId }),
    _meta: { idempotencyKey },
  };
  const hasImportReceipt =
    input.idempotencyKey !== undefined || input.draftKey !== undefined;
  const resolvedImportOwner =
    typeof input.owner === 'function'
      ? hasImportReceipt || input.remoteDefinitionId.startsWith('shared:')
        ? (await input.owner())?.owner
        : undefined
      : input.owner?.owner;
  const importBoundary: PipelineImportBoundaryContext | undefined =
    resolvedImportOwner !== undefined || hasImportReceipt
      ? {
          ...(resolvedImportOwner === undefined
            ? {}
            : { owner: resolvedImportOwner }),
          ...(hasImportReceipt
            ? {
                receipt: {
                  callerKey: pipelineDefinitionReplayKey(
                    caller,
                    idempotencyKey,
                  ),
                  createIdempotencyKey: idempotencyKey,
                  requestFingerprint:
                    pipelineDefinitionRequestFingerprint(params),
                  ...(input.draftKey === undefined
                    ? {}
                    : { draftKey: input.draftKey }),
                },
              }
            : {}),
        }
      : undefined;
  const importInProcess = (): Promise<PipelineDefinitionImportResult> => {
    const dispatch = (): Promise<PipelineDefinitionImportResult> =>
      getDesktopCanopyRuntime().instruction(
        'core.pipeline.definition.import',
        params,
        { caller, metadata: { idempotencyKey } },
      );
    return importBoundary
      ? withPipelineImportBoundaryContext(importBoundary, dispatch)
      : dispatch();
  };
  const route =
    (definitionWriteRoute ?? defaultDefinitionWriteRoute)?.() ?? null;
  const routed = route?.serves('import') === true;
  let durable = false;
  const executeImport = async (): Promise<PipelineDefinitionImportResult> => {
    if (route && routed) {
      if (!route.preparedImports)
        throw new PipelineDefinitionSourceError(
          'core.pipeline.sourceUnavailable',
          'The background service cannot install workflows yet.',
        );
      // As main's own import admission does: nothing is sent while main is
      // still recovering the installs an exit interrupted.
      await whenPipelineInstallsRecovered();
      await route.preparedImports();
      const install: RoutedRemoteImport = { route, params, owner: input.owner };
      const result = await routedRemoteImports.run(install, importInProcess);
      durable = install.receiptStored === true;
      return result;
    }
    return importInProcess();
  };
  const { definition } = await (input.definitionId !== undefined
    ? withPipelineScheduleGuard(input.definitionId, executeImport)
    : executeImport());
  if (importBoundary?.committedIntentId !== undefined) {
    // A successful write can have an in-memory receipt only. Keep the
    // journal until its writer confirms the receipt reached disk.
    const receiptStored = routed
      ? durable
      : importBoundary.receipt !== undefined &&
        getDesktopCanopyRuntime().pipelineDefinitionReplays.isReceiptStored(
          'core.pipeline.definition.import',
          importBoundary.receipt.callerKey,
        );
    if (receiptStored) {
      await settleLiveCommittedImportIntent(
        importBoundary.committedIntentId,
      ).catch((error: unknown) => {
        logMainProcessWarn(
          '[pipelines] Deferred committed import receipt finalization failed; retained for recovery',
          error,
        );
      });
    } else {
      logMainProcessWarn(
        '[pipelines] Replay receipt not durable after shared import; retaining version-7 intent for recovery',
        { intentId: importBoundary.committedIntentId },
      );
    }
  }
  return savedPipelineInfo(definition, parsePipelineText(definition.document));
}

/**
 * Recovers pending install-journal intents (including version-7 sealed import
 * receipts) and sealed `pipeline-upsert-intents-v1` save intents before a
 * workflow draft retry evaluates its state (CAN-8244 phase 01h3).
 */
export async function recoverWorkflowSaveBoundaryIntents(): Promise<{
  readonly upsertOutcomes: readonly PipelineUpsertRecoveryOutcome[];
  readonly unresolvedImportCount: number;
}> {
  await recoverInterruptedPipelineInstalls();
  for (const unresolved of listUnresolvedCommittedImportReceipts()) {
    await resumeCommittedImportIntent(unresolved.intentId).catch(
      () => undefined,
    );
  }
  const upsertOutcomes = await recoverPendingPipelineUpsertIntents();
  return {
    upsertOutcomes,
    unresolvedImportCount: listUnresolvedCommittedImportReceipts().length,
  };
}

/** Deletes a user pipeline through core, with the store's effects. */
export async function deleteUserPipeline(
  id: string,
  expectedRevision: number | null,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
): Promise<IPCResultWithOutcome & { revisionRefused?: true }> {
  const idempotencyKey = randomUUID();
  const params: PipelineDefinitionDeleteParams = {
    definitionId: id,
    expectedRevision,
    _meta: { idempotencyKey },
  };
  try {
    await withPipelineScheduleGuard(id, () =>
      sendDefinitionWrite(
        'delete',
        idempotencyKey,
        () =>
          getDesktopCanopyRuntime().instruction(
            'core.pipeline.definition.delete',
            params,
            { caller, metadata: { idempotencyKey } },
          ),
        (route, options) => route.delete(params, options),
      ),
    );
    return { success: true };
  } catch (error) {
    return failedDefinitionWrite(error);
  }
}

/**
 * A write a route says it serves but has no method for. It's refused before
 * anything is sent, so it's a definite refusal, never an unknown outcome.
 */
export function unservedRouteWrite(): CanopyOperationError {
  return pipelineDefinitionError(
    'core.pipeline.sourceUnavailable',
    'This host cannot record share links.',
  );
}

/**
 * Records a user definition's share link through core, replacing the one it
 * had. `remote.sharedAt` must be the share's real update time: an older link
 * than the recorded one is refused, so a late resend can't put it back.
 */
export async function setPipelineDefinitionRemoteLink(
  id: string,
  remote: ShareRemoteMetadata,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
): Promise<IPCResultWithOutcome<PipelineInfo>> {
  const idempotencyKey = randomUUID();
  const params: PipelineDefinitionRemoteSetParams = {
    scope: {},
    source: 'user',
    definitionId: id,
    remote,
    _meta: { idempotencyKey },
  };
  try {
    const { definition } = await sendDefinitionWrite(
      'remoteSet',
      idempotencyKey,
      () =>
        getDesktopCanopyRuntime().instruction(
          'core.pipeline.definition.remote.set',
          params,
          { caller, metadata: { idempotencyKey } },
        ),
      (route, options) => {
        if (!route.remoteSet) throw unservedRouteWrite();
        return route.remoteSet(params, options);
      },
    );
    return {
      success: true,
      data: savedPipelineInfo(
        definition,
        parsePipelineText(definition.document),
      ),
    };
  } catch (error) {
    return failedDefinitionWrite(error);
  }
}

/**
 * Removes the share link from every user definition linked to `remoteId`,
 * through core, and answers how many lost it.
 */
export async function clearPipelineDefinitionRemoteLinks(
  remoteId: string,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
): Promise<IPCResultWithOutcome<number>> {
  const idempotencyKey = randomUUID();
  const params: PipelineDefinitionRemoteClearParams = {
    scope: {},
    source: 'user',
    remoteId,
    _meta: { idempotencyKey },
  };
  try {
    const { cleared } = await sendDefinitionWrite(
      'remoteClear',
      idempotencyKey,
      () =>
        getDesktopCanopyRuntime().instruction(
          'core.pipeline.definition.remote.clear',
          params,
          { caller, metadata: { idempotencyKey } },
        ),
      (route, options) => {
        if (!route.remoteClear) throw unservedRouteWrite();
        return route.remoteClear(params, options);
      },
    );
    return { success: true, data: cleared };
  } catch (error) {
    return failedDefinitionWrite(error);
  }
}

/** Every definition a list names, across its pages. */
/**
 * Runs a read as `caller`, from the agent place main passes for its own
 * agent reads (CAN-6032). Core checks the CAN-4551 owned-workflow rule
 * against that place, never against the read's scope.
 */
function asCaller<Result>(
  caller: CanopyCallerDescriptor,
  agentPlace: AgentPlace | undefined,
  read: () => Promise<Result>,
): Promise<Result> {
  return agentPlace ? withAgentPlace(caller, agentPlace, read) : read();
}

export async function listPipelineDefinitions(
  params: Omit<PipelineDefinitionListParams, 'cursor' | 'limit' | '_meta'>,
  caller: CanopyCallerDescriptor,
  agentPlace?: AgentPlace,
): Promise<{
  items: PipelineDefinitionSummary[];
  unavailableSources: PipelineDefinitionSource[];
}> {
  const items: PipelineDefinitionSummary[] = [];
  let unavailableSources: PipelineDefinitionSource[] = [];
  let cursor: string | undefined;
  do {
    const pageParams = {
      ...params,
      limit: PIPELINE_DEFINITION_LIST_MAX_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    };
    const page = await asCaller(caller, agentPlace, () =>
      getDesktopCanopyRuntime().query(
        'core.pipeline.definition.list',
        pageParams,
        { caller },
      ),
    );
    items.push(...page.items);
    unavailableSources = page.unavailableSources;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { items, unavailableSources };
}

export async function getPipelineDefinition(
  definitionId: string,
  scope: CanopyWorkspaceScope,
  caller: CanopyCallerDescriptor,
  agentPlace?: AgentPlace,
): Promise<PipelineDefinition> {
  return (
    await asCaller(caller, agentPlace, () =>
      getDesktopCanopyRuntime().query(
        'core.pipeline.definition.get',
        { definitionId, scope },
        { caller },
      ),
    )
  ).definition;
}

/**
 * Copies any readable definition through core as a new user pipeline and
 * answers with the store's row for it.
 */
export async function duplicatePipelineDefinition(
  sourceDefinitionId: string,
  options: DuplicatePipelineDefinitionOptions,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
  marker?: RequiredUserPipelineMarker,
): Promise<UserPipelineWriteResult> {
  const copy = (): Promise<UserPipelineWriteResult> =>
    copyPipelineDefinition(sourceDefinitionId, options, caller, marker);
  if (!isSharedBotWorkflowId(sourceDefinitionId)) return copy();
  // CAN-9550: a copy of a workflow held for review would run unreviewed. An
  // Update writes the text under this guard, so none lands in between.
  return withPipelineScheduleGuard(sourceDefinitionId, async () => {
    const { storedReviewHoldRefusal } =
      await import('../automations/workflow-schedules');
    const held = await storedReviewHoldRefusal(sourceDefinitionId);
    return held === undefined ? copy() : { success: false, error: held };
  });
}

interface DuplicatePipelineDefinitionOptions {
  scope?: CanopyWorkspaceScope;
  name?: string;
  /** The source checksum the caller checked; a changed source is refused. */
  expectedChecksum?: string;
  /** Who owns the copy, recorded before a routed copy commits. */
  owner?: PendingDefinitionOwnerSource;
}

async function copyPipelineDefinition(
  sourceDefinitionId: string,
  options: DuplicatePipelineDefinitionOptions,
  caller: CanopyCallerDescriptor,
  marker: RequiredUserPipelineMarker | undefined,
): Promise<UserPipelineWriteResult> {
  const idempotencyKey = randomUUID();
  const params: PipelineDefinitionDuplicateParams = {
    sourceDefinitionId,
    scope: options.scope ?? {},
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.expectedChecksum === undefined
      ? {}
      : { expectedChecksum: options.expectedChecksum }),
    _meta: { idempotencyKey },
  };
  try {
    // The copy's provenance step reuses what its source read presented.
    const { definition } = await withPipelinePresentation(() =>
      sendDefinitionWrite(
        'duplicate',
        idempotencyKey,
        () =>
          getDesktopCanopyRuntime().instruction(
            'core.pipeline.definition.duplicate',
            params,
            { caller, metadata: { idempotencyKey } },
          ),
        (route, callOptions) => route.duplicate(params, callOptions),
        { marker, owner: options.owner },
        {
          isNew: true,
          saved: ({ definition }): PipelineDefinition => definition,
        },
      ),
    );
    return {
      success: true,
      data: savedPipelineInfo(
        definition,
        parsePipelineText(definition.document),
      ),
    };
  } catch (error) {
    return failedDefinitionWrite(error);
  }
}

/**
 * Records through core whether a definition of any source is enabled, and
 * answers with the preferences that write committed.
 */
export async function setPipelineDefinitionEnabled(
  definitionId: string,
  enabled: boolean,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
): Promise<PreferencesData | undefined> {
  const idempotencyKey = randomUUID();
  const params: PipelineDefinitionSetEnabledParams = {
    definitionId,
    enabled,
    _meta: { idempotencyKey },
  };
  return withPipelineEnablementCommit(async () => {
    await sendDefinitionWrite(
      'setEnabled',
      idempotencyKey,
      () =>
        getDesktopCanopyRuntime().instruction(
          'core.pipeline.definition.setEnabled',
          params,
          { caller, metadata: { idempotencyKey } },
        ),
      async (route, options) => {
        const result = await route.setEnabled(params, options);
        // The app recorded the enabled state as the daemon's effect, on its
        // own request; this call answers with what that committed.
        adoptRoutedPipelineEnablement(
          pipelineDefinitionOwnerKey(route.clientInstanceId, idempotencyKey),
        );
        return result;
      },
    );
  });
}

/** What core lists, as the desktop's rows, in core's order. */
export interface DesktopPipelineListing {
  rows: PipelineInfo[];
  /** Optional sources that could not be read; their rows are missing. */
  unavailableSources: PipelineDefinitionSource[];
  /** Why each unavailable source failed, when its read said. */
  sourceFailures: Partial<Record<PipelineDefinitionSource, unknown>>;
}

/**
 * Lists definitions through core and answers with the desktop's legacy
 * rows. Core decides which definitions are listed and in what order; a
 * row's display details come from the store's index or, for catalog,
 * share and project rows, from the source read that listed them.
 */
export async function listDesktopPipelines(
  params: Omit<PipelineDefinitionListParams, 'cursor' | 'limit' | '_meta'>,
  caller: CanopyCallerDescriptor,
  agentPlace?: AgentPlace,
): Promise<DesktopPipelineListing> {
  return withPipelinePresentation(async (presentation) => {
    const listed = await listPipelineDefinitions(params, caller, agentPlace);
    const stored = new Map<string, PipelineInfo>();
    if (
      listed.items.some(
        (item) => item.source === 'bundled' || item.source === 'user',
      )
    )
      for (const row of listStoredPipelines().data ?? [])
        stored.set(`${row.source}\0${row.id}`, row);
    return {
      rows: listed.items.flatMap((item) => {
        const row = listedRow(item, stored, presentation);
        return row ? [row] : [];
      }),
      unavailableSources: listed.unavailableSources,
      sourceFailures: Object.fromEntries(
        listed.unavailableSources.map((source) => [
          source,
          presentation.sourceFailure(source),
        ]),
      ),
    };
  });
}

function listedRow(
  item: PipelineDefinitionSummary,
  stored: ReadonlyMap<string, PipelineInfo>,
  presentation: PipelinePresentation,
): PipelineInfo | undefined {
  if (item.source === 'bundled' || item.source === 'user')
    return stored.get(`${item.source}\0${item.definitionId}`);
  const presented = presentation.pipeline(
    'listed',
    item.source,
    item.definitionId,
  );
  if (presented?.kind === 'info') return presented.info;
  if (presented?.kind === 'shared')
    return buildSharedPipelineInfo({ pipeline: presented.pipeline });
  return undefined;
}

/**
 * Reads one definition through core and answers with the desktop's legacy
 * data: the document core resolved, parsed, with the store's index entry or
 * the source read's catalog, share or project details. Throws core's error.
 */
export async function readDesktopPipeline(
  definitionId: string,
  scope: CanopyWorkspaceScope,
  caller: CanopyCallerDescriptor,
  agentPlace?: AgentPlace,
): Promise<PipelineData> {
  return (
    await readDesktopPipelineSnapshot(definitionId, scope, caller, agentPlace)
  ).data;
}

/**
 * {@link readDesktopPipeline}, with the document core read and authorized,
 * and its checksum.
 */
export function readDesktopPipelineSnapshot(
  definitionId: string,
  scope: CanopyWorkspaceScope,
  caller: CanopyCallerDescriptor,
  agentPlace?: AgentPlace,
): Promise<{ data: PipelineData; checksum: string; document: string }> {
  return withPipelinePresentation(async (presentation) => {
    const definition = await getPipelineDefinition(
      definitionId,
      scope,
      caller,
      agentPlace,
    );
    return {
      data: desktopPipelineData(definition, presentation),
      checksum: definition.checksum,
      document: definition.document,
    };
  });
}

function desktopPipelineData(
  definition: PipelineDefinition,
  presentation: PipelinePresentation,
): PipelineData {
  const { definitionId } = definition;
  const content = parsePipelineText(definition.document);
  if (definition.source === 'bundled' || definition.source === 'user') {
    const entry = getStoredPipelineIndexEntry(definitionId, definition.source);
    if (entry)
      return {
        info: {
          ...entry,
          // The revision is the document's own, never a later save's: a
          // caller sends it back as the write's precondition.
          ...(definition.source === 'user'
            ? {
                revision: definition.revision,
                textChecksum: pipelineDefinitionChecksum(definition.document),
              }
            : {}),
          scopes: entry.scopes ?? definition.executionScopes,
          source: definition.source,
          readonly: definition.source === 'bundled',
        },
        content,
        rawContent: definition.document,
      };
  }
  const presented = presentation.pipeline(
    'read',
    definition.source,
    definitionId,
  );
  if (presented?.kind === 'data') return { ...presented.data, content };
  if (presented?.kind === 'info') return { info: presented.info, content };
  if (presented?.kind === 'shared')
    return {
      info: buildSharedPipelineInfo({
        pipeline: presented.pipeline,
        scopes: definition.executionScopes,
      }),
      content,
    };
  throw pipelineDefinitionError(
    'core.pipeline.sourceUnavailable',
    `Workflow unavailable: ${definitionId}`,
  );
}

/** Whether core found no definition under the id it was asked for. */
export function isPipelineDefinitionNotFound(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.pipeline.definitionNotFound'
  );
}

/**
 * The source's own failure behind a core read error, which legacy callers
 * classify (an account error, an HTTP status), or an error with core's
 * message when core refused the read itself.
 */
export function pipelineSourceFailure(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const cause = error.runtimeCause;
  if (cause instanceof PipelineDefinitionSourceError)
    return cause.sourceCause ?? new Error(cause.message);
  return cause instanceof Error ? cause : new Error(error.payload.message);
}

type DefinitionRevisionWrite = StoredPipelineWriteResult<{
  readonly revision: number;
}>;

/** The document the install journal puts back for a definition. */
export interface InstalledPipelineContent {
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  /** The document's bytes, kept verbatim. */
  readonly rawContent: string;
}

/** The store refusal a routed write's typed error stands for. */
function refusedDefinitionWrite<Value>(
  error: unknown,
): StoredPipelineWriteResult<Value> {
  if (error instanceof CanopyOutcomeUnknownError) throw error;
  const message = pipelineWriteErrorMessage(error);
  const code =
    error instanceof CanopyOperationError || error instanceof CanopyClientError
      ? error.payload.code
      : undefined;
  switch (code) {
    case 'core.pipeline.revisionConflict':
      return { ok: false, reason: 'revision_conflict', message };
    case 'core.pipeline.definitionNotFound':
      return { ok: false, reason: 'not_found', message };
    case 'core.pipeline.definitionReadOnly':
      return { ok: false, reason: 'read_only', message };
    case 'core.pipeline.definitionInvalid':
      return { ok: false, reason: 'invalid', message };
    default:
      return { ok: false, reason: 'io', message };
  }
}

/**
 * One install journal undo or startup recovery write: the store's own call
 * in process, unchanged and uncaught, or a keyed write on the route whose
 * typed refusal is read back as the store's. Its caller applies its own
 * effects, so while the write is out the desktop's effects of it are
 * skipped. `register` says which it is: a journal undo also skips the
 * owner's context check, a recovery write doesn't (CAN-7524).
 */
async function sendJournalUndo<Value>(
  operation: 'upsert' | 'delete',
  definitionId: string,
  idempotencyKey: string,
  inProcess: () => StoredPipelineWriteResult<Value>,
  routed: (
    route: PipelineDefinitionWriteRoute,
    options: DefinitionInstructionOptions,
  ) => Promise<StoredPipelineWriteResult<Value>>,
  register: typeof registerJournalUndoWrite = registerJournalUndoWrite,
  unlistedSha256?: string,
): Promise<StoredPipelineWriteResult<Value>> {
  let local = false;
  const route =
    (definitionWriteRoute ?? defaultDefinitionWriteRoute)?.() ?? null;
  const release = route?.serves(operation)
    ? register(
        pipelineDefinitionOwnerKey(route.clientInstanceId, idempotencyKey),
        { definitionId, op: operation, unlistedSha256 },
      )
    : undefined;
  try {
    const result = await sendDefinitionWrite(
      operation,
      idempotencyKey,
      () => {
        local = true;
        return Promise.resolve(inProcess());
      },
      routed,
    );
    release?.('settled');
    return result;
  } catch (error) {
    release?.(
      error instanceof CanopyOutcomeUnknownError ? 'unknown' : 'settled',
    );
    if (local) throw error;
    return refusedDefinitionWrite<Value>(error);
  }
}

/**
 * Puts back the document an install replaced, at the revision the install
 * wrote, with no desktop effects: the journal applies its own (CAN-7524).
 * In process it is the store's own write; on a route that serves upserts it
 * is a keyed upsert of that existing definition, which a missing copy
 * refuses. An unknown outcome throws, so the journal keeps the record and
 * retries; a retry with the same `idempotencyKey` is answered with what the
 * first committed.
 */
export function restoreInstalledPipelineDefinition(
  definitionId: string,
  content: InstalledPipelineContent,
  expectedRevision: number,
  idempotencyKey: string = randomUUID(),
): Promise<DefinitionRevisionWrite> {
  return restoreDefinition(
    registerJournalUndoWrite,
    definitionId,
    content,
    expectedRevision,
    idempotencyKey,
  );
}

/**
 * Puts back the bytes main's startup recovery found an interrupted save
 * replaced, at the base revision (CAN-7524). As an install journal undo,
 * with no desktop effects; unlike one, the owner's context check runs.
 */
export function restoreRecoveredPipelineDefinition(
  definitionId: string,
  content: InstalledPipelineContent,
  expectedRevision: number,
  idempotencyKey: string,
): Promise<DefinitionRevisionWrite> {
  return restoreDefinition(
    registerRecoveryWrite,
    definitionId,
    content,
    expectedRevision,
    idempotencyKey,
  );
}

async function restoreDefinition(
  register: typeof registerJournalUndoWrite,
  definitionId: string,
  content: InstalledPipelineContent,
  expectedRevision: number,
  idempotencyKey: string,
): Promise<DefinitionRevisionWrite> {
  const params: PipelineDefinitionUpsertParams = {
    definitionId,
    expectedRevision,
    scope: {},
    source: 'user',
    name: content.name,
    description: content.description,
    icon: content.icon,
    format: 'yaml',
    document: content.rawContent,
    _meta: { idempotencyKey },
  };
  return sendJournalUndo(
    'upsert',
    definitionId,
    idempotencyKey,
    () =>
      writeStoredPipeline(
        {
          id: definitionId,
          name: content.name,
          description: content.description,
          icon: content.icon,
          content: parsePipelineText(content.rawContent),
          rawContent: content.rawContent,
        },
        { expectedRevision, requireExisting: true },
      ),
    async (route, options) => {
      const { definition } = await route.upsert(params, options);
      return { ok: true, value: { revision: definition.revision } };
    },
    register,
  );
}

/**
 * Removes a definition an install created, only at the revision recovery
 * read (CAN-7524): the store's own removal in process, or on a route that
 * serves deletes a keyed delete. An unknown outcome throws, so the journal
 * keeps the record and retries; a retry with the same `idempotencyKey` is
 * answered with what the first committed.
 */
export function removeInstalledPipelineDefinition(
  definitionId: string,
  expectedRevision: number,
  idempotencyKey: string = randomUUID(),
): Promise<DefinitionRevisionWrite> {
  const params: PipelineDefinitionDeleteParams = {
    definitionId,
    expectedRevision,
    _meta: { idempotencyKey },
  };
  return sendJournalUndo(
    'delete',
    definitionId,
    idempotencyKey,
    () => removeStoredPipeline(definitionId, { expectedRevision }),
    async (route, options) => {
      await route.delete(params, options);
      return { ok: true, value: { revision: expectedRevision } };
    },
  );
}

/**
 * Removes a created document no index lists, only while its bytes still
 * hash to `contentSha256` (CAN-7524): the store's own guarded removal in
 * process, or on a route that serves deletes a keyed unlisted delete. A
 * refusal or an unknown outcome leaves the journal its record to retry; a
 * retry with the same `idempotencyKey` is answered with what the first
 * committed.
 */
export function removeUnlistedInstalledDefinition(
  definitionId: string,
  contentSha256: string,
  idempotencyKey: string = randomUUID(),
): Promise<StoredPipelineWriteResult<{ readonly removed: boolean }>> {
  return removeUnlistedDefinition(
    registerJournalUndoWrite,
    definitionId,
    contentSha256,
    idempotencyKey,
  );
}

/**
 * Removes the unlisted document main's startup recovery found an
 * interrupted create left (CAN-7524). As an install journal undo, with no
 * desktop effects; unlike one, the owner's context check runs.
 */
export function removeRecoveredUnlistedDefinition(
  definitionId: string,
  contentSha256: string,
  idempotencyKey: string,
): Promise<StoredPipelineWriteResult<{ readonly removed: boolean }>> {
  return removeUnlistedDefinition(
    registerRecoveryWrite,
    definitionId,
    contentSha256,
    idempotencyKey,
  );
}

function removeUnlistedDefinition(
  register: typeof registerJournalUndoWrite,
  definitionId: string,
  contentSha256: string,
  idempotencyKey: string,
): Promise<StoredPipelineWriteResult<{ readonly removed: boolean }>> {
  const params: PipelineDefinitionDeleteParams = {
    definitionId,
    expectedRevision: null,
    unlisted: { contentSha256 },
    _meta: { idempotencyKey },
  };
  return sendJournalUndo(
    'delete',
    definitionId,
    idempotencyKey,
    () => removeUnlistedStoredPipelineDocument(definitionId, contentSha256),
    async (route, options) => {
      const result = await route.delete(params, options);
      return {
        ok: true,
        value: { removed: result.unlistedRemoval?.removed === true },
      };
    },
    register,
    contentSha256,
  );
}
