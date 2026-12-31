import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS,
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_GRANTS,
  type CanopyWorkspaceScope,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import {
  createCorePipelineDefinitionHandlers,
  type CorePipelineDefinitionHost,
  type PipelineDefinitionReplayStore,
} from './core-pipeline-definitions';
import {
  createPipelineDefinitionService,
  PipelineDefinitionSourceError,
  type PipelineDefinitionOwnerCheck,
  type PipelineDefinitionOwnerCheckAnswer,
  type PipelineDefinitionOwnerEffectsPort,
  type PipelineDefinitionOwnerWrite,
  type PipelineDefinitionService,
  type PipelineDefinitionServiceOptions,
  type PipelineDefinitionCopy,
  type PipelineDefinitionWritePort,
} from './definitions';
import { assertRowWritable } from '../storage-records';
import {
  PIPELINE_PACKAGE_INSTALLS_FILE_NAME,
  readPipelinePackageInstallPresence,
} from './package-installs-read';
import { PipelineHostUnavailableError } from './execution/host-requests';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  refuseOrganizationCopies,
} from './organization-copies';
import type { PipelineOwnerChannel } from './execution/owner-channel';
import {
  withOwnerDefinitionSources,
  withOwnerVisibleGet,
  type DaemonDefinitionVisibilityReader,
} from './daemon-definition-owner-sources';
import {
  isInstalledWorkflowEntry,
  type PipelineLocalMetadataCodec,
  type PipelineLocalMetadataStore,
} from './store/local-metadata';
import {
  createPipelineLocalMetadataService,
  type PipelineLocalMetadataFence,
  type PipelineLocalMetadataService,
} from './daemon-local-metadata-service';
import {
  createDurableReplayFileWriter,
  createPipelineDefinitionReplayStore,
  pipelineDefinitionReplaysPath,
  type PipelineDefinitionReplayFileWriter,
} from './replay-store';

export interface DaemonPipelineDefinitionWriter {
  readonly writer: 'daemon';
  readonly ownership: readonly StorageOwnershipRow[];
  readonly platform: StorageHostPlatform;
}

export interface DaemonPipelineDefinitionSources {
  readonly ports: PipelineDefinitionServiceOptions['ports'];
  readonly writer: NonNullable<PipelineDefinitionServiceOptions['writer']>;
  readonly normalizeOptions?: PipelineDefinitionServiceOptions['normalizeOptions'];
  readonly dataRoot: string;
  readonly localMetadataFence?: PipelineLocalMetadataFence;
}

export type DaemonPipelineDefinitionSourcesLoader = (
  writer: DaemonPipelineDefinitionWriter,
) => Promise<DaemonPipelineDefinitionSources>;

export interface DaemonPipelineDefinitionHostOptions {
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly platform: StorageHostPlatform;
  readonly sources: DaemonPipelineDefinitionSourcesLoader;
  readonly disabledDefinitionIds?: () => Promise<ReadonlySet<string>>;
  readonly flushDirectory: (directoryPath: string) => Promise<unknown>;
  readonly writeReplays?: PipelineDefinitionReplayFileWriter;
  readonly localMetadata?: PipelineLocalMetadataStore<Record<string, unknown>>;
  readonly localMetadataCodec?: PipelineLocalMetadataCodec<
    Record<string, unknown>
  >;
  readonly owner?: PipelineOwnerChannel;
  readonly visibility?: DaemonDefinitionVisibilityReader;
  readonly readPackageInstalls?: typeof readPipelinePackageInstallPresence;
}

export function createDaemonDefinitionReceipts(
  options: Pick<
    DaemonPipelineDefinitionHostOptions,
    'dataRoot' | 'flushDirectory' | 'writeReplays'
  >,
): PipelineDefinitionReplayStore {
  return createPipelineDefinitionReplayStore({
    filePath: () => pipelineDefinitionReplaysPath(options.dataRoot),
    write:
      options.writeReplays ??
      createDurableReplayFileWriter(options.flushDirectory),
    assertWritable: () =>
      assertRowWritable(
        options.dataRoot,
        'pipeline_definition_replays',
        'daemon',
      ),
  });
}

export const DAEMON_ORGANIZATION_COPY_REFUSAL =
  'This workflow came from an organization. Change it in the app.';

export const DAEMON_INSTALL_STATE_UNREADABLE =
  "This workflow's install state couldn't be read, so the change was refused. Open the desktop app and try again.";

export const PIPELINE_DEFINITIONS_OWNER_SCOPE = 'core:pipeline-definitions';
export const PIPELINE_DEFINITION_PRECHECK_DEADLINE_MS = 10_000;
export const PIPELINE_DEFINITION_EFFECTS_DEADLINE_MS = 30_000;
const PIPELINE_DEFINITION_OWNER_KEY_REVISION = 2;
const PIPELINE_DEFINITION_KEYED_PRECHECK_REVISION = 2;
const PIPELINE_DEFINITION_COPY_PIN_PRECHECK_REVISION = 3;
const PIPELINE_DEFINITION_COPY_PIN_EFFECTS_REVISION = 4;
const PIPELINE_DEFINITION_REMOTE_LINK_PRECHECK_REVISION = 3;

function ownerNotAsked(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.pipeline.ownerUnavailable',
      message:
        'The app is not answering for workflow changes, so nothing was changed.',
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
}

function ownerUnavailable(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.pipeline.sourceUnavailable',
      message: 'The app did not answer for this workflow change.',
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
}

type DefinitionOwnerRequest = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.definition.precheck' | 'owner.definition.effects' }
>;

export function createDaemonDefinitionOwnerEffects(
  channel: Pick<PipelineOwnerChannel, 'broker'> &
    Partial<Pick<PipelineOwnerChannel, 'ownerWriterClients'>>,
): PipelineDefinitionOwnerEffectsPort {
  const raise = async (
    request: DefinitionOwnerRequest,
    requestId: string,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<WorkerPipelineOwnerResult> => {
    let settlement: Awaited<
      ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
    >;
    try {
      settlement = await channel.broker.raiseOwner(
        {
          requestId,
          executionId: PIPELINE_DEFINITIONS_OWNER_SCOPE,
          jobId: '_run',
          stepId: '_run',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
          request,
        },
        AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]),
      );
    } catch (error) {
      if (error instanceof PipelineHostUnavailableError)
        throw ownerNotAsked(error);
      throw ownerUnavailable(error);
    }
    if (settlement.result.status !== 'owner')
      throw ownerUnavailable(settlement.result);
    return settlement.result.value;
  };
  const idOf = (
    write: Pick<PipelineDefinitionOwnerWrite, 'definitionId' | 'replayKey'> & {
      readonly op: string;
    },
    phase: string,
  ): string =>
    createHash('sha256')
      .update(
        [
          'pipeline-definition-owner',
          write.op,
          write.definitionId ?? '',
          write.replayKey ?? randomUUID(),
          phase,
        ].join('\0'),
      )
      .digest('hex');
  const raiseEffects = (
    write: PipelineDefinitionOwnerWrite & { readonly definitionId: string },
    phase: 'beforeCommit' | 'afterCommit' | 'finish' | 'rollback',
    signal: AbortSignal,
  ): Promise<WorkerPipelineOwnerResult> =>
    raise(
      {
        action: 'owner.definition.effects',
        op: write.op,
        phase,
        definitionId: write.definitionId,
        ...(write.op === 'duplicate' && write.origin
          ? { origin: write.origin }
          : {}),
        ...(write.ownerKey !== undefined && { ownerKey: write.ownerKey }),
        ...(write.ownerRequired === true &&
          write.ownerKey !== undefined && { ownerRequired: true }),
        ...(write.op === 'setEnabled' &&
          write.enabled !== undefined && { enabled: write.enabled }),
      },
      idOf(write, phase),
      PIPELINE_DEFINITION_EFFECTS_DEADLINE_MS,
      signal,
    );
  return {
    async precheck(
      write: PipelineDefinitionOwnerCheck,
      scope: CanopyWorkspaceScope,
      signal: AbortSignal,
    ): Promise<PipelineDefinitionOwnerCheckAnswer> {
      if (
        write.op === 'duplicate' &&
        write.origin?.source === 'project' &&
        scope.repoId !== undefined &&
        scope.repoId !== WORKSPACE_ROOT_REPO_ID
      )
        throw new PipelineDefinitionSourceError(
          'core.pipeline.sourceUnavailable',
          "A workflow from a workspace's member repository can't be copied here yet.",
        );
      const value = await raise(
        {
          action: 'owner.definition.precheck',
          op: write.op,
          definitionId: write.op === 'duplicate' ? null : write.definitionId,
          ...(write.origin && { origin: write.origin }),
          scope: {
            ...(scope.workspaceId !== undefined && {
              workspaceId: scope.workspaceId,
            }),
            ...(scope.worktreeId !== undefined && {
              worktreeId: scope.worktreeId,
            }),
          },
          ...(write.ownerKey !== undefined && { ownerKey: write.ownerKey }),
          ...(write.remoteId !== undefined && { remoteId: write.remoteId }),
        },
        idOf(write, 'precheck'),
        PIPELINE_DEFINITION_PRECHECK_DEADLINE_MS,
        signal,
      );
      if (value.kind !== 'definition.precheck') throw ownerUnavailable(value);
      if (!value.answer.allowed)
        throw new PipelineDefinitionSourceError(
          value.answer.code === 'contextMismatch'
            ? 'core.pipeline.contextMismatch'
            : value.answer.code === 'packageMismatch'
              ? 'core.pipeline.sourceUnavailable'
              : 'core.pipeline.definitionNotFound',
          value.answer.message,
        );
      return {
        ...(value.answer.unlistedSha256 && {
          unlistedSha256: value.answer.unlistedSha256,
        }),
        ...(value.answer.source && { source: value.answer.source }),
        ...(value.answer.pinned && { pinned: value.answer.pinned }),
      };
    },
    async effects(write, phase, signal): Promise<void> {
      await raiseEffects(write, phase, signal);
    },
    servesCopyPins: (): boolean =>
      channel.broker.servesOwner(
        'owner.definition.precheck',
        PIPELINE_DEFINITION_COPY_PIN_PRECHECK_REVISION,
      ) &&
      channel.broker.servesOwner(
        'owner.definition.effects',
        PIPELINE_DEFINITION_COPY_PIN_EFFECTS_REVISION,
      ),
    servesRemoteLinkPrecheck: (): boolean =>
      channel.broker.servesOwner(
        'owner.definition.precheck',
        PIPELINE_DEFINITION_REMOTE_LINK_PRECHECK_REVISION,
      ),
    async finishCopy(write, signal) {
      const value = await raiseEffects(write, 'finish', signal);
      if (value.kind !== 'definition.effects') throw ownerUnavailable(value);
      return value.pinned ? { pinned: value.pinned } : {};
    },
    async rollbackCopy(write, signal): Promise<void> {
      await raiseEffects(write, 'rollback', signal);
    },
    servesOwnerKeys: (): boolean =>
      channel.broker.servesOwner(
        'owner.definition.effects',
        PIPELINE_DEFINITION_OWNER_KEY_REVISION,
      ),
    servesKeyedPrecheck: (): boolean =>
      channel.broker.servesOwner(
        'owner.definition.precheck',
        PIPELINE_DEFINITION_KEYED_PRECHECK_REVISION,
      ),
    marksWritesFrom: (clientInstanceId): boolean => {
      const declared = channel.ownerWriterClients?.();
      return declared === undefined || declared.includes(clientInstanceId);
    },
    isOwnWriter: (clientInstanceId): boolean =>
      channel.ownerWriterClients?.()?.includes(clientInstanceId) === true,
    async reconcile(signal): Promise<void> {
      await raise(
        {
          action: 'owner.definition.effects',
          op: 'reconcile',
          phase: 'reconcile',
          definitionId: null,
        },
        `pipeline-definition-reconcile-${randomUUID()}`,
        PIPELINE_DEFINITION_EFFECTS_DEADLINE_MS,
        signal,
      );
    },
  };
}

function notOwned(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.pipeline.sourceUnavailable',
      message: 'This daemon does not own workflow definitions.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function otherRoot(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.pipeline.sourceUnavailable',
    message:
      "The workflow store serves another data directory than the daemon's.",
    retry: { kind: 'never' },
  });
}

function copyNotMarked(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.pipeline.sourceUnavailable',
    message:
      "This workflow's install state couldn't be read or saved, so it wasn't copied. Try again.",
    retry: { kind: 'same_idempotency_key' },
  });
}

function copiesInstalledWorkflow(
  localMetadata: PipelineLocalMetadataStore<Record<string, unknown>>,
  origin: PipelineDefinitionCopy['origin'],
): boolean {
  if (origin.source === 'shared' || origin.source === 'curated') return true;
  if (origin.source !== 'user') return false;
  const file = localMetadata.read();
  if (file.unreadable) throw copyNotMarked();
  return isInstalledWorkflowEntry(
    file.entries[localMetadata.userPipelineKey(origin.definitionId)],
  );
}

export interface DaemonDefinitionSidecarOptions {
  readonly localMetadata: PipelineLocalMetadataStore<Record<string, unknown>>;
  readonly fence: PipelineLocalMetadataFence;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly platform: StorageHostPlatform;
}

export function createDaemonDefinitionSidecarWriter(
  writer: PipelineDefinitionWritePort,
  options: DaemonDefinitionSidecarOptions,
): PipelineDefinitionWritePort {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const assertSidecarOwner = (): void => {
    try {
      assertStorageWriteAllowed(
        'pipeline_definitions',
        'daemon',
        ownership,
        options.platform,
      );
      assertStorageWriteAllowed(
        'pipeline_local_metadata',
        'daemon',
        ownership,
        options.platform,
      );
    } catch (error) {
      throw notOwned(error);
    }
  };
  const removeUnlisted = writer.removeUnlisted?.bind(writer);
  return {
    upsert: (write, context) => writer.upsert(write, context),
    copy: async (copy, context) => {
      const copied = await options.fence(
        copy.definitionId,
        undefined,
        async () => {
          if (copiesInstalledWorkflow(options.localMetadata, copy.origin)) {
            assertSidecarOwner();
            const marked = options.localMetadata.updateUserPipelineReported(
              copy.definitionId,
              (entry) => ({ ...entry, installedCopy: true }),
            );
            if (marked !== 'written') throw copyNotMarked();
          }
          return writer.copy(copy, context);
        },
      );
      if (typeof copied === 'string') throw copyNotMarked();
      return copied;
    },
    revision: (definitionId) => writer.revision(definitionId),
    ...(removeUnlisted ? { removeUnlisted } : {}),
    delete: async (definitionId, expectedRevision, context) => {
      assertSidecarOwner();
      const revision = await writer.delete(
        definitionId,
        expectedRevision,
        context,
      );
      const removed = options.fence(definitionId, undefined, () =>
        options.localMetadata.deleteUserPipeline(definitionId),
      );
      if (typeof removed === 'string')
        process.stderr.write(
          `[pipeline-local-metadata] A deleted workflow's metadata was kept: ${removed}.\n`,
        );
      return revision;
    },
    setRemoteLink: writer.setRemoteLink?.bind(writer),
    clearRemoteLinks: writer.clearRemoteLinks?.bind(writer),
    remoteLinks: writer.remoteLinks?.bind(writer),
    remoteLinkedDefinitions: writer.remoteLinkedDefinitions?.bind(writer),
  };
}

export function createDaemonPipelineDefinitionHost(
  options: DaemonPipelineDefinitionHostOptions,
): CorePipelineDefinitionHost {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const assertOwner = (): void => {
    try {
      assertStorageWriteAllowed(
        'pipeline_definitions',
        'daemon',
        ownership,
        options.platform,
      );
    } catch (error) {
      throw notOwned(error);
    }
  };
  const assertReplayOwner = (): void => {
    assertOwner();
    try {
      assertStorageWriteAllowed(
        'pipeline_definition_replays',
        'daemon',
        ownership,
        options.platform,
      );
    } catch (error) {
      throw notOwned(error);
    }
  };
  let service: Promise<PipelineDefinitionService> | undefined;
  let metadata: PipelineLocalMetadataService | undefined;
  const ownerEffects =
    options.owner && createDaemonDefinitionOwnerEffects(options.owner);
  const receipts = createDaemonDefinitionReceipts(options);
  const replays: PipelineDefinitionReplayStore = {
    load: () =>
      Promise.resolve()
        .then(assertReplayOwner)
        .then(() => receipts.load()),
    save: (ledger) =>
      Promise.resolve()
        .then(assertReplayOwner)
        .then(() => receipts.save(ledger)),
  };
  const host: CorePipelineDefinitionHost = {
    authorityId: options.authorityId,
    replays,
    load: (): Promise<PipelineDefinitionService> =>
      Promise.resolve().then(() => {
        assertOwner();
        service ??= options
          .sources({ writer: 'daemon', ownership, platform: options.platform })
          .then((sources) => {
            if (sources.dataRoot !== options.dataRoot) throw otherRoot();
            if (sources.ports.some((port) => port.sources.includes('project')))
              try {
                assertStorageWriteAllowed(
                  'pipeline_project_share_links',
                  'daemon',
                  ownership,
                  options.platform,
                );
              } catch (error) {
                throw notOwned(error);
              }
            if (
              options.localMetadata &&
              options.localMetadataCodec &&
              sources.localMetadataFence
            )
              metadata = createPipelineLocalMetadataService({
                store: options.localMetadata,
                codec: options.localMetadataCodec,
                fence: sources.localMetadataFence,
              });
            const writer = options.localMetadata
              ? createDaemonDefinitionSidecarWriter(sources.writer, {
                  localMetadata: options.localMetadata,
                  fence:
                    sources.localMetadataFence ??
                    ((): 'unreadable' => 'unreadable'),
                  ownership,
                  platform: options.platform,
                })
              : sources.writer;
            const ports = options.owner
              ? withOwnerDefinitionSources(
                  sources.ports,
                  options.owner,
                  options.visibility,
                )
              : sources.ports;
            const composed = createPipelineDefinitionService({
              ports,
              disabledDefinitionIds: options.disabledDefinitionIds,
              writer: refuseOrganizationCopies(writer, {
                receiptsFile: () =>
                  join(options.dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME),
                refusal: DAEMON_ORGANIZATION_COPY_REFUSAL,
                unreadable: DAEMON_INSTALL_STATE_UNREADABLE,
              }),
              ...(sources.normalizeOptions && {
                normalizeOptions: sources.normalizeOptions,
              }),
              ...(ownerEffects && { ownerEffects }),
              packageInstalls: (definitionId) =>
                (
                  options.readPackageInstalls ??
                  readPipelinePackageInstallPresence
                )(
                  join(options.dataRoot, PIPELINE_PACKAGE_INSTALLS_FILE_NAME),
                  definitionId,
                ),
            });
            return options.owner
              ? withOwnerVisibleGet(composed, options.owner)
              : composed;
          })
          .catch((error: unknown) => {
            service = undefined;
            throw error;
          });
        return service;
      }),
    localMetadata: async () => {
      await host.load();
      try {
        assertStorageWriteAllowed(
          'pipeline_local_metadata',
          'daemon',
          ownership,
          options.platform,
        );
      } catch (error) {
        throw notOwned(error);
      }
      if (!metadata)
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.pipeline.sourceUnavailable',
          message: 'This daemon does not keep workflow metadata.',
          retry: { kind: 'never' },
        });
      return metadata;
    },
  };
  const reconcileOnAttach = (): void => {
    host
      .load()
      .then((loaded) =>
        loaded.reconcileOwnerEffects(new AbortController().signal),
      )
      .catch(() => undefined);
  };
  options.owner?.onOwnerChange((subscribed) => {
    if (subscribed) reconcileOnAttach();
  });
  options.owner?.onOwnerEpochEnd((replaced) => {
    if (replaced) reconcileOnAttach();
  });
  return host;
}

export const CORE_PIPELINE_DEFINITION_CALLER_GRANTS = [
  PIPELINE_GRANTS.read,
  PIPELINE_GRANTS.write,
] as const;

const I = PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS;

export const DAEMON_PIPELINE_DEFINITION_DEFINITIONS = {
  queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  instructions: {
    'core.pipeline.definition.import': I['core.pipeline.definition.import'],
    'core.pipeline.definition.receipt.unpin':
      I['core.pipeline.definition.receipt.unpin'],
    'core.pipeline.definition.receipt.recordRecovered':
      I['core.pipeline.definition.receipt.recordRecovered'],
    'core.pipeline.definition.metadata.update':
      I['core.pipeline.definition.metadata.update'],
    'core.pipeline.definition.upsert': I['core.pipeline.definition.upsert'],
    'core.pipeline.definition.delete': I['core.pipeline.definition.delete'],
    'core.pipeline.definition.duplicate':
      I['core.pipeline.definition.duplicate'],
    'core.pipeline.definition.setEnabled':
      I['core.pipeline.definition.setEnabled'],
    'core.pipeline.definition.remote.set':
      I['core.pipeline.definition.remote.set'],
    'core.pipeline.definition.remote.clear':
      I['core.pipeline.definition.remote.clear'],
  },
};

export const CORE_PIPELINE_DEFINITION_OPERATIONS: readonly string[] = [
  ...Object.keys(DAEMON_PIPELINE_DEFINITION_DEFINITIONS.queries),
  ...Object.keys(DAEMON_PIPELINE_DEFINITION_DEFINITIONS.instructions),
];

export function createCorePipelineDefinitionModule(
  host: CorePipelineDefinitionHost,
): RuntimeModule {
  const handlers = createCorePipelineDefinitionHandlers(host);
  const served = handlers.instructions;
  return defineRuntimeModule({
    name: 'core.pipeline.definition',
    plane: 'core',
    definitions: { ...DAEMON_PIPELINE_DEFINITION_DEFINITIONS, streams: {} },
    handlers: {
      queries: handlers.queries,
      instructions: {
        'core.pipeline.definition.import':
          served['core.pipeline.definition.import'],
        'core.pipeline.definition.receipt.unpin':
          served['core.pipeline.definition.receipt.unpin'],
        'core.pipeline.definition.receipt.recordRecovered':
          served['core.pipeline.definition.receipt.recordRecovered'],
        'core.pipeline.definition.metadata.update':
          served['core.pipeline.definition.metadata.update'],
        'core.pipeline.definition.upsert':
          served['core.pipeline.definition.upsert'],
        'core.pipeline.definition.delete':
          served['core.pipeline.definition.delete'],
        'core.pipeline.definition.duplicate':
          served['core.pipeline.definition.duplicate'],
        'core.pipeline.definition.setEnabled':
          served['core.pipeline.definition.setEnabled'],
        'core.pipeline.definition.remote.set':
          served['core.pipeline.definition.remote.set'],
        'core.pipeline.definition.remote.clear':
          served['core.pipeline.definition.remote.clear'],
      },
      streams: {},
    },
    schemaRevisions: CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS,
  });
}
