import { randomUUID } from 'node:crypto';
import {
  COLLECTION_SHARE_SCOPES,
  MCP_SHARE_BLOCKED_MESSAGE,
  type CollectionConfig,
  type CollectionMcpRef,
  type CollectionShareScope,
} from '@canopy/protocol/collections';
import {
  PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS,
  isDismissibleInvocationToken,
} from '@canopy/protocol/pipelines';
import {
  CATALOG_COLLECTION_ERROR_CODES,
  CATALOG_COLLECTION_OPERATION_CODES,
  CatalogCollectionDeleteResultSchema,
  CatalogCollectionEntrySchema,
  CatalogCollectionImportResultSchema,
  CatalogCollectionUpsertResultSchema,
  collectionEntryId,
  isBoundedCanopyJsonValue,
  type CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  type CanopyErrorKind,
  type CanopyOperationCode,
  type CanopyRetryDirective,
  type CatalogCollectionAnalysis,
  type CatalogCollectionEntry,
  type CatalogCollectionInvocationDismissal,
  type CatalogCollectionMembers,
  type CatalogCollectionShareDocument,
  type CatalogSelectionRefs,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';
import { CORE_CATALOG_ENTRY_RESOURCE } from './handlers';
import type { CatalogMutationRuns } from './mutation-runs';

export type StoredCollectionEntry = Omit<
  CatalogCollectionEntry,
  'unresolvedMembers'
>;

export type CollectionEntryRead =
  | { status: 'found'; entry: StoredCollectionEntry }
  | { status: 'missing' }
  | { status: 'unreadable' };

export type CollectionEntryWrite =
  | { status: 'written'; entry: StoredCollectionEntry }
  | { status: 'missing' }
  | { status: 'unreadable' }
  | { status: 'conflict'; currentRevision: string }
  | { status: 'ambiguousMembers' }
  | { status: 'tooLarge' };

export type CollectionEntryRemoval =
  | { status: 'deleted' }
  | { status: 'missing' }
  | { status: 'unreadable' }
  | { status: 'conflict'; currentRevision: string };

export type CollectionEntryManagement =
  | { status: 'found'; revision: string }
  | { status: 'corrupt'; storedBytesHash: string }
  | { status: 'missing' }
  | { status: 'unreadable' };

export type CollectionEntryCorruptRemoval =
  | CollectionEntryRemoval
  | { status: 'changed' };

export interface CollectionEntryAnalysisRequest {
  id: string;
  members: CatalogCollectionMembers;
  document: CatalogCollectionShareDocument;
  dismissedInvocations?: CatalogCollectionInvocationDismissal[];
}

export interface CollectionEntryCommitRequest {
  analysisId: string;
  selectedOptionalResourceIds: string[];
  accountId: string | null;
  signal: AbortSignal;
}

export type CollectionEntryCommitRefusal =
  | 'analysisNotFound'
  | 'packageBlocked'
  | 'packageStale'
  | 'remoteAccessDenied'
  | 'remoteUnavailable';

export type CollectionEntryCommit =
  | {
      status: 'committed';
      package: { version: 1; digest: string };
      uploadId: string;
    }
  | { status: 'refused'; refusal: CollectionEntryCommitRefusal };

export type CollectionImportReadinessRefusal =
  | 'remoteNotFound'
  | 'remoteAccessDenied'
  | 'remoteUnavailable'
  | 'answerTooLarge';

export type CollectionImportReadinessRead =
  | {
      status: 'found';
      readiness: Extract<
        Awaited<
          ReturnType<
            CoreCollectionEntryHandlers['queries']['core.catalog.entry.get']
          >
        >,
        { read: 'importReadiness' }
      >['readiness'];
    }
  | { status: 'refused'; refusal: CollectionImportReadinessRefusal };

type InstallAnswer = Extract<
  Awaited<
    ReturnType<
      CoreCollectionEntryHandlers['instructions']['core.catalog.entry.import']
    >
  >,
  { mode: 'install' }
>;

export type CollectionEntryInstallParts = Omit<
  InstallAnswer,
  'kind' | 'mode' | 'entry'
>;

export interface CollectionEntryInstallRequest {
  remoteId: string;
  fromPublicShare: boolean;
  expectedContentHash: string;
  package: { version: 1; digest: string };
  target:
    | { create: { name: string; description: string } }
    | { id: string; expectedRevision: string };
  signal: AbortSignal;
  deadlineAt?: number;
  fits(
    entry: StoredCollectionEntry,
    parts: CollectionEntryInstallParts,
  ): boolean;
}

export type CollectionEntryInstallRefusal =
  | 'entryNotFound'
  | 'remoteNotFound'
  | 'remoteAccessDenied'
  | 'remoteUnavailable'
  | 'remoteVersionConflict'
  | 'packageInvalid'
  | 'installRollbackIncomplete'
  | 'answerTooLarge'
  | 'checkTimedOut'
  | 'folderTaken';

export type CollectionEntryInstall =
  | ({
      status: 'installed';
      entry: StoredCollectionEntry;
    } & CollectionEntryInstallParts)
  | { status: 'refused'; refusal: CollectionEntryInstallRefusal }
  | { status: 'conflict'; currentRevision: string };

export interface CollectionEntryDraft {
  name: string;
  description: string;
  members: CatalogCollectionMembers;
}

export type RevisedCollection = CollectionConfig & { revision: string };

const isShareScope = (value: string): value is CollectionShareScope =>
  COLLECTION_SHARE_SCOPES.some((scope) => scope === value);

export function storedEntry(
  collection: RevisedCollection,
): StoredCollectionEntry {
  const { sharedSource, remote } = collection;
  return {
    kind: 'collection',
    entryId: collectionEntryId(collection.id),
    revision: collection.revision,
    name: collection.name,
    description: collection.description,
    members: {
      skills: collection.skills.map(({ sourceId, skillName }) => ({
        sourceId,
        skillName,
      })),
      plugins: collection.plugins.map(({ marketplaceId, pluginName }) => ({
        marketplaceId,
        pluginName,
      })),
      mcpServers: collection.mcpServers.map(({ serverId, configId }) => ({
        serverId,
        configId,
      })),
    },
    ...(collection.createdAt === undefined
      ? {}
      : { createdAt: collection.createdAt }),
    updatedAt: collection.updatedAt,
    sharedSource: sharedSource
      ? {
          remoteId: sharedSource.remoteId,
          contentHash: sharedSource.contentHash ?? null,
          fromPublicShare: sharedSource.fromPublicShare ?? false,
          fetchedAt: sharedSource.fetchedAt,
        }
      : null,
    share:
      remote && isShareScope(remote.shareScope)
        ? {
            remoteId: remote.remoteId,
            contentHash: remote.contentHash,
            shareScope: remote.shareScope,
            sharedAt: remote.sharedAt,
            ...(remote.accountId === undefined
              ? {}
              : { accountId: remote.accountId }),
          }
        : null,
  };
}

export function projected(
  collection: RevisedCollection,
): StoredCollectionEntry | null {
  try {
    const entry = storedEntry(collection);
    return CatalogCollectionEntrySchema.safeParse({
      ...entry,
      unresolvedMembers: [],
    }).success
      ? entry
      : null;
  } catch {
    return null;
  }
}

export function withStoredOwners(
  members: CollectionEntryDraft['members']['mcpServers'],
  stored: readonly CollectionMcpRef[],
): CollectionMcpRef[] | null {
  const idsOf = (ref: { serverId: string; configId: string }): string =>
    `${ref.serverId}\u0000${ref.configId}`;
  const storedByIds = new Map<string, CollectionMcpRef[]>();
  for (const ref of stored)
    storedByIds.set(idsOf(ref), [...(storedByIds.get(idsOf(ref)) ?? []), ref]);
  const counts = new Map<string, number>();
  for (const member of members)
    counts.set(idsOf(member), (counts.get(idsOf(member)) ?? 0) + 1);
  for (const [ids, refs] of storedByIds) {
    const count = counts.get(ids) ?? 0;
    if (count === 0 || count === refs.length) continue;
    if (refs.some((ref) => ref.owner !== undefined)) return null;
  }
  return members.map(
    (member) =>
      storedByIds.get(idsOf(member))?.shift() ?? {
        serverId: member.serverId,
        configId: member.configId,
      },
  );
}

export interface CoreCollectionEntryHost {
  read(id: string, signal?: AbortSignal): Promise<CollectionEntryRead>;
  create(draft: CollectionEntryDraft): Promise<StoredCollectionEntry>;
  replace(
    id: string,
    expectedRevision: string,
    draft: CollectionEntryDraft,
    fits?: (entry: StoredCollectionEntry) => boolean,
  ): Promise<CollectionEntryWrite>;
  delete(id: string, expectedRevision: string): Promise<CollectionEntryRemoval>;
  readManagement(id: string): Promise<CollectionEntryManagement>;
  deleteCorrupt(
    id: string,
    storedBytesHash: string,
  ): Promise<CollectionEntryCorruptRemoval>;
  analyze(
    request: CollectionEntryAnalysisRequest,
  ): Promise<CatalogCollectionAnalysis>;
  dropAnalysis(analysisId: string): Promise<void>;
  signedInAccountId(): Promise<string | null>;
  commit(request: CollectionEntryCommitRequest): Promise<CollectionEntryCommit>;
  readImportReadiness(
    remoteId: string,
    fromPublicShare: boolean,
    signal: AbortSignal,
    deadlineAt?: number,
  ): Promise<CollectionImportReadinessRead>;
  install(
    request: CollectionEntryInstallRequest,
  ): Promise<CollectionEntryInstall>;
}

type LocalInstructionDefinitions =
  typeof CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS;

export interface CoreCollectionEntryHandlers {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<LocalInstructionDefinitions>;
}

const codes = CATALOG_COLLECTION_ERROR_CODES;
const NEVER: CanopyRetryDirective = { kind: 'never' };
const REFRESH: CanopyRetryDirective = {
  kind: 'after_refresh',
  resource: CORE_CATALOG_ENTRY_RESOURCE,
};

function fail(
  kind: CanopyErrorKind,
  message: string,
  options: {
    code?: CanopyOperationCode;
    retry?: CanopyRetryDirective;
    currentRevision?: string;
  } = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    retry: options.retry ?? NEVER,
    ...(options.code !== undefined ? { code: options.code } : {}),
    ...(options.currentRevision !== undefined
      ? { details: { currentRevision: options.currentRevision } }
      : {}),
  });
}

const notFound = (): CanopyOperationError =>
  fail('not_found', 'This collection does not exist.', {
    code: codes.entryNotFound,
  });
const unreadable = (): CanopyOperationError =>
  fail('failed_precondition', "This collection's stored copy can't be read.", {
    code: codes.entryUnreadable,
  });
const notYet = (what: string): CanopyOperationError =>
  fail('capability_unavailable', `${what} isn't served through core yet.`);
const tooLarge = (): CanopyOperationError =>
  fail('resource_exhausted', 'This collection is too large to record.');
const keyReused = (): CanopyOperationError =>
  fail('conflict', 'This idempotency key was used with other parameters.');

const COMMIT_REFUSALS: Record<
  CollectionEntryCommitRefusal,
  () => CanopyOperationError
> = {
  analysisNotFound: () =>
    fail(
      'not_found',
      'This analysis expired or was never made for this collection. Analyze it again.',
      { code: codes.analysisNotFound },
    ),
  packageBlocked: () =>
    fail(
      'failed_precondition',
      "This collection's package can't be shared until its blockers are resolved.",
      { code: codes.packageBlocked },
    ),
  packageStale: () =>
    fail(
      'conflict',
      'This collection changed since it was analyzed. Analyze it again.',
      { code: codes.packageStale, retry: REFRESH },
    ),
  remoteAccessDenied: () =>
    fail('permission_denied', "The cloud account can't share this package.", {
      code: codes.remoteAccessDenied,
    }),
  remoteUnavailable: () =>
    fail('unavailable', 'The cloud catalog cannot be reached right now.', {
      code: codes.remoteUnavailable,
    }),
};

const INSTALL_REFUSALS: Record<
  CollectionEntryInstallRefusal,
  () => CanopyOperationError
> = {
  entryNotFound: () =>
    fail('not_found', 'This collection does not exist.', {
      code: codes.entryNotFound,
    }),
  remoteNotFound: () =>
    fail(
      'not_found',
      "This shared collection doesn't exist or isn't shared with you.",
      { code: codes.remoteNotFound },
    ),
  remoteAccessDenied: () =>
    fail(
      'permission_denied',
      "The cloud account can't read this shared collection.",
      { code: codes.remoteAccessDenied },
    ),
  remoteUnavailable: () =>
    fail('unavailable', 'The cloud catalog cannot be reached right now.', {
      code: codes.remoteUnavailable,
    }),
  remoteVersionConflict: () =>
    fail(
      'conflict',
      'This shared collection changed since it was read. Read it again.',
      { code: codes.remoteVersionConflict },
    ),
  packageInvalid: () =>
    fail(
      'failed_precondition',
      "This shared collection's package can't be installed.",
      { code: codes.packageInvalid },
    ),
  installRollbackIncomplete: () =>
    fail(
      'internal',
      "The install failed and its changes couldn't all be undone.",
      { code: codes.installRollbackIncomplete },
    ),
  answerTooLarge: () =>
    fail('resource_exhausted', "This install's answer can't be recorded."),
  checkTimedOut: () =>
    fail('unavailable', "Couldn't check the package in time. Try again."),
  folderTaken: () =>
    fail('conflict', 'Another skill change got there first. Try again.'),
};

const READINESS_REFUSALS: Record<
  CollectionImportReadinessRefusal,
  () => CanopyOperationError
> = {
  remoteNotFound: () =>
    fail(
      'not_found',
      "This shared collection doesn't exist or isn't shared with you.",
      {
        code: codes.remoteNotFound,
      },
    ),
  remoteAccessDenied: () =>
    fail(
      'permission_denied',
      "The cloud account can't read this shared collection.",
      {
        code: codes.remoteAccessDenied,
      },
    ),
  remoteUnavailable: () =>
    fail('unavailable', 'The cloud catalog cannot be reached right now.', {
      code: codes.remoteUnavailable,
      retry: { kind: 'same_request' },
    }),
  answerTooLarge: () =>
    fail(
      'resource_exhausted',
      "This shared collection's requirements are too large to answer here.",
    ),
};

const ANALYSIS_BINDINGS = 16;

function answerFits(entry: StoredCollectionEntry): boolean {
  return isBoundedCanopyJsonValue({
    entry: {
      ...entry,
      unresolvedMembers: unresolvedMembers(entry.members, {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [],
      }),
    },
  });
}

function recordable(draft: CollectionEntryDraft): boolean {
  const widest = 'w'.repeat(256);
  const stamp = '2026-01-01T00:00:00.000+00:00';
  return answerFits({
    kind: 'collection',
    entryId: collectionEntryId('f'.repeat(128)),
    revision: widest,
    name: draft.name,
    description: draft.description,
    members: draft.members,
    createdAt: stamp,
    updatedAt: stamp,
    sharedSource: {
      remoteId: widest.slice(0, 128),
      contentHash: widest.slice(0, 128),
      fromPublicShare: false,
      fetchedAt: stamp,
    },
    share: {
      remoteId: widest.slice(0, 128),
      contentHash: widest.slice(0, 128),
      shareScope: 'organization',
      sharedAt: stamp,
      accountId: 'w'.repeat(512),
    },
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function mcpShareBlocked(
  members: CatalogCollectionMembers,
): CatalogCollectionAnalysis | null {
  if (members.mcpServers.length === 0) return null;
  return {
    analysisId: randomUUID(),
    state: 'blocked',
    blockers: [
      {
        code: 'MCP_SHARE_BLOCKED',
        subject: null,
        message: MCP_SHARE_BLOCKED_MESSAGE,
      },
    ],
    resources: [],
    requirements: [],
    unpackageableMemberLabels: [],
    dismissedInvocations: [],
    expiresAt: new Date().toISOString(),
  };
}

function storableDismissals(
  dismissals: readonly CatalogCollectionInvocationDismissal[],
): boolean {
  const distinct = new Set(
    dismissals.map(({ provider, token }) => `${provider}\u0000${token}`),
  );
  return (
    distinct.size <= PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS &&
    dismissals.every(({ token }) => isDismissibleInvocationToken(token))
  );
}

function documentItemKey(item: unknown): string | null {
  if (!isRecord(item)) return null;
  if (
    (item.type === 'skill' || item.type === 'custom_skill') &&
    typeof item.skill_name === 'string'
  )
    return `skill\u0000${item.skill_name}`;
  if (
    (item.type === 'claude_plugin' || item.type === 'codex_plugin') &&
    typeof item.plugin_name === 'string'
  )
    return `plugin\u0000${item.plugin_name}`;
  return null;
}

function documentNamesMembers(
  document: CatalogCollectionShareDocument,
  members: CatalogCollectionMembers,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document.rawCollection);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) return false;
  const named: string[] = [];
  for (const item of parsed.items) {
    const key = documentItemKey(item);
    if (key === null) return false;
    named.push(key);
  }
  const stored = [
    ...members.skills.map((ref) => `skill\u0000${ref.skillName}`),
    ...members.plugins.map((ref) => `plugin\u0000${ref.pluginName}`),
  ];
  named.sort();
  stored.sort();
  return (
    named.length === stored.length &&
    named.every((key, index) => key === stored[index])
  );
}

const storeIdOf = (entryId: string): string =>
  entryId.slice(collectionEntryId('').length);

function unresolvedMembers(
  members: CatalogCollectionMembers,
  installed: CatalogSelectionRefs,
): CatalogCollectionEntry['unresolvedMembers'] {
  const skills = new Set(
    installed.skillRefs.map((ref) => `${ref.sourceId}\u0000${ref.skillName}`),
  );
  const plugins = new Set(
    installed.pluginRefs.map(
      (ref) => `${ref.marketplaceId}\u0000${ref.pluginName}`,
    ),
  );
  const servers = new Set(
    installed.mcpServerRefs.map(
      (ref) => `${ref.serverId}\u0000${ref.configId}`,
    ),
  );
  return [
    ...members.skills
      .filter((ref) => !skills.has(`${ref.sourceId}\u0000${ref.skillName}`))
      .map((ref) => ({ kind: 'skill' as const, ...ref })),
    ...members.plugins
      .filter(
        (ref) => !plugins.has(`${ref.marketplaceId}\u0000${ref.pluginName}`),
      )
      .map((ref) => ({ kind: 'plugin' as const, ...ref })),
    ...members.mcpServers
      .filter((ref) => !servers.has(`${ref.serverId}\u0000${ref.configId}`))
      .map((ref) => ({ kind: 'mcp_server' as const, ...ref })),
  ];
}

export function createCoreCollectionEntryHandlers(options: {
  host: CoreCollectionEntryHost;
  runs: CatalogMutationRuns;
  installed: () => Promise<CatalogSelectionRefs>;
}): CoreCollectionEntryHandlers {
  const { host, runs } = options;
  const analyzing = new Map<string, Promise<unknown>>();
  const analyzedBy = new Map<
    string,
    {
      id: string;
      revision: string;
      blocked: boolean;
      expiresAt: number;
      accountId: string | null;
    }
  >();
  const pruneAnalyzed = (): void => {
    const now = Date.now();
    for (const [analysisId, made] of analyzedBy)
      if (made.expiresAt <= now) analyzedBy.delete(analysisId);
    for (const analysisId of [...analyzedBy.keys()].slice(
      0,
      Math.max(0, analyzedBy.size - ANALYSIS_BINDINGS),
    ))
      analyzedBy.delete(analysisId);
  };
  const inTurn = async <Result>(
    id: string,
    work: () => Promise<Result>,
  ): Promise<Result> => {
    const run = (analyzing.get(id) ?? Promise.resolve()).then(work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    analyzing.set(id, settled);
    try {
      return await run;
    } finally {
      if (analyzing.get(id) === settled) analyzing.delete(id);
    }
  };

  const readInstalled = async (): Promise<CatalogSelectionRefs> => {
    try {
      return await options.installed();
    } catch {
      throw fail(
        'unavailable',
        'The installed catalog cannot be read right now.',
        {
          retry: { kind: 'same_request' },
        },
      );
    }
  };

  const withUnresolved = (
    stored: StoredCollectionEntry,
    installed: CatalogSelectionRefs,
  ): CatalogCollectionEntry => ({
    ...stored,
    unresolvedMembers: unresolvedMembers(stored.members, installed),
  });

  const conflict = (currentRevision: string): CanopyOperationError =>
    fail('conflict', 'This collection changed since it was read.', {
      code: codes.revisionConflict,
      retry: REFRESH,
      currentRevision,
    });

  const answerRecordable = (answer: InstallAnswer): boolean =>
    CatalogCollectionImportResultSchema.safeParse(answer).success &&
    isBoundedCanopyJsonValue(answer);

  const importInstall = async (
    params: Extract<
      Parameters<
        CoreCollectionEntryHandlers['instructions']['core.catalog.entry.import']
      >[0],
      { mode: 'install' }
    >,
    context: Parameters<
      CoreCollectionEntryHandlers['instructions']['core.catalog.entry.import']
    >[1],
  ): Promise<InstallAnswer> => {
    const targetOf = async (): Promise<
      CollectionEntryInstallRequest['target']
    > => {
      if ('create' in params.target) return { create: params.target.create };
      const id = storeIdOf(params.target.entryId);
      const read = await host.read(id, context.signal);
      if (context.signal.aborted) throw canopyCancelledError();
      if (read.status === 'missing') throw notFound();
      if (read.status === 'unreadable') throw unreadable();
      if (read.entry.revision !== params.target.expectedRevision)
        throw conflict(read.entry.revision);
      return { id, expectedRevision: params.target.expectedRevision };
    };
    const unclaimed = async (): Promise<boolean> =>
      (await runs.receiptState({
        kind: 'core.catalog.entry.import',
        context,
        params,
      })) === 'none';
    let fresh = await unclaimed();
    if (fresh)
      try {
        await targetOf();
      } catch (error) {
        if (context.signal.aborted || (await unclaimed())) throw error;
        fresh = false;
      }
    const installedFirst = fresh ? await readInstalled() : null;
    return runs.run({
      kind: 'core.catalog.entry.import',
      context,
      params,
      codes: CATALOG_COLLECTION_OPERATION_CODES.import,
      keyReused,
      decode: (outcome) => {
        const result = CatalogCollectionImportResultSchema.safeParse(outcome);
        return result.success && result.data.mode === 'install'
          ? result.data
          : null;
      },
      effect: async () => {
        if (context.signal.aborted) throw canopyCancelledError();
        const target = await targetOf();
        const installed = installedFirst ?? (await readInstalled());
        const answerOf = (
          entry: StoredCollectionEntry,
          parts: CollectionEntryInstallParts,
          resolved: CatalogSelectionRefs,
        ): InstallAnswer => ({
          kind: 'collection',
          mode: 'install',
          entry: withUnresolved(entry, resolved),
          ...parts,
        });
        const resolvedAfter = (
          parts: CollectionEntryInstallParts,
        ): CatalogSelectionRefs => ({
          ...installed,
          skillRefs: [
            ...installed.skillRefs,
            ...parts.installedSkills.map((skill) => ({
              sourceId: 'custom:app',
              skillName: skill.localName,
            })),
          ],
        });
        let outcome: CollectionEntryInstall;
        try {
          outcome = await host.install({
            remoteId: params.remoteId,
            fromPublicShare: params.fromPublicShare,
            expectedContentHash: params.expectedContentHash,
            package: params.package,
            target,
            signal: context.signal,
            ...((): { deadlineAt?: number } => {
              const at = Date.parse(context.metadata.deadlineAt ?? '');
              return Number.isFinite(at) ? { deadlineAt: at } : {};
            })(),
            fits: (entry, parts) =>
              answerRecordable(answerOf(entry, parts, resolvedAfter(parts))),
          });
        } catch (error) {
          if (context.signal.aborted) throw canopyCancelledError();
          throw error;
        }
        if (outcome.status === 'conflict') {
          if (context.signal.aborted) throw canopyCancelledError();
          throw conflict(outcome.currentRevision);
        }
        if (outcome.status === 'refused') {
          if (
            context.signal.aborted &&
            outcome.refusal !== 'installRollbackIncomplete'
          )
            throw canopyCancelledError();
          throw INSTALL_REFUSALS[outcome.refusal]();
        }
        const { entry } = outcome;
        const parts: CollectionEntryInstallParts = {
          installedSkills: outcome.installedSkills,
          unmetRequirements: outcome.unmetRequirements,
          uninstalledResourceLabels: outcome.uninstalledResourceLabels,
          keptLocalFiles: outcome.keptLocalFiles,
        };
        const after = await options.installed().catch(() => null);
        const current = after && answerOf(entry, parts, after);
        return current && answerRecordable(current)
          ? current
          : answerOf(entry, parts, resolvedAfter(parts));
      },
    });
  };

  const written = (
    write: CollectionEntryWrite,
    installed: CatalogSelectionRefs,
  ): { entry: CatalogCollectionEntry } => {
    if (write.status === 'tooLarge') throw tooLarge();
    if (write.status === 'missing') throw notFound();
    if (write.status === 'unreadable') throw unreadable();
    if (write.status === 'conflict') throw conflict(write.currentRevision);
    if (write.status === 'ambiguousMembers')
      throw fail(
        'failed_precondition',
        "This edit changes MCP server connections that can't be told apart here. Edit the collection in the app.",
      );
    return { entry: withUnresolved(write.entry, installed) };
  };

  return {
    queries: {
      'core.catalog.entry.get': async (params, context) => {
        if (params.read === 'importReadiness') {
          const { deadlineAt } = context.metadata;
          const deadline =
            deadlineAt === undefined ? NaN : Date.parse(deadlineAt);
          const read = await host.readImportReadiness(
            params.remoteId,
            params.fromPublicShare,
            context.signal,
            Number.isNaN(deadline) ? undefined : deadline,
          );
          if (context.signal.aborted) throw canopyCancelledError();
          if (read.status === 'refused')
            throw READINESS_REFUSALS[read.refusal]();
          return { read: 'importReadiness', readiness: read.readiness };
        }
        if (params.read === 'management') {
          const management = await host.readManagement(
            storeIdOf(params.entryId),
          );
          if (management.status === 'missing') throw notFound();
          if (management.status === 'unreadable') throw unreadable();
          return management.status === 'found'
            ? {
                read: 'management',
                entryId: params.entryId,
                revision: management.revision,
              }
            : {
                read: 'management',
                entryId: params.entryId,
                storedBytesHash: management.storedBytesHash,
              };
        }
        const read = await host.read(storeIdOf(params.entryId));
        if (read.status === 'missing') throw notFound();
        if (read.status === 'unreadable') throw unreadable();
        return {
          read: 'entry',
          entry: withUnresolved(read.entry, await readInstalled()),
        };
      },
    },
    instructions: {
      'core.catalog.entry.upsert': async (params, context) => {
        if (params.sharedRevision !== null)
          throw notYet('Applying a shared collection revision');
        const draft: CollectionEntryDraft = {
          name: params.name.trim(),
          description: params.description,
          members: params.members,
        };
        const fresh =
          (await runs.receiptState({
            kind: 'core.catalog.entry.upsert',
            context,
            params,
          })) === 'none';
        if (fresh && params.entryId === null && !recordable(draft))
          throw tooLarge();
        const installedFirst = fresh ? await readInstalled() : null;
        return runs.run({
          kind: 'core.catalog.entry.upsert',
          context,
          params,
          codes: CATALOG_COLLECTION_OPERATION_CODES.upsert,
          keyReused,
          decode: (outcome) =>
            CatalogCollectionUpsertResultSchema.safeParse(outcome).data ?? null,
          effect: async () => {
            const installed = installedFirst ?? (await readInstalled());
            return params.entryId === null
              ? { entry: withUnresolved(await host.create(draft), installed) }
              : written(
                  await host.replace(
                    storeIdOf(params.entryId),
                    params.expectedRevision,
                    draft,
                    answerFits,
                  ),
                  installed,
                );
          },
        });
      },
      'core.catalog.entry.import': (params, context) => {
        if (params.mode === 'commit')
          return runs.run({
            kind: 'core.catalog.entry.import',
            context,
            params,
            codes: CATALOG_COLLECTION_OPERATION_CODES.import,
            keyReused,
            decode: (outcome) =>
              CatalogCollectionImportResultSchema.safeParse(outcome).data ??
              null,
            effect: async () => {
              const id = storeIdOf(params.entryId);
              if (context.signal.aborted) throw canopyCancelledError();
              const read = await host.read(id);
              if (context.signal.aborted) throw canopyCancelledError();
              if (read.status === 'missing') throw notFound();
              if (read.status === 'unreadable') throw unreadable();
              if (read.entry.revision !== params.expectedRevision)
                throw conflict(read.entry.revision);
              if (read.entry.members.mcpServers.length > 0)
                throw COMMIT_REFUSALS.packageBlocked();
              pruneAnalyzed();
              const made = analyzedBy.get(params.analysisId);
              if (made?.id !== id) throw COMMIT_REFUSALS.analysisNotFound();
              if (made.revision !== params.expectedRevision)
                throw COMMIT_REFUSALS.packageStale();
              if (made.blocked) throw COMMIT_REFUSALS.packageBlocked();
              let committed: CollectionEntryCommit;
              try {
                committed = await host.commit({
                  analysisId: params.analysisId,
                  selectedOptionalResourceIds:
                    params.selectedOptionalResourceIds,
                  accountId: made.accountId,
                  signal: context.signal,
                });
              } catch (error) {
                if (context.signal.aborted) throw canopyCancelledError();
                throw error;
              }
              if (committed.status === 'refused') {
                if (context.signal.aborted) throw canopyCancelledError();
                throw COMMIT_REFUSALS[committed.refusal]();
              }
              return {
                kind: 'collection' as const,
                mode: 'commit' as const,
                package: committed.package,
                committedPackageUploadId: committed.uploadId,
              };
            },
          });
        if (params.mode === 'install') return importInstall(params, context);
        if (
          params.dismissedInvocations !== undefined &&
          !storableDismissals(params.dismissedInvocations)
        )
          throw fail(
            'invalid_argument',
            `Dismiss at most ${PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS} invocations, each one the analysis offered.`,
          );
        return runs.run({
          kind: 'core.catalog.entry.import',
          context,
          params,
          codes: CATALOG_COLLECTION_OPERATION_CODES.import,
          keyReused,
          decode: (outcome) =>
            CatalogCollectionImportResultSchema.safeParse(outcome).data ?? null,
          effect: () => {
            const id = storeIdOf(params.entryId);
            return inTurn(id, async () => {
              if (context.signal.aborted) throw canopyCancelledError();
              const read = await host.read(id);
              if (context.signal.aborted) throw canopyCancelledError();
              if (read.status === 'missing') throw notFound();
              if (read.status === 'unreadable') throw unreadable();
              if (read.entry.revision !== params.expectedRevision)
                throw conflict(read.entry.revision);
              const { members } = read.entry;
              const blocked = mcpShareBlocked(members);
              if (blocked)
                return {
                  kind: 'collection' as const,
                  mode: 'analyze' as const,
                  analysis: blocked,
                };
              if (!documentNamesMembers(params.document, members))
                throw fail(
                  'failed_precondition',
                  "The share document doesn't match this collection's members.",
                  { code: codes.entryInvalid },
                );
              if (context.signal.aborted) throw canopyCancelledError();
              const accountBefore = await host.signedInAccountId();
              if (context.signal.aborted) throw canopyCancelledError();
              const analysis = await host.analyze({
                id,
                members,
                document: params.document,
                ...(params.dismissedInvocations !== undefined
                  ? { dismissedInvocations: params.dismissedInvocations }
                  : {}),
              });
              const accountAfter = await host.signedInAccountId();
              const accountId =
                accountBefore === accountAfter ? accountBefore : null;
              if (context.signal.aborted) {
                await host.dropAnalysis(analysis.analysisId);
                throw canopyCancelledError();
              }
              const result = {
                kind: 'collection' as const,
                mode: 'analyze' as const,
                analysis,
              };
              if (
                !CatalogCollectionImportResultSchema.safeParse(result).success
              ) {
                await host.dropAnalysis(analysis.analysisId);
                throw fail('internal', "This analysis can't be answered.");
              }
              if (!isBoundedCanopyJsonValue(result)) {
                await host.dropAnalysis(analysis.analysisId);
                throw fail(
                  'resource_exhausted',
                  'This analysis is too large to record.',
                );
              }
              analyzedBy.set(analysis.analysisId, {
                id,
                revision: read.entry.revision,
                blocked: analysis.state === 'blocked',
                expiresAt: Date.parse(analysis.expiresAt),
                accountId,
              });
              pruneAnalyzed();
              return result;
            });
          },
        });
      },
      'core.catalog.entry.delete': (params, context) =>
        runs.run({
          kind: 'core.catalog.entry.delete',
          context,
          params,
          codes: CATALOG_COLLECTION_OPERATION_CODES.delete,
          keyReused,
          decode: (outcome) =>
            CatalogCollectionDeleteResultSchema.safeParse(outcome).data ?? null,
          effect: async () => {
            const id = storeIdOf(params.entryId);
            const removal =
              'expectedStoredBytesHash' in params
                ? await host.deleteCorrupt(id, params.expectedStoredBytesHash)
                : await host.delete(id, params.expectedRevision);
            if (removal.status === 'missing') throw notFound();
            if (removal.status === 'unreadable') throw unreadable();
            if (removal.status === 'conflict')
              throw conflict(removal.currentRevision);
            if (removal.status === 'changed')
              throw fail(
                'conflict',
                'This collection changed since it was read.',
                {
                  code: codes.revisionConflict,
                  retry: REFRESH,
                },
              );
            return {
              kind: 'collection' as const,
              entryId: params.entryId,
              deleted: true as const,
            };
          },
        }),
    },
  };
}
