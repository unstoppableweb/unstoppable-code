import type {
  CollectionEntryAnalysisRequest,
  CollectionEntryCommit,
  CollectionEntryCommitRefusal,
  CollectionEntryCorruptRemoval,
  CollectionEntryManagement,
  CollectionEntryRead,
  CollectionEntryRemoval,
  CollectionEntryWrite,
  CollectionEntryInstall,
  CollectionEntryInstallParts,
  CollectionEntryInstallRefusal,
  CollectionImportReadinessRead,
  CollectionImportReadinessRefusal,
  CoreCollectionEntryHost,
  StoredCollectionEntry,
} from '@canopy/core-runtime/node/catalog';
import {
  projected,
  storedEntry,
  withStoredOwners,
} from '@canopy/core-runtime/node/catalog';
import { setImmediate } from 'node:timers/promises';
import {
  CatalogCollectionRevisionSchema,
  type CatalogCollectionAnalysis,
} from '@canopy/protocol/canopy-core';
import { serializeSharedCollectionForHash } from '@canopy/protocol/collections';
import {
  countCapabilityPackageDistinctFiles,
  isDismissibleInvocationToken,
  type PipelinePackageAnalysisSummary,
  type PipelinePackageEnvironmentRequirement,
  type PipelinePackageRef,
} from '@canopy/protocol/pipelines';
import type { ShareFailureKind } from '@canopy/protocol/sharing';
import { PipelinePackageInvalidError } from '@canopy/execution-engine/node/pipelines/package-contract';
import type {
  PipelinePackageRequirementProbe,
  probePipelinePackageRequirement,
} from '../pipelines/pipeline-package-service';
import {
  beginSubjectPackageAnalysis,
  type SubjectPackageAnalysisInput,
} from '../pipelines/subject-package-analysis';
import type { CanopyCloudCredentialContext } from '../canopy-cloud/client';
import type {
  CollectionConfig,
  InstallCollectionCapabilityPackageRequest,
  InstallCollectionCapabilityPackageResult,
} from '@canopy/desktop-shared/types/collections';
import type { CollectionInstallGuard } from '../collections/collection-handlers';
import type {
  CollectionSaveGuard,
  CollectionStoredBytesState,
} from '../collections/collection-store';
import { loadCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import { logMainProcessWarn } from '../lib/main-process-logging';

export interface DesktopCollectionEntryStore {
  read(id: string, signal?: AbortSignal): Promise<CollectionConfig | null>;
  readLocal(id: string): Promise<CollectionConfig | null>;
  save(
    input: Partial<CollectionConfig> & { name: string },
    guard?: CollectionSaveGuard,
  ): Promise<CollectionConfig>;
  delete(
    id: string,
    guard: Pick<CollectionSaveGuard, 'expectedRevision'>,
  ): Promise<void>;
  refusalOf(error: unknown): 'conflict' | 'not_found' | null;
  storedBytesState(id: string): Promise<CollectionStoredBytesState>;
  deleteCorrupt(
    id: string,
    storedBytesHash: string,
  ): Promise<
    'deleted' | 'missing' | 'readable' | 'unreadable' | 'changed' | 'refused'
  >;
  analyze(
    input: SubjectPackageAnalysisInput,
  ): Promise<PipelinePackageAnalysisSummary>;
  cancelAnalysis(analysisId: string): Promise<void>;
  analysisLive(analysisId: string): Promise<boolean>;
  signedInAccountId(): Promise<string | null>;
  commitAccount(): Promise<CanopyCloudCredentialContext>;
  commit(
    request: { analysisId: string; selectedOptionalResourceIds: string[] },
    account: CanopyCloudCredentialContext,
    stillInTime: () => void,
  ): Promise<{ package: PipelinePackageRef; uploadId: string }>;
  importReadiness(
    remoteId: string,
    fromPublicShare: boolean,
    signal: AbortSignal,
    deadlineAt?: number,
  ): Promise<{
    contentHash: string;
    package: PipelinePackageRef | null;
    requirements: Array<
      PipelinePackageEnvironmentRequirement & {
        status: 'available' | 'missing' | 'unknown';
      }
    >;
  }>;
  liveShare(
    remoteId: string,
    fromPublicShare: boolean,
    signal: AbortSignal,
  ): Promise<{ contentHash: string; digest: string | null }>;
  install(
    request: InstallCollectionCapabilityPackageRequest,
    guard: CollectionInstallGuard,
  ): Promise<InstallCollectionCapabilityPackageResult>;
}

const COLLECTIONS_CAPABILITY = 'collections-crud-v1';

const READINESS_MAX_ANSWER_BYTES = 1024 * 1024;

const READINESS_MCP_READ_MARGIN_MS = 3_000;

function readinessMcpDeadline(
  signal: AbortSignal,
  deadlineAt: number | undefined,
): { readonly signal: AbortSignal; done(): void } {
  if (deadlineAt === undefined) return { signal, done: () => undefined };
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const timer = setTimeout(
    abort,
    Math.max(0, deadlineAt - READINESS_MCP_READ_MARGIN_MS - Date.now()),
  );
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    },
  };
}

function stillWanted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('The readiness read was cancelled.');
}

class ReadinessTooLargeError extends Error {
  constructor() {
    super("The shared collection's requirements are too large to answer.");
  }
}

const ESCAPE_CHUNK = 64 * 1024;

function escapedBytes(text: string, budget: number): number {
  let bytes = 0;
  for (let start = 0; start < text.length && bytes <= budget;) {
    let end = Math.min(start + ESCAPE_CHUNK, text.length);
    const last = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)
      end += 1;
    bytes += Buffer.byteLength(JSON.stringify(text.slice(start, end))) - 2;
    start = end;
  }
  return bytes;
}

function answerable(
  remoteId: string,
  share: {
    contentHash: string;
    package?: {
      version: number;
      digest: string;
      environmentRequirements: readonly PipelinePackageEnvironmentRequirement[];
    } | null;
  },
): void {
  const pkg = share.package;
  let bytes =
    Buffer.byteLength(
      JSON.stringify({
        read: 'importReadiness',
        readiness: {
          remoteId,
          contentHash: share.contentHash,
          package: pkg ? { version: pkg.version, digest: pkg.digest } : null,
          requirements: [],
        },
      }),
    ) - 1;
  for (const requirement of pkg?.environmentRequirements ?? []) {
    let fields = bytes;
    for (const text of [
      requirement.id,
      requirement.displayName,
      requirement.setupHint,
    ]) {
      if (fields + text.length > READINESS_MAX_ANSWER_BYTES)
        throw new ReadinessTooLargeError();
      fields += escapedBytes(text, READINESS_MAX_ANSWER_BYTES - fields);
      if (fields > READINESS_MAX_ANSWER_BYTES)
        throw new ReadinessTooLargeError();
    }
    bytes +=
      Buffer.byteLength(
        JSON.stringify({
          id: requirement.id,
          kind: requirement.kind,
          displayName: requirement.displayName,
          required: requirement.required,
          setupHint: requirement.setupHint,
          status: 'missing',
        }),
      ) + 1;
    if (bytes > READINESS_MAX_ANSWER_BYTES) throw new ReadinessTooLargeError();
  }
}

function cancellableProbe(
  probe: typeof probePipelinePackageRequirement,
  signal: AbortSignal,
): PipelinePackageRequirementProbe {
  return async (requirement, batch) => {
    await setImmediate();
    stillWanted(signal);
    return probe(requirement, batch);
  };
}

const COMMIT_FAILURES: Record<
  ShareFailureKind | 'blocked' | 'missing',
  CollectionEntryCommitRefusal | null
> = {
  blocked: 'packageBlocked',
  missing: 'analysisNotFound',
  'dependency-review': 'packageStale',
  authentication: 'remoteAccessDenied',
  permission: 'remoteAccessDenied',
  'organization-plan': 'remoteAccessDenied',
  connection: 'remoteUnavailable',
  unavailable: 'remoteUnavailable',
  conflict: null,
  unknown: null,
};

class ReadinessCapabilityError extends Error {
  constructor(readonly failure: unknown) {
    super('The collections capability check failed.');
  }
}

async function readinessFailure(
  error: unknown,
): Promise<CollectionImportReadinessRefusal | null> {
  if (error instanceof ReadinessTooLargeError) return 'answerTooLarge';
  if (error instanceof ReadinessCapabilityError) {
    const refusal = await readinessFailure(error.failure);
    return refusal === 'remoteNotFound' ? 'remoteUnavailable' : refusal;
  }
  const [
    { CanopyCloudClientError },
    { CanopyCloudConfigError },
    { isResourceContextRefusal },
  ] = await Promise.all([
    import('../canopy-cloud/client'),
    import('../canopy-cloud/config'),
    import('../lib/resource-context-error'),
  ]);
  if (
    isResourceContextRefusal(error) ||
    error instanceof CanopyCloudConfigError
  )
    return 'remoteAccessDenied';
  if (!(error instanceof CanopyCloudClientError)) return null;
  if (error.status === 404) return 'remoteNotFound';
  if (
    error.status === 401 ||
    error.status === 403 ||
    error.code === 'missing-api-key' ||
    error.code === 'cloud-not-configured'
  )
    return 'remoteAccessDenied';
  return 'remoteUnavailable';
}

async function commitFailure(
  error: unknown,
): Promise<ShareFailureKind | 'blocked' | 'missing'> {
  const {
    PackageAnalysisBlockedError,
    PackageAnalysisMissingError,
    ShareStageError,
    SkillSecretDetectedError,
    shareFailureFromError,
  } = await import('../sharing/share-operation-result');
  const cause = error instanceof ShareStageError ? error.failureCause : error;
  if (cause instanceof PackageAnalysisMissingError) return 'missing';
  if (
    cause instanceof PackageAnalysisBlockedError ||
    cause instanceof SkillSecretDetectedError
  )
    return 'blocked';
  return shareFailureFromError(error, 'prepare', { writeSent: true }).kind;
}

async function installFailure(
  error: unknown,
): Promise<CollectionEntryInstallRefusal | 'targetRevision' | null> {
  const [
    { CollectionInstallConflictError },
    { MaterializationCheckTimeoutError },
    { CanopyCloudClientError },
  ] = await Promise.all([
    import('../collections/collection-handlers'),
    import('../skills/skill-package-install'),
    import('../canopy-cloud/client'),
  ]);
  if (
    error instanceof CanopyCloudClientError &&
    error.serverCode === 'pipeline_share_changed'
  )
    return 'remoteVersionConflict';
  if (error instanceof CollectionInstallConflictError) {
    if (error.reason === 'package') return 'packageInvalid';
    if (error.reason === 'share') return 'remoteVersionConflict';
    if (error.reason === 'targetMissing') return 'entryNotFound';
    return 'targetRevision';
  }
  if (error instanceof PipelinePackageInvalidError) return 'packageInvalid';
  if (error instanceof EntryTooLargeError) return 'answerTooLarge';
  if (error instanceof MaterializationCheckTimeoutError) return 'checkTimedOut';
  const message = error instanceof Error ? error.message : '';
  if (message.includes('; rollback was incomplete: '))
    return 'installRollbackIncomplete';
  if (
    message === 'The shared collection changed. Open the link again.' ||
    message === 'The shared collection changed. Open it again.'
  )
    return 'remoteVersionConflict';
  if (message.startsWith("Couldn't reserve the folder name "))
    return 'folderTaken';
  const remote = await readinessFailure(error);
  return remote === 'answerTooLarge' ? null : remote;
}

function installParts(
  result: Pick<
    InstallCollectionCapabilityPackageResult,
    | 'installedSkills'
    | 'unmetRequirements'
    | 'uninstalledResourceLabels'
    | 'keptLocalFiles'
  >,
): CollectionEntryInstallParts {
  return {
    installedSkills: result.installedSkills.map(({ name, localName }) => ({
      name,
      localName,
    })),
    unmetRequirements: result.unmetRequirements.map((requirement) => ({
      id: requirement.id,
      kind: requirement.kind,
      displayName: requirement.displayName,
      required: requirement.required,
      setupHint: requirement.setupHint,
    })),
    uninstalledResourceLabels: result.uninstalledResourceLabels,
    keptLocalFiles: result.keptLocalFiles,
  };
}

type RevisedCollection = CollectionConfig & { revision: string };

class EntryTooLargeError extends Error {}

const isRevised = (
  collection: CollectionConfig,
): collection is RevisedCollection =>
  CatalogCollectionRevisionSchema.safeParse(collection.revision).success;

const defaultStore: DesktopCollectionEntryStore = {
  read: async (id, signal) =>
    (
      await (
        await import('../collections/collection-store')
      ).readCollectionConfig(
        id,
        signal
          ? (): void => {
              if (signal.aborted) throw new Error('The read was cancelled.');
            }
          : undefined,
        signal,
      )
    )?.collection ?? null,
  readLocal: async (id) =>
    (
      await (
        await import('../collections/collection-store')
      ).readLocalCollectionSnapshot(id)
    )?.collection ?? null,
  save: async (input, guard) =>
    (await import('../collections/collection-store')).saveCollectionConfig(
      input,
      undefined,
      guard,
    ),
  delete: async (id, guard) =>
    (await import('../collections/collection-store')).deleteCollectionConfig(
      id,
      guard,
    ),
  refusalOf: (error) =>
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'conflict' || error.code === 'not_found')
      ? error.code
      : null,
  storedBytesState: async (id) =>
    (
      await import('../collections/collection-store')
    ).readCollectionStoredBytesState(id),
  deleteCorrupt: async (id, storedBytesHash) =>
    (
      await import('../collections/collection-store')
    ).deleteCorruptCollectionConfig(id, storedBytesHash),
  analyze: async (input) =>
    (
      await import('../pipelines/subject-package-analysis')
    ).analyzeSubjectPackageOnDaemon(input),
  cancelAnalysis: async (analysisId) => {
    await (
      await import('../pipelines/pipeline-package-service')
    ).cancelPackageAnalysis(analysisId);
  },
  analysisLive: async (analysisId) =>
    (await (
      await import('../pipelines/pipeline-package-service')
    ).packageAnalysisConsentFacts(analysisId, [])) !== null,
  signedInAccountId: async () =>
    (await loadCanopyCloudAccount())?.account?.id ?? null,
  commitAccount: async () =>
    (
      await import('../canopy-cloud/client')
    ).resolveCanopyCloudCredentialContextWithCapability(COLLECTIONS_CAPABILITY),
  importReadiness: async (remoteId, fromPublicShare, signal, deadlineAt) => {
    const mcpDeadline = readinessMcpDeadline(signal, deadlineAt);
    try {
      const service = await import('../pipelines/pipeline-package-service');
      const probe = cancellableProbe(
        service.probePipelinePackageRequirement,
        signal,
      );
      if (!fromPublicShare) {
        const [client, context, handlers, server] = await Promise.all([
          import('../canopy-cloud/client'),
          import('../lib/resource-context'),
          import('../collections/collection-handlers'),
          import('../collections/canopy-server-client'),
        ]);
        const account = await context.resourceAccountSnapshot();
        const selection = context.resourceContextEnabled()
          ? await context.resourceContextSnapshot()
          : undefined;
        try {
          await client.assertCanopyCloudCapability(
            COLLECTIONS_CAPABILITY,
            await client.resolveCanopyCloudCredentialContext(),
            signal,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          throw new ReadinessCapabilityError(error);
        }
        const { collection, requirements } =
          await handlers.inspectSharedCollectionImport(remoteId, {
            getCollection: async (id) => {
              stillWanted(signal);
              const shared = await server.getSharedCollection(id, signal);
              answerable(remoteId, shared);
              return shared;
            },
            probeRequirement: probe,
            mcpReadSignal: mcpDeadline.signal,
          });
        await context.assertResourceAccountSnapshot(account);
        if (selection !== undefined)
          await context.assertResourceContextSnapshot(selection);
        return {
          contentHash: collection.contentHash,
          package: collection.package ?? null,
          requirements,
        };
      }
      const [{ getPublicCollectionShareSnapshot }, context] = await Promise.all(
        [
          import('../canopy-cloud/public-share-client'),
          import('../lib/resource-context'),
        ],
      );
      const account = await context.resourceAccountSnapshot();
      const selection = context.resourceContextEnabled()
        ? await context.resourceContextSnapshot()
        : undefined;
      stillWanted(signal);
      const snapshot = await getPublicCollectionShareSnapshot(remoteId, signal);
      answerable(remoteId, snapshot);
      const readiness = snapshot.package
        ? await service.evaluatePipelinePackageRequirements(
            snapshot.package.environmentRequirements,
            probe,
            { mcpReadSignal: mcpDeadline.signal },
          )
        : null;
      await context.assertResourceAccountSnapshot(account);
      if (selection !== undefined)
        await context.assertResourceContextSnapshot(selection);
      return {
        contentHash: snapshot.contentHash,
        package: snapshot.package ?? null,
        requirements: readiness?.requirements ?? [],
      };
    } finally {
      mcpDeadline.done();
    }
  },
  liveShare: async (remoteId, fromPublicShare, signal) => {
    if (fromPublicShare) {
      const snapshot = await (
        await import('../canopy-cloud/public-share-client')
      ).getPublicCollectionShareSnapshot(remoteId, signal);
      return {
        contentHash: snapshot.contentHash,
        digest: snapshot.package?.digest ?? null,
      };
    }
    const shared = await (
      await import('../collections/canopy-server-client')
    ).getSharedCollection(remoteId, signal);
    return {
      contentHash: shared.contentHash,
      digest: shared.package?.digest ?? null,
    };
  },
  install: async (request, guard) =>
    (
      await import('../collections/collection-handlers')
    ).installCollectionPackageForCaller(request, guard),
  commit: async (request, account, stillInTime) => {
    const committed = await (
      await import('../pipelines/pipeline-package-service')
    ).createSubjectCapabilityPackage(request, undefined, account, stillInTime);
    return {
      package: committed.capabilityPackage,
      uploadId: committed.committedPackageUploadId,
    };
  },
};

function analysisOf(
  summary: PipelinePackageAnalysisSummary,
): CatalogCollectionAnalysis {
  return {
    analysisId: summary.analysisId,
    state: summary.state,
    blockers: summary.blockers.map((blocker) => ({
      code: blocker.code,
      subject: blocker.subject ?? null,
      message: blocker.message,
      ...(blocker.dismissal &&
      isDismissibleInvocationToken(blocker.dismissal.token)
        ? { dismissal: blocker.dismissal }
        : {}),
    })),
    resources: summary.package
      ? summary.package.resources.map((resource) => ({
          resourceId: resource.id,
          displayName: resource.displayName,
          fileCount: resource.fileCount,
          totalBytes: resource.totalBytes,
        }))
      : (summary.manifest?.resources ?? []).map((resource) => {
          const { files, bytes } = countCapabilityPackageDistinctFiles([
            resource,
          ]);
          return {
            resourceId: resource.id,
            displayName: resource.displayName,
            fileCount: files,
            totalBytes: bytes,
          };
        }),
    requirements: (
      summary.package?.environmentRequirements ??
      summary.manifest?.environmentRequirements ??
      []
    ).map((requirement) => ({
      id: requirement.id,
      kind: requirement.kind,
      displayName: requirement.displayName,
      required: requirement.required,
      setupHint: requirement.setupHint,
    })),
    unpackageableMemberLabels: summary.unpackageableSelectionLabels ?? [],
    dismissedInvocations: summary.dismissedInvocations ?? [],
    expiresAt: summary.expiresAt,
  };
}

export function createDesktopCollectionEntryHost(
  store: DesktopCollectionEntryStore = defaultStore,
): CoreCollectionEntryHost {
  const readRevised = async (
    id: string,
    local: boolean,
    signal?: AbortSignal,
  ): Promise<RevisedCollection | null | 'unreadable'> => {
    let collection: CollectionConfig | null;
    try {
      collection = local
        ? await store.readLocal(id)
        : await store.read(id, signal);
    } catch {
      return 'unreadable';
    }
    if (collection === null) return null;
    return isRevised(collection) ? collection : 'unreadable';
  };
  const read = async (
    id: string,
    signal?: AbortSignal,
  ): Promise<
    | { collection: RevisedCollection; entry: StoredCollectionEntry }
    | null
    | 'unreadable'
  > => {
    const collection = await readRevised(id, false, signal);
    if (collection === null || collection === 'unreadable') return collection;
    const entry = projected(collection);
    return entry === null ? 'unreadable' : { collection, entry };
  };
  const written = (collection: CollectionConfig): StoredCollectionEntry => {
    if (!isRevised(collection))
      throw new Error('The collection store saved no revision.');
    return storedEntry(collection);
  };
  return {
    async read(id, signal): Promise<CollectionEntryRead> {
      const stored = await read(id, signal);
      if (stored === 'unreadable') return { status: 'unreadable' };
      if (stored === null) return { status: 'missing' };
      return { status: 'found', entry: stored.entry };
    },
    async create(draft) {
      return written(
        await store.save({
          name: draft.name,
          description: draft.description,
          skills: draft.members.skills,
          plugins: draft.members.plugins,
          mcpServers: draft.members.mcpServers,
        }),
      );
    },
    async replace(
      id,
      expectedRevision,
      draft,
      fits,
    ): Promise<CollectionEntryWrite> {
      const stored = await read(id);
      if (stored === 'unreadable') return { status: 'unreadable' };
      if (stored === null) return { status: 'missing' };
      const current = stored.collection;
      if (current.revision !== expectedRevision)
        return { status: 'conflict', currentRevision: current.revision };
      const mcpServers = withStoredOwners(
        draft.members.mcpServers,
        current.mcpServers,
      );
      if (mcpServers === null) return { status: 'ambiguousMembers' };
      try {
        const saved = await store.save(
          {
            id,
            name: draft.name,
            description: draft.description,
            skills: draft.members.skills,
            plugins: draft.members.plugins,
            mcpServers,
            createdAt: current.createdAt,
          },
          {
            expectedRevision,
            ...(fits
              ? {
                  validatePrepared: (prepared: CollectionConfig): void => {
                    if (!fits(written(prepared)))
                      throw new EntryTooLargeError();
                  },
                }
              : {}),
          },
        );
        return { status: 'written', entry: written(saved) };
      } catch (error) {
        if (error instanceof EntryTooLargeError) return { status: 'tooLarge' };
        const refusal = store.refusalOf(error);
        if (refusal === null) throw error;
        if (refusal === 'not_found') return { status: 'missing' };
        const latest = await read(id);
        if (latest === 'unreadable') return { status: 'unreadable' };
        if (latest === null) return { status: 'missing' };
        return {
          status: 'conflict',
          currentRevision: latest.collection.revision,
        };
      }
    },
    async analyze(
      request: CollectionEntryAnalysisRequest,
    ): Promise<CatalogCollectionAnalysis> {
      const order = beginSubjectPackageAnalysis();
      return analysisOf(
        await store.analyze({
          subject: { kind: 'collection', id: request.id },
          order,
          rawContent: serializeSharedCollectionForHash(
            request.document.rawCollection,
          ),
          mode: 'package',
          selections: {
            collectionIds: [],
            skillRefs: request.members.skills,
            pluginRefs: request.members.plugins,
            mcpServerRefs: request.members.mcpServers,
          },
          ...(request.dismissedInvocations !== undefined
            ? { dismissedInvocations: request.dismissedInvocations }
            : {}),
        }),
      );
    },
    dropAnalysis: async (analysisId) => {
      try {
        await store.cancelAnalysis(analysisId);
      } catch {
        logMainProcessWarn('[collections] analysis cleanup failed');
      }
    },
    signedInAccountId: () => store.signedInAccountId(),
    async commit({
      analysisId,
      selectedOptionalResourceIds,
      accountId,
      signal,
    }): Promise<CollectionEntryCommit> {
      if (accountId === null || !(await store.analysisLive(analysisId)))
        return { status: 'refused', refusal: 'analysisNotFound' };
      if ((await store.signedInAccountId()) !== accountId)
        return { status: 'refused', refusal: 'analysisNotFound' };
      if (signal.aborted) throw new Error('The commit was cancelled.');
      try {
        const account = await store.commitAccount();
        if (
          account.account?.id !== accountId ||
          (await store.signedInAccountId()) !== accountId
        )
          return { status: 'refused', refusal: 'analysisNotFound' };
        const committed = await store.commit(
          { analysisId, selectedOptionalResourceIds },
          account,
          () => {
            if (signal.aborted) throw new Error('The commit was cancelled.');
          },
        );
        return { status: 'committed', ...committed };
      } catch (error) {
        if (signal.aborted) throw error;
        if ((await store.signedInAccountId()) !== accountId)
          return { status: 'refused', refusal: 'analysisNotFound' };
        const refusal = COMMIT_FAILURES[await commitFailure(error)];
        if (refusal === null) throw error;
        return { status: 'refused', refusal };
      }
    },
    async readImportReadiness(
      remoteId,
      fromPublicShare,
      signal,
      deadlineAt,
    ): Promise<CollectionImportReadinessRead> {
      let read: Awaited<
        ReturnType<DesktopCollectionEntryStore['importReadiness']>
      >;
      try {
        read = await store.importReadiness(
          remoteId,
          fromPublicShare,
          signal,
          deadlineAt,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        const refusal = await readinessFailure(error);
        if (refusal === null) throw error;
        return { status: 'refused', refusal };
      }
      const readiness = {
        remoteId,
        contentHash: read.contentHash,
        package: read.package
          ? { version: read.package.version, digest: read.package.digest }
          : null,
        requirements: read.requirements.map((requirement) => ({
          id: requirement.id,
          kind: requirement.kind,
          displayName: requirement.displayName,
          required: requirement.required,
          setupHint: requirement.setupHint,
          status: requirement.status,
        })),
      };
      if (
        Buffer.byteLength(
          JSON.stringify({ read: 'importReadiness', readiness }),
        ) > READINESS_MAX_ANSWER_BYTES
      )
        return { status: 'refused', refusal: 'answerTooLarge' };
      return { status: 'found', readiness };
    },
    async install(request): Promise<CollectionEntryInstall> {
      const { signal, target } = request;
      const stillWanted = (): void => {
        if (signal.aborted) throw new Error('The install was cancelled.');
      };
      try {
        stillWanted();
        const live = await store.liveShare(
          request.remoteId,
          request.fromPublicShare,
          signal,
        );
        if (
          live.contentHash !== request.expectedContentHash ||
          live.digest !== request.package.digest
        )
          return { status: 'refused', refusal: 'remoteVersionConflict' };
        stillWanted();
        const installed = await store.install(
          {
            collectionId: request.remoteId,
            packageRef: request.package,
            fromPublicShare: request.fromPublicShare,
            ...('create' in target
              ? {
                  createCollection: {
                    name: target.create.name,
                    description: target.create.description,
                    sharedSource: {
                      remoteId: request.remoteId,
                      contentHash: live.contentHash,
                      fromPublicShare: request.fromPublicShare,
                      fetchedAt: new Date().toISOString(),
                    },
                  },
                }
              : { localCollectionId: target.id }),
          },
          {
            ...('id' in target
              ? { expectedRevision: target.expectedRevision }
              : {}),
            checkpoint: stillWanted,
            signal,
            ...(request.deadlineAt !== undefined && {
              deadlineAt: request.deadlineAt,
            }),
            shareCurrent: async () => {
              const now = await store.liveShare(
                request.remoteId,
                request.fromPublicShare,
                signal,
              );
              if (
                now.contentHash !== request.expectedContentHash ||
                now.digest !== request.package.digest
              ) {
                const { CollectionInstallConflictError } =
                  await import('../collections/collection-handlers');
                throw new CollectionInstallConflictError('share');
              }
            },
            unmetOtherRequirements: async (requirements) => {
              const service =
                await import('../pipelines/pipeline-package-service');
              const { requirements: probed } =
                await service.evaluatePipelinePackageRequirements(
                  requirements,
                  cancellableProbe(
                    service.probePipelinePackageRequirement,
                    signal,
                  ),
                );
              return requirements.filter(
                (_, index) => probed[index]?.status === 'missing',
              );
            },
            validateAnswer: (prepared, answer) => {
              const entry = isRevised(prepared) ? projected(prepared) : null;
              if (entry === null || !request.fits(entry, installParts(answer)))
                throw new EntryTooLargeError();
            },
          },
        );
        return {
          status: 'installed',
          entry: written(installed.collection),
          ...installParts(installed),
        };
      } catch (error) {
        if (signal.aborted) {
          if ((await installFailure(error)) === 'installRollbackIncomplete')
            return { status: 'refused', refusal: 'installRollbackIncomplete' };
          throw error;
        }
        const { CanopyCloudClientError } =
          await import('../canopy-cloud/client');
        if (error instanceof CanopyCloudClientError && error.status === 404) {
          const live = await store
            .liveShare(request.remoteId, request.fromPublicShare, signal)
            .catch(() => null);
          if (live !== null && live.digest !== request.package.digest)
            return { status: 'refused', refusal: 'remoteVersionConflict' };
        }
        const storeRefusal = store.refusalOf(error);
        const refusal =
          storeRefusal === 'conflict'
            ? 'targetRevision'
            : storeRefusal === 'not_found'
              ? 'entryNotFound'
              : await installFailure(error);
        if (refusal === null) throw error;
        if (refusal !== 'targetRevision') return { status: 'refused', refusal };
        if (signal.aborted) throw error;
        const latest = 'id' in target ? await read(target.id, signal) : null;
        if (latest === null)
          return { status: 'refused', refusal: 'entryNotFound' };
        if (latest === 'unreadable') throw error;
        return {
          status: 'conflict',
          currentRevision: latest.collection.revision,
        };
      }
    },
    async delete(id, expectedRevision): Promise<CollectionEntryRemoval> {
      const current = await readRevised(id, true);
      if (current === 'unreadable') return { status: 'unreadable' };
      if (current === null) return { status: 'missing' };
      if (current.revision !== expectedRevision)
        return { status: 'conflict', currentRevision: current.revision };
      try {
        await store.delete(id, { expectedRevision });
        return { status: 'deleted' };
      } catch (error) {
        const refusal = store.refusalOf(error);
        if (refusal === null) throw error;
        if (refusal === 'not_found') return { status: 'missing' };
        const latest = await readRevised(id, true);
        if (latest === 'unreadable') return { status: 'unreadable' };
        if (latest === null) return { status: 'missing' };
        return { status: 'conflict', currentRevision: latest.revision };
      }
    },
    async readManagement(id): Promise<CollectionEntryManagement> {
      const current = await readRevised(id, true);
      if (current === null) return { status: 'missing' };
      if (current !== 'unreadable')
        return { status: 'found', revision: current.revision };
      let state: CollectionStoredBytesState;
      try {
        state = await store.storedBytesState(id);
      } catch {
        return { status: 'unreadable' };
      }
      if (state.status === 'missing') return { status: 'missing' };
      if (state.status === 'unreadable') return { status: 'unreadable' };
      if (state.status === 'corrupt')
        return { status: 'corrupt', storedBytesHash: state.storedBytesHash };
      const repaired = await readRevised(id, true);
      if (repaired === null) return { status: 'missing' };
      return repaired === 'unreadable'
        ? { status: 'unreadable' }
        : { status: 'found', revision: repaired.revision };
    },
    async deleteCorrupt(
      id,
      storedBytesHash,
    ): Promise<CollectionEntryCorruptRemoval> {
      const outcome = await store.deleteCorrupt(id, storedBytesHash);
      if (outcome === 'deleted') return { status: 'deleted' };
      if (outcome === 'missing') return { status: 'missing' };
      if (outcome === 'changed') return { status: 'changed' };
      if (outcome === 'unreadable' || outcome === 'refused')
        return { status: 'unreadable' };
      const latest = await readRevised(id, true);
      if (latest === 'unreadable') return { status: 'unreadable' };
      if (latest === null) return { status: 'missing' };
      return { status: 'conflict', currentRevision: latest.revision };
    },
  };
}
