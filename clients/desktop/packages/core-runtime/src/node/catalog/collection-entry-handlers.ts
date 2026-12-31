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

/** A stored local collection as the host reads it; core adds the unresolved members. */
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

/**
 * What a delete needs (`read: "management"`): the revision of any stored
 * collection, or the hash of the stored bytes of one that cannot be read.
 * `unreadable` when even its bytes cannot be read.
 */
export type CollectionEntryManagement =
  | { status: 'found'; revision: string }
  | { status: 'corrupt'; storedBytesHash: string }
  | { status: 'missing' }
  | { status: 'unreadable' };

/** `changed` when the stored bytes changed and still cannot be read. */
export type CollectionEntryCorruptRemoval =
  | CollectionEntryRemoval
  | { status: 'changed' };

/** What analyze packages, and the share document it is for (CAN-4170 PR 4a). */
export interface CollectionEntryAnalysisRequest {
  id: string;
  /** The stored members the document was checked against. */
  members: CatalogCollectionMembers;
  document: CatalogCollectionShareDocument;
  /** Left out, the saved dismissals apply; a list replaces them. */
  dismissedInvocations?: CatalogCollectionInvocationDismissal[];
}

/** A commit's upload of an analysis it made (CAN-4170 PR 4c). */
export interface CollectionEntryCommitRequest {
  analysisId: string;
  selectedOptionalResourceIds: string[];
  /** The account the analysis was made under; null when none was signed in. */
  accountId: string | null;
  /** The caller's abort; the upload stops before its next request. */
  signal: AbortSignal;
}

/** Why a host refused a commit; the handler answers each with its code. */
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

/** Why a host couldn't read a shared collection's readiness (PR 4b-1). */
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

/** An install's answer (CAN-4170 PR 4d). */
type InstallAnswer = Extract<
  Awaited<
    ReturnType<
      CoreCollectionEntryHandlers['instructions']['core.catalog.entry.import']
    >
  >,
  { mode: 'install' }
>;

/** What an install answers besides its entry. */
export type CollectionEntryInstallParts = Omit<
  InstallAnswer,
  'kind' | 'mode' | 'entry'
>;

/** A shared collection's package to install, pinned to what its caller read. */
export interface CollectionEntryInstallRequest {
  remoteId: string;
  fromPublicShare: boolean;
  /** The share's content hash the caller read; a moved share is refused. */
  expectedContentHash: string;
  package: { version: 1; digest: string };
  target:
    | { create: { name: string; description: string } }
    | { id: string; expectedRevision: string };
  /** The caller's abort; the install rolls back until its final save. */
  signal: AbortSignal;
  /** The request's deadline (epoch ms), when it has one (CAN-9911). */
  deadlineAt?: number;
  /** Whether the ledger can record this answer; checked before the final save. */
  fits(
    entry: StoredCollectionEntry,
    parts: CollectionEntryInstallParts,
  ): boolean;
}

/** Why a host refused an install; it wrote nothing it kept. */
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

/** A stored config as main's store and the daemon's read it (CAN-9911 S-E2). */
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

/** The stored entry, or null when the contract can't carry it. */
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

/**
 * The contract's MCP member has no `owner` (an organization's connection), so
 * a replace maps each member onto a stored ref with the same ids, in stored
 * order, and keeps that ref whole. Null when an edit changes how many members
 * share ids with an organization's ref: which ref it means, or whose a new
 * one is, can't be known.
 */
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

/** The local collection store behind `core.catalog.entry.*` (CAN-4170 PR 3b). */
export interface CoreCollectionEntryHost {
  /**
   * A config that exists but can't be read is `unreadable`, never `missing`.
   * `signal` stops its hosted reads and receipt refresh once aborted
   * (CAN-4170 PR 4d); the caller checks it after the read.
   */
  read(id: string, signal?: AbortSignal): Promise<CollectionEntryRead>;
  create(draft: CollectionEntryDraft): Promise<StoredCollectionEntry>;
  /**
   * Replaces at `expectedRevision`, keeping provenance and the share link;
   * `ambiguousMembers` when the edit changes MCP members the store can't tell
   * apart, and `tooLarge` when the entry it would write fails `fits`, so it
   * writes nothing.
   */
  replace(
    id: string,
    expectedRevision: string,
    draft: CollectionEntryDraft,
    fits?: (entry: StoredCollectionEntry) => boolean,
  ): Promise<CollectionEntryWrite>;
  /** Deletes only at `expectedRevision`; its members, shares and selections stay. */
  delete(id: string, expectedRevision: string): Promise<CollectionEntryRemoval>;
  /** The store's local management read, as delete makes it (CAN-4170 PR 3b-2a). */
  readManagement(id: string): Promise<CollectionEntryManagement>;
  /**
   * Deletes a collection that cannot be read, only while its stored bytes
   * still have `storedBytesHash`; `conflict` once it can be read again.
   */
  deleteCorrupt(
    id: string,
    storedBytesHash: string,
  ): Promise<CollectionEntryCorruptRemoval>;
  /** Analyzes the members into a package for the document; nothing is uploaded. */
  analyze(
    request: CollectionEntryAnalysisRequest,
  ): Promise<CatalogCollectionAnalysis>;
  /** Drops an analysis, so nothing can commit it. */
  dropAnalysis(analysisId: string): Promise<void>;
  /** The signed-in cloud account's id, read locally; null when none (PR 4c). */
  signedInAccountId(): Promise<string | null>;
  /** Uploads a live analysis's package under one cloud account (PR 4c). */
  commit(request: CollectionEntryCommitRequest): Promise<CollectionEntryCommit>;
  /**
   * What installing a shared collection needs here (PR 4b-1); it writes
   * nothing but the MCP status read's stale-token eviction (CAN-7919).
   * `deadlineAt` (epoch ms) is the request's deadline, when it has one.
   */
  readImportReadiness(
    remoteId: string,
    fromPublicShare: boolean,
    signal: AbortSignal,
    deadlineAt?: number,
  ): Promise<CollectionImportReadinessRead>;
  /**
   * Installs a shared collection's package (PR 4d) through the install the
   * import channel makes, after a live read of the share.
   */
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

/** The answer to each commit refusal (CAN-4170 PR 4c). */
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
  // The run records this refusal under its key, so only a new request (and
  // key) reaches the cloud again.
  remoteUnavailable: () =>
    fail('unavailable', 'The cloud catalog cannot be reached right now.', {
      code: codes.remoteUnavailable,
    }),
};

/** The answer to each install refusal (CAN-4170 PR 4d). */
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
  // Recorded under its key, like commit's, so only a new request retries.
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
  // PR-C's serialized checks ran out of time; nothing was written.
  checkTimedOut: () =>
    fail('unavailable', "Couldn't check the package in time. Try again."),
  // Another skill change took a folder name this install planned; there is
  // no `aborted` kind, so it is a conflict with no code.
  folderTaken: () =>
    fail('conflict', 'Another skill change got there first. Try again.'),
};

/** The answer to each readiness refusal (CAN-4170 PR 4b-1). */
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

/** How many analyses commit remembers the collection and revision of. */
const ANALYSIS_BINDINGS = 16;

/**
 * CAN-5898: whether the ledger can record this entry's answer with every
 * member unresolved, so a write is never made that its replay can't answer.
 */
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

/**
 * Whether a create's answer fits, with its revision, provenance and share at
 * their widest. A replace is checked on the entry it would write, under the
 * store's lock, since it keeps the stored provenance and share as they are.
 */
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

/**
 * CAN-4170 PR 4a: a collection with an MCP server member can't be shared,
 * so analyze answers it blocked before anything reads its connections.
 */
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

/**
 * CAN-4170 PR 4a: whether the dismissal store can save these, so a request it
 * would refuse mid-analysis is refused before the operation runs.
 */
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

/** A document item's kind and name, or null for an item no member can be. */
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

/**
 * CAN-4170 PR 4a: whether the share document's items name exactly the stored
 * members, as a multiset of kind and name. Names are the strongest identity
 * both sides carry without a catalog read; a document's portable sources map
 * to local ones only through the installed catalog.
 */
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

/** The members no installed skill, plugin or MCP server answers, in member order. */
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

/**
 * `core.catalog.entry.get`, `upsert` and `delete` for local collections
 * (CAN-4170 PR 3b-1), `get` `read: "importReadiness"` (PR 4b-1), and
 * `import` modes `analyze` (PR 4a), `commit` (PR 4c) and `install` (PR 4d).
 * Shared updates arrive in PR 5 and answer `capability_unavailable` until
 * then.
 */
export function createCoreCollectionEntryHandlers(options: {
  host: CoreCollectionEntryHost;
  runs: CatalogMutationRuns;
  /** The installed skills, plugins and MCP servers members resolve against. */
  installed: () => Promise<CatalogSelectionRefs>;
}): CoreCollectionEntryHandlers {
  const { host, runs } = options;
  // One analysis of a collection at a time, from its read to its answer: the
  // analyzer keeps only the newest request's dismissals for a collection, and
  // a request that waited must read the revision it then analyzes.
  const analyzing = new Map<string, Promise<unknown>>();
  // The collection and revision each answered analysis was made over, so a
  // commit uploads only this collection's analysis of the revision it names.
  // shortcut: in memory like the analyses themselves, so a restart forgets
  // both; upgrade if analyses persist.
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

  // An install answer the operation ledger can record (CAN-5898).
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
    // Reads an existing target as entry.get does, before any cloud read, and
    // refuses a stale revision.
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
    // A new key reads the installed catalog before admission, as upsert does,
    // so a failed read refuses with nothing written. It checks the target
    // first, so a stale request never builds the catalog.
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
        // A same-key install admitted during the read (its commit may be
        // what moved the revision): join or replay it instead.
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
        // Read again once admitted: this check is the one that counts.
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
        // What the size check expects to resolve once the install is saved:
        // the inventory read before it (an install enables no MCP server),
        // plus its skills.
        const resolvedAfter = (
          parts: CollectionEntryInstallParts,
        ): CatalogSelectionRefs => ({
          ...installed,
          skillRefs: [
            ...installed.skillRefs,
            ...parts.installedSkills.map((skill) => ({
              // The source every package install writes its skills under.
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
            // CAN-5898: the answer success records must fit.
            // shortcut: install refuses shares whose unmet requirement exceeds the shared schema caps (readiness still answers them); widen or truncate if real shares hit it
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
          // An incomplete rollback is answered even after a cancel.
          if (
            context.signal.aborted &&
            outcome.refusal !== 'installRollbackIncomplete'
          )
            throw canopyCancelledError();
          throw INSTALL_REFUSALS[outcome.refusal]();
        }
        // After the final save the install is answered, even if the caller
        // left: its skills now resolve.
        const { entry } = outcome;
        const parts: CollectionEntryInstallParts = {
          installedSkills: outcome.installedSkills,
          unmetRequirements: outcome.unmetRequirements,
          uninstalledResourceLabels: outcome.uninstalledResourceLabels,
          keptLocalFiles: outcome.keptLocalFiles,
        };
        // Every member, the install's own skills included, resolves as
        // entry.get reads it now, under the context current after the
        // install: one removed, disabled or hidden meanwhile is unresolved.
        // Read outside the skill lock, which the install has released.
        const after = await options.installed().catch(() => null);
        const current = after && answerOf(entry, parts, after);
        // shortcut: the install has committed, so a failed re-read, or an answer it would grow past the record cap, keeps the answer checked before the save; upgrade if either shows up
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
        // Only a new key meets the size bound: a recorded key replays (the
        // bound may have narrowed since), and a reused one is refused as such.
        // A replace meets it in the store, on the entry it would write.
        const fresh =
          (await runs.receiptState({
            kind: 'core.catalog.entry.upsert',
            context,
            params,
          })) === 'none';
        if (fresh && params.entryId === null && !recordable(draft))
          throw tooLarge();
        // A new key reads the installed catalog before admission, so a failed
        // read refuses with nothing written and stays retryable under its key.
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
              // The read authorizes as entry.get's does (which may read an installed
              // collection's hosted share), before any capability read or upload.
              const read = await host.read(id);
              if (context.signal.aborted) throw canopyCancelledError();
              if (read.status === 'missing') throw notFound();
              if (read.status === 'unreadable') throw unreadable();
              if (read.entry.revision !== params.expectedRevision)
                throw conflict(read.entry.revision);
              // A collection with an MCP server member can't be shared.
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
              // A finished upload is answered even if the caller has gone:
              // it can't be withdrawn, so its replay must answer it.
              if (committed.status === 'refused') {
                // A refusal after the caller left records the cancel it saw.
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
              // Cancelled while it waited: nothing is read or analyzed.
              if (context.signal.aborted) throw canopyCancelledError();
              // The read authorizes as entry.get's does; an MCP member is
              // refused after it and before anything reads its connections.
              const read = await host.read(id);
              // Cancelled during the read: record that, never a blocked answer.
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
              // The account a commit must upload under, read locally (no cloud
              // call) before and after the analysis: a switch in between
              // records none, so nothing made under one account uploads under
              // another.
              const accountBefore = await host.signedInAccountId();
              // The analyzer saves the request's dismissals.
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
              // A call the caller abandoned leaves nothing a commit could use.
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
