import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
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
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type PipelineDefinition,
  type PipelineDefinitionDeleteParams,
  type PipelineDefinitionDeleteResult,
  type PipelineDefinitionDuplicateParams,
  type PipelineDefinitionDuplicateResult,
  type PipelineDefinitionImportParams,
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
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
import {
  pendingDefinitionMarkHeldByOther,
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
} from '../pipelines/pipeline-install-intents';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type {
  WorkflowProvenanceAuthor,
  WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { withPipelineEnablementCommit } from '../pipelines/pipeline-enablement-commit';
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
  upsert(
    params: PipelineDefinitionUpsertParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionUpsertResult>;
  delete(
    params: PipelineDefinitionDeleteParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionDeleteResult>;
  duplicate(
    params: PipelineDefinitionDuplicateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionDuplicateResult>;
  setEnabled(
    params: PipelineDefinitionSetEnabledParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionSetEnabledResult>;
  import(
    params: PipelineDefinitionImportParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionImportResult>;
  /** A route that serves `remoteSet` sends it here. */
  remoteSet?(
    params: PipelineDefinitionRemoteSetParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionRemoteSetResult>;
  /** A route that serves `remoteClear` sends it here. */
  remoteClear?(
    params: PipelineDefinitionRemoteClearParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionRemoteClearResult>;
}

let definitionWriteRoute: (() => PipelineDefinitionWriteRoute | null) | null =
  null;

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
    options: CanopyClientInstructionOptions,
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
  const route = definitionWriteRoute?.() ?? null;
  // A marker's write is sent only to a daemon that raises its owner effect
  // before the commit; any other served one is refused below.
  if (
    marker &&
    write &&
    route?.serves(operation) &&
    route.claimsOwnerBeforeCommit?.(operation) === true
  )
    return sendRoutedDefinitionWrite(route, idempotencyKey, routed, {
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
  return sendRoutedDefinitionWrite(route, idempotencyKey, routed, { pending });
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
    options: CanopyClientInstructionOptions,
  ) => Promise<Result>,
  {
    pending,
    marked,
  }: {
    pending: PendingDefinitionOwner | undefined;
    marked?: {
      readonly marker: RequiredUserPipelineMarker;
      readonly write: MarkedDefinitionWrite<Result>;
      readonly previousName: string | undefined;
    };
  },
): Promise<Result> {
  // A routed create's id is the daemon's, so its owner is recorded before
  // the commit from what is registered here (CAN-7507). The caller still
  // records it once the write answers.
  const ownerKey = pipelineDefinitionOwnerKey(
    route.clientInstanceId,
    idempotencyKey,
  );
  const release = pending && registerPendingDefinitionOwner(ownerKey, pending);
  let result: Result;
  try {
    result = await deliverDefinitionWrite(route, idempotencyKey, routed);
  } catch (error) {
    const unknown = error instanceof CanopyOutcomeUnknownError;
    const cleared = settlePendingDefinitionMark(
      ownerKey,
      unknown ? 'unknown' : 'refused',
    );
    if (cleared !== undefined) clearUserPipelineMarkerWritePending(cleared);
    release?.(unknown ? 'unknown' : 'settled');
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
    options: CanopyClientInstructionOptions,
  ) => Promise<Result>,
): Promise<Result> {
  let uncertain = false;
  let inFlight = false;
  return deliverCanopy(
    async ({ signal }) => {
      inFlight = true;
      try {
        return await routed(route, {
          metadata: { idempotencyKey },
          signal,
        });
      } catch (error) {
        if (isUnknownKeyedWriteOutcome(toCanopyClientError(error).payload))
          uncertain = true;
        else if (!signal.aborted) inFlight = false;
        throw error;
      }
    },
    { replay: 'same_idempotency_key' },
  ).catch((error: unknown) => {
    throw uncertain ||
      inFlight ||
      (error instanceof CanopyClientError &&
        isUnknownKeyedWriteOutcome(error.payload))
      ? new CanopyOutcomeUnknownError()
      : error;
  });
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
    error instanceof CanopyOperationError &&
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
          callerKey: pipelineDefinitionReplayKey(caller, idempotencyKey),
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
 * Installs a curated or shared definition as a user pipeline through core,
 * which reads and validates the remote itself, and answers with the store's
 * legacy row. A daemon route that serves imports takes it, keyed like the
 * other writes. Throws core's typed error for the caller to word.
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
  const executeImport = (): Promise<PipelineDefinitionImportResult> =>
    sendDefinitionWrite(
      'import',
      idempotencyKey,
      () => {
        const dispatch = (): Promise<PipelineDefinitionImportResult> =>
          getDesktopCanopyRuntime().instruction(
            'core.pipeline.definition.import',
            params,
            { caller, metadata: { idempotencyKey } },
          );
        return importBoundary
          ? withPipelineImportBoundaryContext(importBoundary, dispatch)
          : dispatch();
      },
      (route, options) => route.import(params, options),
      { owner: input.owner },
    );
  const { definition } = await (input.definitionId !== undefined
    ? withPipelineScheduleGuard(input.definitionId, executeImport)
    : executeImport());
  if (importBoundary?.committedIntentId !== undefined) {
    const receiptStored =
      importBoundary.receipt !== undefined &&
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
function unservedRouteWrite(): CanopyOperationError {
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
      (route, options) => route.setEnabled(params, options),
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
            ? { revision: definition.revision }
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
