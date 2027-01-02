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
import type {
  saveStoredPipeline,
  StoredPipelineWriteResult,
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
import {
  withPipelineImportBoundaryContext,
  type PipelineImportBoundaryContext,
} from '../pipelines/core-pipeline-definition-sources';
import {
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
import { isSharedBotWorkflowId } from '@canopy/core-runtime/node/bots/share/review-hold';
import { withAgentPlace, type AgentPlace } from './agent-place';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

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

export const PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER: CanopyCallerDescriptor =
  {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main-portal',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'portal',
    grants: [PIPELINE_GRANTS.read],
  };

export const PIPELINE_DEFINITION_AGENT_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-agent-actions',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'mcp',
  grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
};

export type PendingDefinitionOwnerSource =
  | PendingDefinitionOwner
  | (() => Promise<PendingDefinitionOwner | undefined>);

export type PipelineDefinitionWriteOperation =
  | 'upsert'
  | 'delete'
  | 'duplicate'
  | 'setEnabled'
  | 'import'
  | 'remoteSet'
  | 'remoteClear';

export const DAEMON_DEFINITION_CAPABLE_WAIT_MS = 35_000;

const DAEMON_CANNOT_WRITE_DEFINITIONS =
  'The background service cannot change workflows yet.';

export interface DefinitionInstructionOptions extends CanopyClientInstructionOptions {
  readonly markDispatched?: () => void;
  readonly assertCanSend?: () => void;
}

export interface PipelineDefinitionWriteRoute {
  serves(operation: PipelineDefinitionWriteOperation): boolean;
  claimsOwnerBeforeCommit?(
    operation: PipelineDefinitionWriteOperation,
  ): boolean;
  readonly clientInstanceId: string;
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
  preparedImports?(signal?: AbortSignal): Promise<void>;
  remoteSet?(
    params: PipelineDefinitionRemoteSetParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionRemoteSetResult>;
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

interface MarkedDefinitionWrite<Result> {
  readonly isNew: boolean;
  readonly definitionId?: string;
  readonly saved: (result: Result) => PipelineDefinition;
}

export function desktopDefinitionReplayKey(
  operation: PipelineDefinitionWriteOperation,
  idempotencyKey: string,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
): string {
  const route =
    (definitionWriteRoute ?? defaultDefinitionWriteRoute)?.() ?? null;
  if (!route?.serves(operation))
    return pipelineDefinitionReplayKey(caller, idempotencyKey);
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

export function setDefaultPipelineDefinitionRouteProvider(
  provider: (() => PipelineDefinitionWriteRoute | null) | null,
): void {
  defaultDefinitionWriteRoute = provider;
}

export function setPipelineDefinitionRouteProvider(
  provider: () => PipelineDefinitionWriteRoute | null,
): void {
  if (definitionWriteRoute === provider) return;
  if (definitionWriteRoute !== null)
    throw new Error('The pipeline definition route provider is already set.');
  definitionWriteRoute = provider;
}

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
  if (marker)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      'The workflow’s author could not be recorded by its writer.',
      { reason: 'finalization_failed' },
    );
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
      DAEMON_CANNOT_WRITE_DEFINITIONS,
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

function routeImplements(
  route: PipelineDefinitionWriteRoute,
  operation: PipelineDefinitionWriteOperation,
): boolean {
  if (operation === 'remoteSet') return route.remoteSet !== undefined;
  if (operation === 'remoteClear') return route.remoteClear !== undefined;
  return true;
}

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
    sentAs?: string;
    delivery?: DefinitionInstructionOptions;
  },
): Promise<Result> {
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
  const boundBefore: Promise<boolean> =
    retirement === undefined
      ? Promise.resolve(false)
      : hasBoundPipelineRetirement(getDataDir(), retirement).catch(() => true);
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
    const cleared = settlePendingDefinitionMark(
      ownerKey,
      'superseded',
      saved.definitionId,
    );
    if (cleared !== undefined) clearUserPipelineMarkerWritePending(cleared);
  } else {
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
        if (isOwnerEffectsFailure(failure)) {
          uncertain = false;
          inFlight = false;
          throw error;
        }
        mayHaveSent = true;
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

function isDefinitionNotSent(error: unknown): boolean {
  return (
    ((typeof error === 'object' && error !== null) ||
      typeof error === 'function') &&
    Reflect.get(error, Symbol.for('canopy.definition.notSent')) === true
  );
}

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
  id?: string;
  createId?: string;
  expectedRevision?: number;
  name: string;
  description: string;
  icon: string;
  content: Pipeline;
  rawContent?: string;
  enabled?: boolean;
  owner?: PendingDefinitionOwnerSource;
  idempotencyKey?: string;
}

export function pipelineWriteErrorMessage(error: unknown): string {
  if (error instanceof CanopyOperationError) return error.payload.message;
  return error instanceof Error ? error.message : String(error);
}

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
    await service
      .endCreditsHoldsForPipeline(pipelineId)
      .catch((error: unknown) =>
        logMainProcessWarn(
          "[pipelines] A saved workflow's credits holds didn't end; retrying on the next due pass",
          error,
        ),
      );
    await service.republish();
  } catch {}
}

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
  const executeUpsert = (): Promise<PipelineDefinitionUpsertResult> =>
    sendDefinitionWrite(
      'upsert',
      idempotencyKey,
      () =>
        getDesktopCanopyRuntime().instruction(
          'core.pipeline.definition.upsert',
          params,
          { caller, metadata: { idempotencyKey } },
        ),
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
    void republishPipelineSchedules(definition.definitionId);
    return {
      success: true,
      data: savedPipelineInfo(definition, write.content),
    };
  } catch (error) {
    return failedDefinitionWrite(error);
  }
}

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
  remoteDefinitionId: string;
  expectedRemoteVersion: string | null;
  nameOverride: string | null;
  definitionId?: string;
  owner?: PendingDefinitionOwnerSource;
  idempotencyKey?: string;
  draftKey?: string;
}

export async function writeInstalledDefinition(
  input: Parameters<typeof saveStoredPipeline>[0] & {
    expectedRevision?: number;
  },
  trustedCreate?: { id: string },
): Promise<ReturnType<typeof saveStoredPipeline>> {
  const route =
    (definitionWriteRoute ?? defaultDefinitionWriteRoute)?.() ?? null;
  if (!route?.serves('import'))
    return { success: false, error: DAEMON_CANNOT_WRITE_DEFINITIONS };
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
  const replaces = trustedCreate ? null : (input.id ?? null);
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
  const readAndInstall = (): Promise<PipelineDefinitionImportResult> => {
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
  const executeImport = async (): Promise<{
    readonly definition: PipelineDefinition;
    readonly receiptStored: boolean;
  }> => {
    if (!route?.serves('import') || !route.preparedImports)
      throw new PipelineDefinitionSourceError(
        'core.pipeline.sourceUnavailable',
        'The background service cannot install workflows yet.',
      );
    await whenPipelineInstallsRecovered();
    await route.preparedImports();
    const install: RoutedRemoteImport = { route, params, owner: input.owner };
    const { definition } = await routedRemoteImports.run(
      install,
      readAndInstall,
    );
    return { definition, receiptStored: install.receiptStored === true };
  };
  const { definition, receiptStored } = await (input.definitionId !== undefined
    ? withPipelineScheduleGuard(input.definitionId, executeImport)
    : executeImport());
  if (importBoundary?.committedIntentId !== undefined) {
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

export async function deleteUserPipeline(
  id: string,
  expectedRevision: number | null,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
  assertCanRemove?: () => void,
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
        async () => {
          assertCanRemove?.();
          return getDesktopCanopyRuntime().instruction(
            'core.pipeline.definition.delete',
            params,
            { caller, metadata: { idempotencyKey } },
          );
        },
        (route, options) =>
          route.delete(params, {
            ...options,
            ...(assertCanRemove && { assertCanSend: assertCanRemove }),
          }),
      ),
    );
    return { success: true };
  } catch (error) {
    return failedDefinitionWrite(error);
  }
}

export function unservedRouteWrite(): CanopyOperationError {
  return pipelineDefinitionError(
    'core.pipeline.sourceUnavailable',
    'This host cannot record share links.',
  );
}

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

export async function duplicatePipelineDefinition(
  sourceDefinitionId: string,
  options: DuplicatePipelineDefinitionOptions,
  caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,
  marker?: RequiredUserPipelineMarker,
): Promise<UserPipelineWriteResult> {
  const copy = (): Promise<UserPipelineWriteResult> =>
    copyPipelineDefinition(sourceDefinitionId, options, caller, marker);
  if (!isSharedBotWorkflowId(sourceDefinitionId)) return copy();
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
  expectedChecksum?: string;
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
        adoptRoutedPipelineEnablement(
          pipelineDefinitionOwnerKey(route.clientInstanceId, idempotencyKey),
        );
        return result;
      },
    );
  });
}

export interface DesktopPipelineListing {
  rows: PipelineInfo[];
  unavailableSources: PipelineDefinitionSource[];
  sourceFailures: Partial<Record<PipelineDefinitionSource, unknown>>;
}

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

export function isPipelineDefinitionNotFound(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.pipeline.definitionNotFound'
  );
}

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

export interface InstalledPipelineContent {
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly rawContent: string;
}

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

async function sendJournalUndo<Value>(
  operation: 'upsert' | 'delete',
  definitionId: string,
  idempotencyKey: string,
  routed: (
    route: PipelineDefinitionWriteRoute,
    options: DefinitionInstructionOptions,
  ) => Promise<StoredPipelineWriteResult<Value>>,
  register: typeof registerJournalUndoWrite = registerJournalUndoWrite,
  unlistedSha256?: string,
): Promise<StoredPipelineWriteResult<Value>> {
  const route =
    (definitionWriteRoute ?? defaultDefinitionWriteRoute)?.() ?? null;
  if (!route?.serves(operation))
    return {
      ok: false,
      reason: 'io',
      message: DAEMON_CANNOT_WRITE_DEFINITIONS,
    };
  const release = register(
    pipelineDefinitionOwnerKey(route.clientInstanceId, idempotencyKey),
    { definitionId, op: operation, unlistedSha256 },
  );
  try {
    const result = await sendRoutedDefinitionWrite(
      route,
      idempotencyKey,
      routed,
      { operation, pending: undefined },
    );
    release('settled');
    return result;
  } catch (error) {
    release(error instanceof CanopyOutcomeUnknownError ? 'unknown' : 'settled');
    return refusedDefinitionWrite<Value>(error);
  }
}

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
    async (route, options) => {
      const { definition } = await route.upsert(params, options);
      return { ok: true, value: { revision: definition.revision } };
    },
    register,
  );
}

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
    async (route, options) => {
      await route.delete(params, options);
      return { ok: true, value: { revision: expectedRevision } };
    },
  );
}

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
