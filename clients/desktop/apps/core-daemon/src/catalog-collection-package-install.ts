import {
  installVerifiedSkillPackage,
  parseSkillSnapshot,
} from './catalog-skill-package-install';
import type {
  CollectionReceiptChannel,
  CollectionReservation,
} from './collection-receipt-channel';
import { resourceContextPolicy } from './resource-context-ports';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { createHash, randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyCancelledError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CollectionStoreRefusal,
  type CollectionStore,
} from '@canopy/core-runtime/node/catalog/collection-store';
import {
  projected,
  storedEntry,
  type CollectionEntryInstall,
  type CollectionEntryInstallParts,
  type CollectionEntryInstallRequest,
} from '@canopy/core-runtime/node/catalog/collection-entry-handlers';
import type { McpServerDiskRepository } from '@canopy/core-runtime/node/catalog/mcp-servers';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import {
  applyCloudAccountHeader,
  hasCloudAccountCredential,
  hasCloudAccountIdentityChanged,
  isGuestCloudAccount,
  type CloudAccountRecord,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import { readDaemonPluginCacheIndexPreflight } from './plugin-install-host';
import {
  pipelinePackageInstallOwnerKey,
  readCapabilityPackageInstalls,
  wireInstalledAt,
} from '@canopy/core-runtime/node/pipeline/package-installs/read';
import type { PipelinePackageInstallWriter } from '@canopy/core-runtime/node/pipeline/store/daemon';
import { ResourceContextRefusal } from '@canopy/core-runtime/node/workspace/resource-context-guard';
import { publicShareSnapshotApiPath } from '@canopy/protocol';
import {
  CATALOG_COLLECTION_ERROR_CODES,
  CatalogCollectionRevisionSchema,
  CatalogPackageManifestV1Schema,
  CatalogPluginMarketplacesLoadResultSchema,
  type CapabilityPackageInstallRecord,
  type CatalogCollectionApplySharedUpdateParams,
  type CatalogCollectionApplySharedUpdateResult,
  type SkillPackageInstallParams,
  type SkillPackageInstallResult,
  type CatalogCollectionPackageInstallParams,
  type CatalogCollectionPackageInstallResult,
  type CatalogCollectionStoreConfig,
  type CatalogPluginsCache,
} from '@canopy/protocol/canopy-core';
import {
  isLocalCollectionConfig,
  validateSharedCollectionDocument,
  type CollectionMcpRef,
  type CollectionPluginRef,
  type CollectionSkillRef,
  type SharedCollectionDocument,
} from '@canopy/protocol/collections';
import {
  CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
  canonicalizePipelinePackageManifest,
  capabilityPackageBindingKey,
  isPipelinePackageDigest,
  validatePipelinePackageManifest,
  type PipelinePackageEnvironmentRequirement,
  type PipelinePackageManifestV1,
  type PipelinePackageRef,
  type PipelinePackageResource,
} from '@canopy/protocol/pipelines';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  OFFICIAL_CODEX_MARKETPLACE_IDS,
  SHARED_PLUGIN_READER_VERSION,
  SHARED_PLUGIN_READER_VERSION_HEADER,
  buildShareablePluginRef,
  equivalentShareablePluginRefKeys,
  getShareablePluginRefKey,
  listedPluginName,
  normalizeGitHubRepoRef,
  normalizePinnedShareablePluginRef,
  sharedPluginMatches,
  sharedPluginNames,
  type PinnedShareablePluginRef,
  type PluginShareKeys,
  type ShareablePluginSource,
} from '@canopy/protocol/plugins';
import { probeRequirementInDaemon } from './pipeline-packages';

/**
 * Narrow daemon-side skill-store port passed by `daemon.ts` from the composed
 * `skill-store-host` bundle (CAN-9911 L5). Declared structurally here so no
 * Collection module imports `./skill-store-host` or `@canopy/core-runtime`'s
 * skill-store writer directly.
 */
export interface DaemonSkillCollectionPort {
  materializePackage(input: {
    readonly packageDigest: string;
    readonly pipelineContentHash: string;
    readonly resources: ReadonlyArray<{
      readonly id: string;
      readonly kind: 'standalone_skill' | 'other';
      readonly displayName: string;
      readonly tree: {
        readonly provider: 'claude' | 'codex';
        readonly rootName: string;
        readonly entries: ReadonlyArray<{
          readonly path: string;
          readonly sha256: string;
          readonly mode: 'regular' | 'execute';
        }>;
      } | null;
    }>;
    readonly expectedPrimaryHash?: string;
    readonly primarySkill: {
      readonly localName: string;
      readonly rootName: string;
    } | null;
    readonly reusableIds: readonly string[] | null;
    readonly requireNoPendingUninstall: boolean;
    readonly verifyStoredContext: boolean;
    readonly signal?: AbortSignal;
    readonly beforeCommit?: () => void;
    readonly verifiedBlobs?: ReadonlyMap<string, Buffer>;
    readonly beforePublish?: (
      folders: readonly {
        resourceId: string;
        localName: string;
        created: boolean;
      }[],
    ) => Promise<void>;
    readonly onRollbackIncomplete?: () => void;
    readonly checkLive?: () => void;
  }): Promise<{
    readonly supportingFileCount: number;
    readonly installedSkills: Array<{
      readonly name: string;
      readonly localName: string;
      readonly resourceId: string;
    }>;
    readonly uninstalledResourceLabels: string[];
    readonly keptLocalFiles: string[];
    readonly keptLocalFilesTruncated: boolean;
    readonly rollbackToken: string | null;
  }>;
  commitPackage?(rollbackToken: string): Promise<void>;
  rollbackPackage(
    rollbackToken: string,
    signal?: AbortSignal,
  ): Promise<{ readonly rolledBack: boolean }>;
  writeRawSkill(
    input: {
      skillName: string;
      rawSkill: string;
      sourceRemoteId?: string;
      publicShare?: {
        externalId: string;
        contentHash: string;
        collection?: { externalId: string; contentHash: string };
      };
      inCollection?: boolean;
    },
    signal?: AbortSignal,
    hooks?: {
      readonly beforeCommit?: () => Promise<void>;
      readonly deferAdopt?: boolean;
    },
  ): Promise<{
    readonly skillId: string;
    readonly skillName: string;
    readonly rawSkill?: string;
    readonly commit?: () => Promise<void>;
    readonly rollback?: () => Promise<void>;
  }>;
  installSkills(
    source: string,
    skillNames: string[],
    abort?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly success: boolean; readonly error?: string }>;
  loadSkills(): {
    readonly success: boolean;
    readonly data?: ReadonlyArray<{
      readonly sourceId: string;
      readonly name: string;
      readonly shareableSource?: ShareablePluginSource;
    }>;
  };
  readRawSkill(skillId: string, signal?: AbortSignal): Promise<string>;
}

/*
 * CAN-9911 L5: Collection capability package install and shared-update
 * orchestration on core-daemon.
 *
 * Uses only daemon-owned stores and ports:
 * - CollectionStore (`<data>/collections`)
 * - DaemonSkillCollectionPort (`<data>/skills`, single skill mutation queue)
 * - PipelinePackageInstallWriter (`<data>/pipeline-package-installs.json`, #14659)
 * - McpServerDiskRepository (`<data>/mcp-servers`)
 * - DaemonCloudAccountServices + DaemonCloudEndpoint (private & public HTTP)
 * - PluginReads + CoreCatalogPluginWriteHost (`plugins_cache` / marketplace CLIs)
 *
 * Blobs are downloaded, size- and SHA-256-verified in memory, and passed via
 * `verifiedBlobs` straight to `skillPort.materializePackage`, so core-daemon
 * never writes `<data>/pipeline-packages/v1` (which remains legacy electron_main).
 *
 * Under enforcement main conditionally binds the final revision over the
 * proven peer's lease before any publish. Without that responder we decline
 * before admission. Main also keeps a shared update's pinned `claude_plugin` revision
 * and an entry.import manifest's `model`/`ollama` requirement (pinned shared
 * plugin refs and model-gateway probes stay in main).
 */

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_BLOB_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BLOB_BYTES = 128 * 1024 * 1024;
const PACKAGE_API_PREFIX = '/api/v1';

const UNREADABLE = Symbol('unreadable');

type UpdateErrorCode =
  | 'invalid_payload'
  | 'not_found'
  | 'conflict'
  | 'permission_denied'
  | 'execution_failed';

interface CollectionPackageDownload {
  readonly digest: string;
  readonly manifest: PipelinePackageManifestV1;
}

export interface CapturedCollectionContextFence {
  readonly key: string;
  readonly enforced: boolean;
  readonly syncedAccountId: string | null;
  readonly assertCurrent: () => Promise<void>;
  readonly assertRemoteOwner: (
    owner: unknown,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly context: WorkspaceContext;
  readonly priorSource?: { remoteId: string; fromPublicShare: boolean };
  /**
   * Main's `assertStoredSkillContext` for an existing custom skill (by
   * receipt, reauthorizing its remote owner) under the captured context.
   */
  readonly assertStoredSkill: (
    localId: string,
    readRemoteOwner: (remoteId: string) => Promise<unknown>,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly onInvalidate?: (listener: () => void) => () => void;
}

export interface DaemonCollectionContextFence {
  capture(
    signal: AbortSignal,
    options?: {
      readonly localId?: string;
      readonly fromPublicShare?: boolean;
    },
  ): Promise<CapturedCollectionContextFence>;
}

interface BoundCloudAuth {
  readonly record: CloudAccountRecord;
  readonly accountId: string | null;
  readonly apiKey: string;
  readonly credentialGeneration: number;
}

export interface PrefetchedCollectionEntryInstall {
  readonly live: LiveCollectionShareSnapshot;
  readonly download: CollectionPackageDownload;
  readonly fence: CapturedCollectionContextFence;
  readonly boundAuth?: BoundCloudAuth;
}

interface LiveCollectionShareSnapshot {
  readonly contentHash: string;
  readonly collection: SharedCollectionDocument;
  readonly customSkills: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly rawSkill: string;
    readonly contentHash: string;
  }>;
  readonly package?: PipelinePackageRef;
  readonly owner?: unknown;
  readonly shareScope?: 'private' | 'team' | 'organization';
}

function sameReceiptOwner(
  a: LiveCollectionShareSnapshot,
  b: LiveCollectionShareSnapshot,
): boolean {
  const identity = (snapshot: LiveCollectionShareSnapshot): string =>
    JSON.stringify([
      resourceContextPolicy.classifyResourceOwner(snapshot.owner, {
        strict: true,
      }),
      isRecord(snapshot.owner) ? snapshot.owner.type : undefined,
      isRecord(snapshot.owner) ? snapshot.owner.id : undefined,
      snapshot.shareScope ?? 'private',
    ]);
  return identity(a) === identity(b);
}

class CloudHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly serverCode?: string,
    readonly requiredPackageVersion?: number,
  ) {
    super(message);
    this.name = 'CloudHttpError';
  }
}

class LocalOnlyCloudDeniedError extends Error {
  constructor(
    message = 'Hosted Cloud features are unavailable in local-only mode.',
  ) {
    super(message);
    this.name = 'LocalOnlyCloudDeniedError';
  }
}

class PipelinePackageInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PipelinePackageInvalidError';
  }
}

type CachedMarketplace = CatalogPluginsCache['marketplaces'][number];
type CachedPlugin = CachedMarketplace['plugins'][number];

function parseShareableGitHubSourceUrl(sourceUrl: string): string | undefined {
  const trimmed = sourceUrl.trim();
  const match = trimmed.match(
    /^(?:https?:\/\/(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?(?:\/)?$/i,
  );
  if (!match) return undefined;
  try {
    return normalizeGitHubRepoRef(`${match[1]}/${match[2]}`);
  } catch {
    return undefined;
  }
}

function pluginShareableRefKeys(
  plugin: CachedPlugin,
  marketplace: CachedMarketplace,
): PluginShareKeys | undefined {
  const ref = buildShareablePluginRef(
    plugin,
    marketplace,
    parseShareableGitHubSourceUrl,
  );
  if (ref === undefined || ref.type === 'skill') return undefined;
  if (ref.type === 'codex_plugin') {
    const keys = [getShareablePluginRefKey(ref)];
    return { listed: keys, all: keys };
  }
  const all = sharedPluginNames(plugin).flatMap((name) =>
    name.trim().length === 0
      ? []
      : equivalentShareablePluginRefKeys({ ...ref, plugin_name: name.trim() }),
  );
  return {
    listed: equivalentShareablePluginRefKeys({
      ...ref,
      plugin_name: listedPluginName(plugin).trim(),
    }),
    all: [...new Set(all)],
  };
}

function detailsHaveSkills(container: Record<string, unknown>): boolean {
  const details = isRecord(container.details) ? container.details : null;
  return Array.isArray(details?.skills) && details.skills.length > 0;
}

function cachedPluginHasSkills(plugin: CachedPlugin): boolean {
  if (detailsHaveSkills(plugin)) return true;
  const facets = isRecord(plugin.facets) ? plugin.facets : null;
  if (!facets) return false;
  for (const facet of Object.values(facets)) {
    if (isRecord(facet) && detailsHaveSkills(facet)) return true;
  }
  return false;
}

/**
 * True only when a cached plugin row already carries an explicit skill list
 * (either top-level `details.skills` or `facets.claude.details.skills`) AND
 * that list is empty. An uncached external listing without `details.skills`
 * returns `false` so Apply pre-declines before any write instead of discovering
 * skills late after materialization (CAN-9911 I-R2.2).
 */
function cachedPluginHasVerifiedNoSkills(plugin: CachedPlugin): boolean {
  if (cachedPluginHasSkills(plugin)) return false;
  const topDetails = isRecord(plugin.details) ? plugin.details : null;
  if (topDetails && Array.isArray(topDetails.skills)) return true;
  const facets = isRecord(plugin.facets) ? plugin.facets : null;
  const claude = facets && isRecord(facets.claude) ? facets.claude : null;
  const claudeDetails =
    claude && isRecord(claude.details) ? claude.details : null;
  return Boolean(claudeDetails && Array.isArray(claudeDetails.skills));
}

function externalPluginSource(plugin: CachedPlugin): {
  readonly present: boolean;
  readonly url?: string;
} {
  const pluginFacets = isRecord(plugin.facets) ? plugin.facets : null;
  const claudeFacet =
    pluginFacets && isRecord(pluginFacets.claude) ? pluginFacets.claude : null;
  const topExt = isRecord(plugin.externalSource) ? plugin.externalSource : null;
  const claudeExt =
    claudeFacet && isRecord(claudeFacet.externalSource)
      ? claudeFacet.externalSource
      : null;
  if (!topExt && !claudeExt) return { present: false };
  const url =
    typeof topExt?.url === 'string'
      ? topExt.url
      : typeof claudeExt?.url === 'string'
        ? claudeExt.url
        : undefined;
  return { present: true, ...(url !== undefined ? { url } : {}) };
}

function pluginIndexKey(
  kind: 'github' | 'marketplace',
  place: string,
  name: string,
): string {
  return [kind, place, name].map((part) => part.trim().toLowerCase()).join(':');
}

function marketplacePluginIndexKeys(
  marketplace: CachedMarketplace,
  names: readonly string[],
): string[] {
  const repository = parseShareableGitHubSourceUrl(marketplace.sourceUrl);
  const ids = OFFICIAL_CODEX_MARKETPLACE_IDS.has(marketplace.id)
    ? [...OFFICIAL_CODEX_MARKETPLACE_IDS]
    : [marketplace.id];
  return names.flatMap((name) => [
    ...ids.map((id) => pluginIndexKey('marketplace', id, name)),
    ...(repository === undefined
      ? []
      : [pluginIndexKey('github', repository, name)]),
  ]);
}

interface PluginCacheIndexPreflight {
  readonly sharedUnknown: boolean;
  readonly shared: ReadonlyMap<string, { readonly hasRevision: boolean }>;
}

async function readPluginCacheIndexPreflight(
  dataRoot: string,
): Promise<PluginCacheIndexPreflight> {
  return readDaemonPluginCacheIndexPreflight(dataRoot);
}

function parseAndVerifyPipelinePackage(
  manifestValue: unknown,
  expectedDigest: string,
): PipelinePackageManifestV1 {
  const parsed = CatalogPackageManifestV1Schema.safeParse(manifestValue);
  if (!parsed.success) {
    throw new PipelinePackageInvalidError(
      'Invalid pipeline package manifest schema.',
    );
  }
  const validation = validatePipelinePackageManifest(parsed.data);
  if (!validation.ok) {
    throw new PipelinePackageInvalidError(
      `Invalid pipeline package: ${validation.errors.join('; ')}`,
    );
  }
  const digest = `pp:v1:${createHash('sha256')
    .update(canonicalizePipelinePackageManifest(parsed.data))
    .digest('base64url')}`;
  if (!isPipelinePackageDigest(expectedDigest) || expectedDigest !== digest) {
    throw new PipelinePackageInvalidError('Pipeline package digest mismatch');
  }
  return parsed.data;
}

class CloudAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudAccessDeniedError';
  }
}

class CloudUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudUnavailableError';
  }
}

class PackageInstallDeclinedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackageInstallDeclinedError';
  }
}

class EntryTooLargeError extends Error {
  constructor() {
    super('This collection is too large to record.');
    this.name = 'EntryTooLargeError';
  }
}

class SharedUpdateFailureError extends Error {
  constructor(
    readonly updateCode: UpdateErrorCode,
    message: string,
    readonly partialResourceEffects: readonly string[] = [],
  ) {
    super(message);
    this.name = 'SharedUpdateFailureError';
  }
}

export interface DaemonCollectionPackageServiceOptions {
  readonly receipts?: CollectionReceiptChannel;
  readonly store: CollectionStore;
  readonly dataRoot: string;
  readonly cloudAccount?: DaemonCloudAccountServices;
  readonly cloud?: DaemonCloudEndpoint;
  readonly fetch?: typeof globalThis.fetch;
  readonly mcpServerRepository?: McpServerDiskRepository;
  readonly skillPort?: DaemonSkillCollectionPort;
  readonly packageInstallWriter?: PipelinePackageInstallWriter;
  readonly pluginReads?: RuntimeModule;
  readonly pluginWriteHost?: Partial<CoreCatalogPluginWriteHost>;
  readonly canInstallBuiltInPlugin?: (request: {
    readonly marketplaceId: string;
    readonly pluginName: string;
    readonly providers: readonly ('claude' | 'codex')[];
  }) => Promise<boolean>;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly githubToken?: () => Promise<string | null>;
  readonly contextFence?: DaemonCollectionContextFence;
}

export interface DaemonCollectionPackageService {
  installSkillPackage(
    params: SkillPackageInstallParams,
    context: CanopyHandlerContext,
  ): Promise<SkillPackageInstallResult>;
  installPackage(
    params: CatalogCollectionPackageInstallParams,
    context: CanopyHandlerContext,
  ): Promise<CatalogCollectionPackageInstallResult>;
  preflightInstallEntry(
    request: {
      readonly remoteId: string;
      readonly fromPublicShare: boolean;
      readonly expectedContentHash: string;
      readonly package: PipelinePackageRef;
      readonly targetLocalId?: string;
    },
    context: CanopyHandlerContext,
  ): Promise<PrefetchedCollectionEntryInstall>;
  installEntry(
    request: CollectionEntryInstallRequest,
    context: CanopyHandlerContext,
    prefetched: PrefetchedCollectionEntryInstall,
  ): Promise<CollectionEntryInstall>;
  applySharedUpdate(
    params: CatalogCollectionApplySharedUpdateParams,
    context: CanopyHandlerContext,
  ): Promise<CatalogCollectionApplySharedUpdateResult>;
}

function sha256Text(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function sha256Buffer(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type RevisedStoredCollection = CatalogCollectionStoreConfig & {
  revision: string;
};

function isRevised(
  collection: CatalogCollectionStoreConfig,
): collection is RevisedStoredCollection {
  return CatalogCollectionRevisionSchema.safeParse(collection.revision).success;
}

function decline(message: string): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    retry: { kind: 'never' },
  });
}

async function readStoredCollection(
  store: CollectionStore,
  id: string,
): Promise<RevisedStoredCollection | null | typeof UNREADABLE> {
  let read = (await store.readConfig(id, false)).read;
  if (read.status === 'missing') read = (await store.readConfig(id, true)).read;
  if (read.status === 'missing') return null;
  if (read.status === 'failed') return UNREADABLE;
  const revision = CatalogCollectionRevisionSchema.safeParse(
    read.collection.revision,
  );
  return revision.success
    ? { ...read.collection, revision: revision.data }
    : UNREADABLE;
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

const MAX_SERVER_ERROR_MESSAGE_CHARS = 512;

function sanitizeCloudErrorText(text: string, boundApiKey?: string): string {
  let sanitized = text;
  if (boundApiKey && boundApiKey.length > 0) {
    sanitized = sanitized.split(boundApiKey).join('[redacted]');
  }
  sanitized = sanitized
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bAuthorization\s*:\s*[^\s,;]+/gi, 'Authorization: [redacted]')
    .replace(/\bcsk_[A-Za-z0-9._~+/=-]+/gi, '[redacted]');
  return sanitized.length > MAX_SERVER_ERROR_MESSAGE_CHARS
    ? `${sanitized.slice(0, MAX_SERVER_ERROR_MESSAGE_CHARS)}…`
    : sanitized;
}

function extractServerError(
  body: unknown,
  boundApiKey?: string,
): {
  message?: string;
  code?: string;
  requiredPackageVersion?: number;
  supportedVersions?: number[];
} {
  if (!isRecord(body)) return {};
  const errorObj = isRecord(body.error) ? body.error : body;
  const rawMessage =
    typeof errorObj.message === 'string'
      ? errorObj.message
      : typeof body.message === 'string'
        ? body.message
        : typeof body.error === 'string'
          ? body.error
          : undefined;
  const message =
    rawMessage !== undefined
      ? sanitizeCloudErrorText(rawMessage, boundApiKey)
      : undefined;
  const code =
    typeof errorObj.code === 'string'
      ? errorObj.code
      : typeof body.code === 'string'
        ? body.code
        : undefined;
  const rawRequired =
    typeof errorObj.requiredPackageVersion === 'number'
      ? errorObj.requiredPackageVersion
      : typeof body.requiredPackageVersion === 'number'
        ? body.requiredPackageVersion
        : undefined;
  const requiredPackageVersion =
    rawRequired !== undefined && Number.isInteger(rawRequired)
      ? rawRequired
      : undefined;
  const rawVersions = Array.isArray(errorObj.supportedVersions)
    ? errorObj.supportedVersions
    : Array.isArray(body.supportedVersions)
      ? body.supportedVersions
      : undefined;
  const supportedVersions = rawVersions?.filter(
    (entry): entry is number =>
      typeof entry === 'number' && Number.isInteger(entry),
  );
  return {
    ...(message !== undefined ? { message } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(requiredPackageVersion !== undefined ? { requiredPackageVersion } : {}),
    ...(supportedVersions !== undefined ? { supportedVersions } : {}),
  };
}

function parsePackageDownload(raw: unknown): CollectionPackageDownload {
  if (!isRecord(raw)) {
    throw new PipelinePackageInvalidError(
      'Collection package response is not an object.',
    );
  }
  const digest = raw.digest;
  if (typeof digest !== 'string') {
    throw new PipelinePackageInvalidError(
      'Collection package metadata is malformed.',
    );
  }
  const manifest = parseAndVerifyPipelinePackage(raw.manifest, digest);
  return { digest, manifest };
}

function subjectResources(
  manifest: PipelinePackageManifestV1,
): PipelinePackageResource[] {
  const byId = new Map(
    manifest.resources.map((resource) => [resource.id, resource]),
  );
  const rootIds =
    manifest.bindings.find(
      (binding) =>
        capabilityPackageBindingKey(binding) ===
        CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    )?.resourceIds ?? [];
  const seen = new Set<string>();
  const pending = [...rootIds];
  const resolved: PipelinePackageResource[] = [];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const resource = byId.get(id);
    if (!resource) continue;
    resolved.push(resource);
    pending.push(...resource.dependencyResourceIds);
  }
  return resolved;
}

function preferredTree(
  resource: PipelinePackageResource,
): PipelinePackageResource['trees'][number] | undefined {
  return (
    resource.trees.find((tree) => tree.provider === 'claude') ??
    resource.trees[0]
  );
}

function normalizeServerName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

const INVALID_PLUGIN_PIN =
  'The shared Collection names a plugin version that is not valid.';

function pinnedSnapshotDocument(raw: unknown): SharedCollectionDocument {
  const document = validateSharedCollectionDocument(raw);
  const rawItems: unknown[] =
    isRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
  const pins = new Map<string, string>();
  const items = document.items.map((item, index) => {
    const rawItem = rawItems[index];
    if (
      !isRecord(rawItem) ||
      !('revision' in rawItem) ||
      rawItem.revision === undefined
    ) {
      return item;
    }
    let pinned: PinnedShareablePluginRef;
    try {
      pinned = normalizePinnedShareablePluginRef(rawItem);
    } catch {
      throw new SharedUpdateFailureError('conflict', INVALID_PLUGIN_PIN);
    }
    if (
      item.type !== 'claude_plugin' ||
      pinned.type !== 'claude_plugin' ||
      pinned.revision === undefined
    ) {
      throw new SharedUpdateFailureError('conflict', INVALID_PLUGIN_PIN);
    }
    const { revision, ...ref } = pinned;
    const key = getShareablePluginRefKey(ref);
    const earlier = pins.get(key);
    if (
      key !== getShareablePluginRefKey(item) ||
      (earlier !== undefined && earlier !== revision)
    ) {
      throw new SharedUpdateFailureError('conflict', INVALID_PLUGIN_PIN);
    }
    pins.set(key, revision);
    return { ...item, revision };
  });
  return { ...document, items };
}

function pinFingerprint(collection: SharedCollectionDocument): string {
  return JSON.stringify(
    collection.items.map((item) =>
      item.type === 'claude_plugin' ? (item.revision ?? null) : null,
    ),
  );
}

interface CollectionPluginResource {
  readonly label: string;
  readonly kind: 'skills' | 'commands';
  readonly pluginName: string;
}

const PLUGIN_RESOURCE_KINDS: Partial<
  Record<PipelinePackageResource['kind'], CollectionPluginResource['kind']>
> = { plugin_skill: 'skills', plugin_command: 'commands' };

function pluginResourcesOf(
  resources: readonly PipelinePackageResource[],
  labels: readonly string[],
): CollectionPluginResource[] {
  return labels.flatMap((label) => {
    const items: CollectionPluginResource[] = [];
    for (const resource of resources) {
      if (
        resource.kind === 'standalone_skill' ||
        resource.displayName !== label
      ) {
        continue;
      }
      const kind = PLUGIN_RESOURCE_KINDS[resource.kind];
      const ref = resource.installedItemRef;
      if (kind === undefined || ref?.kind !== 'plugin') return [];
      items.push({ label, kind, pluginName: ref.pluginName });
    }
    return items;
  });
}

function pluginListedLabels(plugin: CachedPlugin): Set<string> {
  const labels = new Set<string>();
  const facets = isRecord(plugin.facets) ? plugin.facets : null;
  const providerSupport = isRecord(plugin.providerSupport)
    ? plugin.providerSupport
    : null;
  const claude = facets && isRecord(facets.claude) ? facets.claude : null;
  const claudeDetails =
    claude && isRecord(claude.details) ? claude.details : null;
  if (providerSupport?.claude === 'native' && claudeDetails) {
    const claudeSkills = Array.isArray(claudeDetails.skills)
      ? claudeDetails.skills
      : [];
    for (const skill of claudeSkills) {
      if (
        isRecord(skill) &&
        typeof skill.name === 'string' &&
        skill.userInvocable !== false
      ) {
        labels.add(`/${plugin.name}:${skill.name}`);
      }
    }
    const claudeCommands = Array.isArray(claudeDetails.commands)
      ? claudeDetails.commands
      : [];
    for (const command of claudeCommands) {
      if (isRecord(command) && typeof command.name === 'string') {
        labels.add(`/${command.name}`);
      }
    }
  }
  if (providerSupport?.codex === 'none') return labels;
  const codex = facets && isRecord(facets.codex) ? facets.codex : null;
  const codexDetails = codex && isRecord(codex.details) ? codex.details : null;
  const codexCompat =
    facets && isRecord(facets.codexCompatibility)
      ? facets.codexCompatibility
      : null;
  let facetName = plugin.name;
  let codexSkills: unknown[] = [];
  if (codexDetails && Array.isArray(codexDetails.skills)) {
    if (codex && typeof codex.name === 'string' && codex.name.length > 0) {
      facetName = codex.name;
    }
    codexSkills = codexDetails.skills;
  } else if (
    plugin.codexCompatDisabled !== true &&
    claudeDetails &&
    Array.isArray(claudeDetails.skills)
  ) {
    const compatFacet = codexCompat ?? claude;
    if (
      compatFacet &&
      typeof compatFacet.name === 'string' &&
      compatFacet.name.length > 0
    ) {
      facetName = compatFacet.name;
    }
    codexSkills = claudeDetails.skills;
  }
  for (const skill of codexSkills) {
    if (isRecord(skill) && typeof skill.name === 'string') {
      labels.add(`$${facetName}:${skill.name}`);
    }
  }
  return labels;
}

function parseCustomSkills(
  raw: unknown,
): LiveCollectionShareSnapshot['customSkills'] {
  if (!Array.isArray(raw)) return [];
  const skills: Array<{
    id: string;
    name: string;
    rawSkill: string;
    contentHash: string;
  }> = [];
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      typeof item.rawSkill !== 'string' ||
      typeof item.contentHash !== 'string'
    ) {
      throw new SharedUpdateFailureError(
        'conflict',
        'A custom skill snapshot is malformed.',
      );
    }
    skills.push({
      id: item.id,
      name: item.name,
      rawSkill: item.rawSkill,
      contentHash: item.contentHash,
    });
  }
  return skills;
}

function parseOptionalPackageRef(raw: unknown): PipelinePackageRef | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    typeof raw.digest !== 'string' ||
    !/^pp:v1:[A-Za-z0-9_-]{43}$/.test(raw.digest)
  ) {
    throw new SharedUpdateFailureError(
      'conflict',
      'The Collection package reference is malformed.',
    );
  }
  return { version: 1, digest: raw.digest };
}

function updateErrorCodeToProtocol(
  code: UpdateErrorCode,
): (typeof CATALOG_COLLECTION_SHARED_UPDATE_ERROR_CODES_MAP)[UpdateErrorCode] {
  return CATALOG_COLLECTION_SHARED_UPDATE_ERROR_CODES_MAP[code];
}

const CATALOG_COLLECTION_SHARED_UPDATE_ERROR_CODES_MAP = {
  invalid_payload: 'core.catalog.collection.sharedUpdate.invalidPayload',
  not_found: 'core.catalog.collection.sharedUpdate.notFound',
  conflict: 'core.catalog.collection.sharedUpdate.conflict',
  permission_denied: 'core.catalog.collection.sharedUpdate.permissionDenied',
  execution_failed: 'core.catalog.collection.sharedUpdate.executionFailed',
} as const;

function updateErrorCodeToKind(
  code: UpdateErrorCode,
):
  | 'invalid_argument'
  | 'not_found'
  | 'conflict'
  | 'permission_denied'
  | 'failed_precondition' {
  switch (code) {
    case 'invalid_payload':
      return 'invalid_argument';
    case 'not_found':
      return 'not_found';
    case 'conflict':
      return 'conflict';
    case 'permission_denied':
      return 'permission_denied';
    case 'execution_failed':
      return 'failed_precondition';
  }
}

export function createDaemonCollectionPackageService(
  options: DaemonCollectionPackageServiceOptions,
): DaemonCollectionPackageService {
  const fetcher = options.fetch ?? globalThis.fetch;
  const env = options.environment ?? process.env;
  const activeUpdates = new Map<
    string,
    {
      revision: string;
      result: Promise<CatalogCollectionApplySharedUpdateResult>;
      waiters: number;
      controller: AbortController;
    }
  >();

  const drainingUpdates = new Map<string, Promise<void>>();

  async function captureContext(
    signal: AbortSignal,
    opts?: { readonly localId?: string; readonly fromPublicShare?: boolean },
  ): Promise<CapturedCollectionContextFence> {
    if (!options.contextFence) {
      if (options.cloud) {
        throw new PackageInstallDeclinedError(
          'Workspace context guard is not attached on this daemon.',
        );
      }
      return {
        key: 'unscoped',
        enforced: false,
        syncedAccountId: null,
        assertCurrent: () => Promise.resolve(),
        assertRemoteOwner: () => Promise.resolve(),
        context: { kind: 'personal' },
        assertStoredSkill: () => Promise.resolve(),
      };
    }
    return options.contextFence.capture(signal, opts);
  }

  async function capturePrivateAuth(
    fence: CapturedCollectionContextFence,
  ): Promise<BoundCloudAuth> {
    if (!options.cloud) {
      throw new LocalOnlyCloudDeniedError();
    }
    if (!options.cloudAccount) {
      throw new PackageInstallDeclinedError(
        'Cloud account authority is not attached on this daemon.',
      );
    }
    const read = await options.cloudAccount.authority.read();
    if (read.kind !== 'ok') {
      throw new CloudUnavailableError(
        'The cloud account service is unavailable.',
      );
    }
    if (
      read.sessionExpired ||
      read.credentialRefused ||
      !read.record ||
      isGuestCloudAccount(read.record) ||
      !hasCloudAccountCredential(read.record)
    ) {
      throw new CloudAccessDeniedError(
        'Sign in to install or update a private shared Collection.',
      );
    }
    const custodyAccountId = read.record.accountId ?? null;
    if (
      fence.enforced &&
      (custodyAccountId !== fence.syncedAccountId || !custodyAccountId)
    ) {
      await fence.assertCurrent();
      throw new PackageInstallDeclinedError(
        'Cloud account custody has not reached the daemon yet.',
      );
    }
    return {
      record: read.record,
      accountId: custodyAccountId,
      apiKey: read.record.apiKey,
      credentialGeneration: read.credentialGeneration,
    };
  }

  async function assertBoundAuthCurrent(
    bound: BoundCloudAuth | undefined,
    fence?: CapturedCollectionContextFence,
  ): Promise<void> {
    if (!bound || !options.cloudAccount) return;
    const read = await options.cloudAccount.authority.read();
    if (read.kind !== 'ok') {
      throw new CloudUnavailableError(
        'The cloud account service is unavailable.',
      );
    }
    if (
      read.sessionExpired ||
      read.credentialRefused ||
      !read.record ||
      isGuestCloudAccount(read.record) ||
      !hasCloudAccountCredential(read.record) ||
      read.record.apiKey !== bound.apiKey ||
      read.credentialGeneration !== bound.credentialGeneration ||
      hasCloudAccountIdentityChanged(bound.record, read.record)
    ) {
      throw new ResourceContextRefusal('context-mismatch', false);
    }
    if (
      fence?.enforced &&
      (read.record.accountId ?? null) !== fence.syncedAccountId
    ) {
      throw new ResourceContextRefusal('access-removed', true);
    }
  }

  async function writeCollectionFenced(
    collection: CatalogCollectionStoreConfig,
    expected:
      | { readonly kind: 'absent' }
      | { readonly kind: 'revision'; readonly revision: string },
    fence: CapturedCollectionContextFence,
    boundAuth: BoundCloudAuth | undefined,
    callerSignal?: AbortSignal,
    reservation?: CollectionReservation,
  ): Promise<Awaited<ReturnType<CollectionStore['write']>>> {
    const fenceController = new AbortController();
    let invalidated = false;
    const off = fence.onInvalidate?.(() => {
      invalidated = true;
      fenceController.abort();
    });
    try {
      callerSignal?.throwIfAborted();
      await fence.assertCurrent();
      await assertBoundAuthCurrent(boundAuth, fence);
      const signal = callerSignal
        ? AbortSignal.any([callerSignal, fenceController.signal])
        : fenceController.signal;
      return await options.store.write(
        collection,
        expected,
        reservation ? AbortSignal.any([signal, reservation.signal]) : signal,
        reservation ? collection.revision : undefined,
      );
    } catch (error) {
      if (invalidated && !callerSignal?.aborted) {
        throw new ResourceContextRefusal('context-mismatch', false);
      }
      throw error;
    } finally {
      off?.();
    }
  }

  function requireReceiptPort(
    context: CanopyHandlerContext,
    fence: CapturedCollectionContextFence,
    shared: boolean,
  ): void {
    if (
      fence.enforced &&
      (shared || fence.priorSource) &&
      !options.receipts?.available(context)
    ) {
      throw new PackageInstallDeclinedError(
        'Collection receipt authority is not attached.',
      );
    }
  }

  async function bindReceipt(
    context: CanopyHandlerContext,
    fence: CapturedCollectionContextFence,
    source: { remoteId: string; fromPublicShare?: boolean },
    snapshot: LiveCollectionShareSnapshot,
    localId: string,
    revision: string,
  ): Promise<CollectionReservation> {
    const owner = resourceContextPolicy.classifyResourceOwner(snapshot.owner, {
      strict: true,
    });
    const fromPublicShare = Boolean(source.fromPublicShare);
    if (
      !options.receipts ||
      owner === 'unknown' ||
      (!fromPublicShare && !fence.syncedAccountId) ||
      (fence.priorSource &&
        (fence.priorSource.remoteId !== source.remoteId ||
          fence.priorSource.fromPublicShare !== fromPublicShare))
    ) {
      throw new ResourceContextRefusal('access-removed', true);
    }
    await fence.assertCurrent();
    context.signal.throwIfAborted();
    return options.receipts.reserve(context, revision, {
      localId,
      remoteId: source.remoteId,
      accountId: fence.syncedAccountId,
      context: fence.context,
      ownerContext:
        typeof owner === 'object'
          ? { kind: 'organization', organizationId: owner.organizationId }
          : { kind: 'personal' },
      fromPublicShare,
      shareScope:
        snapshot.shareScope ??
        (typeof owner === 'object'
          ? isRecord(snapshot.owner) && snapshot.owner.type === 'team'
            ? 'team'
            : 'organization'
          : 'private'),
      hash: snapshot.contentHash,
    });
  }

  /** The owner of a hosted custom skill, as main's stored-skill check reads it. */
  async function readSharedSkillOwner(
    remoteId: string,
    fence: CapturedCollectionContextFence,
    boundAuth: BoundCloudAuth | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const cloud = requireCloudEndpoint();
    const auth = boundAuth ?? (await capturePrivateAuth(fence));
    let raw: unknown;
    try {
      raw = await sendVersionedJson({
        path: `/api/v1/${cloud.apiNamespace}/skills/${encodeURIComponent(remoteId)}`,
        authenticated: true,
        boundAuth: auth,
        fence,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (
        error instanceof CloudHttpError &&
        (error.status === 404 || error.status === 403)
      ) {
        throw new ResourceContextRefusal('access-removed', false);
      }
      throw error;
    }
    if (!isRecord(raw)) {
      throw new CloudUnavailableError('Cloud returned an invalid skill.');
    }
    return raw.owner;
  }

  /**
   * CAN-9911 SEC-I2 / I-R4.2: the publication gate over the reserved-folder
   * list. Every existing skill folder the install would reuse (and add files
   * to) must pass main's stored-skill check under the captured context; a
   * refusal rolls the reservations back before any file is copied.
   */
  async function authorizeReusedFolders(
    folders: readonly unknown[],
    fence: CapturedCollectionContextFence,
    boundAuth: BoundCloudAuth | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const folder of folders) {
      if (
        !isRecord(folder) ||
        typeof folder.localName !== 'string' ||
        typeof folder.created !== 'boolean'
      ) {
        throw new Error('The skill writer reserved an unreadable folder.');
      }
      if (folder.created) continue;
      signal?.throwIfAborted();
      await fence.assertStoredSkill(
        `custom:app/${folder.localName}`,
        (remoteId) => readSharedSkillOwner(remoteId, fence, boundAuth, signal),
        signal,
      );
    }
  }

  function requireCloudEndpoint(): DaemonCloudEndpoint {
    if (!options.cloud) {
      throw new LocalOnlyCloudDeniedError();
    }
    return options.cloud;
  }

  function legacyPackageVersionRequired(error: unknown): number | null {
    if (
      !(error instanceof CloudHttpError) ||
      error.status !== 426 ||
      error.serverCode !== 'pipeline_package_client_upgrade_required'
    ) {
      return null;
    }
    const required = error.requiredPackageVersion;
    return typeof required === 'number' &&
      Number.isInteger(required) &&
      required >= 1 &&
      required < PIPELINE_PACKAGE_CLIENT_VERSION
      ? required
      : null;
  }

  async function sendCloudRaw(input: {
    readonly path: string;
    readonly authenticated: boolean;
    readonly boundAuth?: BoundCloudAuth;
    readonly fence?: CapturedCollectionContextFence;
    readonly accept: 'application/json' | 'application/octet-stream';
    readonly headers?: Record<string, string>;
    readonly maxBytes: number;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly status: number; readonly bytes: Buffer }> {
    const cloud = requireCloudEndpoint();
    if (input.fence) await input.fence.assertCurrent();
    let apiKey: string | undefined;
    if (input.authenticated) {
      if (!input.boundAuth) {
        throw new ResourceContextRefusal('context-mismatch', false);
      }
      await assertBoundAuthCurrent(input.boundAuth, input.fence);
      apiKey = input.boundAuth.apiKey;
    }
    input.signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = input.signal
      ? AbortSignal.any([input.signal, deadline])
      : deadline;
    const headers = new Headers({
      Accept: input.accept,
      ...(input.headers ?? {}),
    });
    if (apiKey !== undefined) {
      applyCloudAccountHeader(headers, apiKey);
    }
    let response: Response;
    try {
      response = await fetcher(`${cloud.baseUrl}${input.path}`, {
        method: 'GET',
        headers,
        signal,
        redirect: 'error',
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      throw new CloudUnavailableError(
        sanitizeCloudErrorText(
          error instanceof Error ? error.message : 'Cloud request failed.',
          apiKey,
        ),
      );
    }
    if (!response.ok) {
      const errorBytes = await readBoundedBytes(response, MAX_ERROR_BYTES);
      let parsed: unknown = null;
      if (
        errorBytes &&
        errorBytes.byteLength > 0 &&
        (response.headers.get('content-type') ?? '')
          .toLowerCase()
          .includes('application/json')
      ) {
        try {
          parsed = JSON.parse(errorBytes.toString('utf8'));
        } catch {
          parsed = null;
        }
      }
      const info = extractServerError(parsed, apiKey);
      throw new CloudHttpError(
        info.message ?? `Cloud request failed with status ${response.status}.`,
        response.status,
        info.code,
        info.requiredPackageVersion,
      );
    }
    const bytes = await readBoundedBytes(response, input.maxBytes);
    if (bytes === null) {
      throw new CloudUnavailableError(
        'The cloud response exceeded the allowed size limit.',
      );
    }
    if (input.fence) await input.fence.assertCurrent();
    if (input.authenticated) {
      await assertBoundAuthCurrent(input.boundAuth, input.fence);
    }
    return { status: response.status, bytes };
  }

  async function sendVersionedJson(input: {
    readonly path: string;
    readonly authenticated: boolean;
    readonly boundAuth?: BoundCloudAuth;
    readonly fence?: CapturedCollectionContextFence;
    readonly extraHeaders?: Record<string, string>;
    readonly signal?: AbortSignal;
  }): Promise<unknown> {
    const sendWithVersion = async (version: number): Promise<unknown> => {
      const { bytes } = await sendCloudRaw({
        path: input.path,
        authenticated: input.authenticated,
        ...(input.boundAuth ? { boundAuth: input.boundAuth } : {}),
        ...(input.fence ? { fence: input.fence } : {}),
        accept: 'application/json',
        headers: {
          [PIPELINE_PACKAGE_VERSION_HEADER]: String(version),
          ...(input.extraHeaders ?? {}),
        },
        maxBytes: MAX_JSON_BYTES,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      try {
        return JSON.parse(bytes.toString('utf8'));
      } catch {
        throw new CloudUnavailableError(
          'Cloud returned an invalid JSON response.',
        );
      }
    };
    try {
      return await sendWithVersion(PIPELINE_PACKAGE_CLIENT_VERSION);
    } catch (error) {
      const required = legacyPackageVersionRequired(error);
      if (required !== null) {
        return sendWithVersion(required);
      }
      throw error;
    }
  }

  async function sendVersionedBinary(input: {
    readonly path: string;
    readonly authenticated: boolean;
    readonly boundAuth?: BoundCloudAuth;
    readonly fence?: CapturedCollectionContextFence;
    readonly signal?: AbortSignal;
  }): Promise<Buffer> {
    const sendWithVersion = async (version: number): Promise<Buffer> => {
      const { bytes } = await sendCloudRaw({
        path: input.path,
        authenticated: input.authenticated,
        ...(input.boundAuth ? { boundAuth: input.boundAuth } : {}),
        ...(input.fence ? { fence: input.fence } : {}),
        accept: 'application/octet-stream',
        headers: {
          [PIPELINE_PACKAGE_VERSION_HEADER]: String(version),
        },
        maxBytes: MAX_BLOB_BYTES,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return bytes;
    };
    try {
      return await sendWithVersion(PIPELINE_PACKAGE_CLIENT_VERSION);
    } catch (error) {
      const required = legacyPackageVersionRequired(error);
      if (required !== null) {
        return sendWithVersion(required);
      }
      throw error;
    }
  }

  async function fetchCollectionPackage(
    collectionId: string,
    expectedPackageDigest: string,
    fromPublicShare: boolean,
    signal?: AbortSignal,
    opts?: {
      readonly family?: 'skills' | 'collections';
      readonly boundAuth?: BoundCloudAuth;
      readonly fence?: CapturedCollectionContextFence;
    },
  ): Promise<CollectionPackageDownload> {
    const query = new URLSearchParams({ expectedPackageDigest });
    const path = fromPublicShare
      ? `${PACKAGE_API_PREFIX}/public-shares/${opts?.family ?? 'collections'}/${encodeURIComponent(collectionId)}/package?${query.toString()}`
      : `${PACKAGE_API_PREFIX}/${opts?.family ?? 'collections'}/${encodeURIComponent(collectionId)}/package?${query.toString()}`;
    const raw = await sendVersionedJson({
      path,
      authenticated: !fromPublicShare,
      ...(opts?.boundAuth ? { boundAuth: opts.boundAuth } : {}),
      ...(opts?.fence ? { fence: opts.fence } : {}),
      ...(signal ? { signal } : {}),
    });
    return parsePackageDownload(raw);
  }

  async function fetchCollectionPackageBlob(
    collectionId: string,
    expectedPackageDigest: string,
    sha256: string,
    fromPublicShare: boolean,
    signal?: AbortSignal,
    opts?: {
      readonly family?: 'skills' | 'collections';
      readonly boundAuth?: BoundCloudAuth;
      readonly fence?: CapturedCollectionContextFence;
    },
  ): Promise<Buffer> {
    const query = new URLSearchParams({ expectedPackageDigest });
    const path = fromPublicShare
      ? `${PACKAGE_API_PREFIX}/public-shares/${opts?.family ?? 'collections'}/${encodeURIComponent(collectionId)}/package/blobs/${encodeURIComponent(sha256)}?${query.toString()}`
      : `${PACKAGE_API_PREFIX}/${opts?.family ?? 'collections'}/${encodeURIComponent(collectionId)}/package/blobs/${encodeURIComponent(sha256)}?${query.toString()}`;
    return sendVersionedBinary({
      path,
      authenticated: !fromPublicShare,
      ...(opts?.boundAuth ? { boundAuth: opts.boundAuth } : {}),
      ...(opts?.fence ? { fence: opts.fence } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  async function fetchLiveShare(
    remoteId: string,
    fromPublicShare: boolean,
    opts: {
      readonly signal?: AbortSignal;
      readonly readPluginPins?: boolean;
      readonly boundAuth?: BoundCloudAuth;
      readonly fence?: CapturedCollectionContextFence;
    } = {},
  ): Promise<LiveCollectionShareSnapshot> {
    const cloud = requireCloudEndpoint();
    if (fromPublicShare) {
      const path = publicShareSnapshotApiPath(
        cloud.apiNamespace,
        'collection',
        remoteId,
      );
      const raw = await sendVersionedJson({
        path,
        authenticated: false,
        ...(opts.fence ? { fence: opts.fence } : {}),
        ...(opts.readPluginPins
          ? {
              extraHeaders: {
                [SHARED_PLUGIN_READER_VERSION_HEADER]: String(
                  SHARED_PLUGIN_READER_VERSION,
                ),
              },
            }
          : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (
        !isRecord(raw) ||
        typeof raw.contentHash !== 'string' ||
        (raw.externalId !== undefined && raw.externalId !== remoteId)
      ) {
        throw new SharedUpdateFailureError(
          'conflict',
          'The public Collection snapshot is malformed.',
        );
      }
      const collection = opts.readPluginPins
        ? pinnedSnapshotDocument(raw.collection)
        : validateSharedCollectionDocument(raw.collection);
      const customSkills = parseCustomSkills(raw.customSkills);
      for (const skill of customSkills) {
        if (sha256Text(skill.rawSkill) !== skill.contentHash) {
          throw new SharedUpdateFailureError(
            'conflict',
            'A custom skill snapshot does not match its hash.',
          );
        }
      }
      const pkg = parseOptionalPackageRef(raw.package);
      if (opts.fence) {
        await opts.fence.assertRemoteOwner(
          { shareScope: 'private' },
          opts.signal,
        );
      }
      return {
        contentHash: raw.contentHash,
        collection,
        customSkills,
        owner: { shareScope: 'private' },
        ...(pkg ? { package: pkg } : {}),
      };
    }
    const path = `/api/v1/${cloud.apiNamespace}/collections/${encodeURIComponent(remoteId)}`;
    const raw = await sendVersionedJson({
      path,
      authenticated: true,
      ...(opts.boundAuth ? { boundAuth: opts.boundAuth } : {}),
      ...(opts.fence ? { fence: opts.fence } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (
      !isRecord(raw) ||
      typeof raw.contentHash !== 'string' ||
      (raw.id !== undefined && raw.id !== remoteId) ||
      (raw.shareScope !== undefined &&
        raw.shareScope !== 'private' &&
        raw.shareScope !== 'team' &&
        raw.shareScope !== 'organization')
    ) {
      throw new SharedUpdateFailureError(
        'conflict',
        'The shared Collection snapshot is malformed.',
      );
    }
    let collection: SharedCollectionDocument;
    if (typeof raw.rawCollection === 'string') {
      if (sha256Text(raw.rawCollection) !== raw.contentHash) {
        throw new SharedUpdateFailureError(
          'conflict',
          'The Collection snapshot does not match its hash.',
        );
      }
      try {
        collection = validateSharedCollectionDocument(
          JSON.parse(raw.rawCollection),
        );
      } catch {
        throw new SharedUpdateFailureError(
          'conflict',
          'The Collection document is malformed.',
        );
      }
    } else {
      collection = validateSharedCollectionDocument(raw.collection);
    }
    const customSkills = parseCustomSkills(raw.customSkills);
    for (const skill of customSkills) {
      if (sha256Text(skill.rawSkill) !== skill.contentHash) {
        throw new SharedUpdateFailureError(
          'conflict',
          'A custom skill snapshot does not match its hash.',
        );
      }
    }
    const pkg = parseOptionalPackageRef(raw.package);
    const owner = Object.prototype.hasOwnProperty.call(raw, 'owner')
      ? raw.owner
      : undefined;
    if (opts.fence) {
      await opts.fence.assertRemoteOwner(owner, opts.signal);
    }
    return {
      contentHash: raw.contentHash,
      collection,
      customSkills,
      owner,
      shareScope: raw.shareScope,
      ...(pkg ? { package: pkg } : {}),
    };
  }

  async function resolveMcpRequirements(
    requirements: readonly PipelinePackageEnvironmentRequirement[],
    opts: { readonly catalogIdOnly?: boolean } = {},
  ): Promise<{
    mcpServerRefs: Array<{ serverId: string; configId: string }>;
    unmetRequirements: PipelinePackageEnvironmentRequirement[];
  }> {
    const mcpRequirements = requirements.filter((req) => req.kind === 'mcp');
    if (mcpRequirements.length === 0) {
      return { mcpServerRefs: [], unmetRequirements: [] };
    }
    const repo = options.mcpServerRepository;
    if (!repo) {
      throw new PackageInstallDeclinedError(
        'MCP server repository is not available on this daemon.',
      );
    }
    const indexRead = await repo.loadIndexWithUrlBackfill();
    const servers = indexRead.state === 'unusable' ? [] : indexRead.servers;
    const mcpServerRefs = new Map<
      string,
      { serverId: string; configId: string }
    >();
    const unmetRequirements: PipelinePackageEnvironmentRequirement[] = [];
    for (const requirement of mcpRequirements) {
      const displayName = requirement.displayName;
      let match = servers.find(
        (candidate) =>
          candidate.curatedKey === displayName || candidate.id === displayName,
      );
      if (!match && !opts.catalogIdOnly) {
        const wanted = normalizeServerName(displayName);
        if (wanted.length > 0) {
          match = servers.find((candidate) =>
            [candidate.id, candidate.name, candidate.curatedKey].some(
              (value) =>
                value !== undefined && normalizeServerName(value) === wanted,
            ),
          );
        }
      }
      if (!match) {
        unmetRequirements.push(requirement);
        continue;
      }
      let firstConfigId = match.configs[0]?.id;
      try {
        const view = await repo.loadServerView(match.id);
        firstConfigId = view.server.configs[0]?.id ?? firstConfigId;
      } catch {
        // Fall back to index entry configs, matching missingServerStatus.
      }
      if (!firstConfigId) {
        unmetRequirements.push(requirement);
        continue;
      }
      mcpServerRefs.set(`${match.id}/${firstConfigId}`, {
        serverId: match.id,
        configId: firstConfigId,
      });
    }
    return {
      mcpServerRefs: Array.from(mcpServerRefs.values()),
      unmetRequirements,
    };
  }

  async function downloadVerifiedSkillBlobs(
    collectionId: string,
    download: CollectionPackageDownload,
    fromPublicShare: boolean,
    signal?: AbortSignal,
    beforeEachBlob?: () => Promise<void>,
    opts?: {
      readonly family?: 'skills' | 'collections';
      readonly boundAuth?: BoundCloudAuth;
      readonly fence?: CapturedCollectionContextFence;
    },
  ): Promise<{
    readonly bound: PipelinePackageResource[];
    readonly verifiedBlobs: Map<string, Buffer>;
  }> {
    const bound = subjectResources(download.manifest);
    const needed = new Map<string, number>();
    for (const resource of bound) {
      if (resource.kind !== 'standalone_skill') continue;
      const tree = preferredTree(resource);
      if (!tree) continue;
      for (const entry of tree.entries) {
        const existingSize = needed.get(entry.sha256);
        if (existingSize !== undefined && existingSize !== entry.size) {
          throw new PipelinePackageInvalidError(
            `Collection package blob ${entry.sha256} has conflicting sizes`,
          );
        }
        needed.set(entry.sha256, entry.size);
      }
    }
    const verifiedBlobs = new Map<string, Buffer>();
    let totalBytes = 0;
    for (const [sha256, expectedSize] of needed) {
      signal?.throwIfAborted();
      if (beforeEachBlob) await beforeEachBlob();
      const bytes = await fetchCollectionPackageBlob(
        collectionId,
        download.digest,
        sha256,
        fromPublicShare,
        signal,
        opts,
      );
      if (bytes.byteLength !== expectedSize) {
        throw new PipelinePackageInvalidError(
          `Pipeline package blob ${sha256} has the wrong size`,
        );
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_TOTAL_BLOB_BYTES) {
        throw new PipelinePackageInvalidError(
          'Collection package blobs exceed the allowed total size.',
        );
      }
      if (sha256Buffer(bytes) !== sha256) {
        throw new PipelinePackageInvalidError(
          `Pipeline package blob ${sha256} failed verification`,
        );
      }
      verifiedBlobs.set(sha256, bytes);
    }
    return { bound, verifiedBlobs };
  }

  function toMaterializeResources(
    bound: readonly PipelinePackageResource[],
  ): Parameters<
    DaemonSkillCollectionPort['materializePackage']
  >[0]['resources'] {
    return bound.map((resource) => {
      const tree =
        resource.kind === 'standalone_skill'
          ? preferredTree(resource)
          : undefined;
      return {
        id: resource.id,
        kind:
          resource.kind === 'standalone_skill'
            ? ('standalone_skill' as const)
            : ('other' as const),
        displayName: resource.displayName,
        tree: tree
          ? {
              provider: tree.provider,
              rootName: tree.rootName,
              entries: tree.entries.map((entry) => ({
                path: entry.path,
                sha256: entry.sha256,
                mode:
                  entry.mode === 'execute'
                    ? ('execute' as const)
                    : ('regular' as const),
              })),
            }
          : null,
      };
    });
  }

  async function findPreviousInstall(
    localCollectionId: string,
    kind: 'collection' | 'skill' = 'collection',
  ): Promise<CapabilityPackageInstallRecord | null> {
    const records = await readCapabilityPackageInstalls(options.dataRoot);
    const key = pipelinePackageInstallOwnerKey({
      kind,
      localId: localCollectionId,
    });
    return (
      records.find(
        (record) => pipelinePackageInstallOwnerKey(record.owner) === key,
      ) ?? null
    );
  }

  async function restorePackageInstallLedger(
    writer: PipelinePackageInstallWriter,
    wrote: CapabilityPackageInstallRecord,
    previous: CapabilityPackageInstallRecord | null,
  ): Promise<void> {
    const restored = await writer.restore(wrote.owner, wrote, previous);
    if (restored) return;
    const unchanged = await writer.restore(wrote.owner, previous, previous);
    if (unchanged) return;
    throw new Error(
      'The package install ledger changed before rollback could restore it.',
    );
  }

  async function runPackageInstallCore(input: {
    readonly context: CanopyHandlerContext;
    readonly live?: LiveCollectionShareSnapshot;
    readonly collectionId: string;
    readonly fromPublicShare: boolean;
    readonly packageRef: PipelinePackageRef;
    readonly prefetchedDownload?: CollectionPackageDownload;
    readonly fence?: CapturedCollectionContextFence;
    readonly boundAuth?: BoundCloudAuth;
    readonly localCollectionId?: string;
    readonly expectedRevision?: string;
    readonly createCollection?: NonNullable<
      CatalogCollectionPackageInstallParams['createCollection']
    >;
    readonly keepExistingMcp?: boolean;
    readonly signal?: AbortSignal;
    readonly deadlineAt?: number;
    readonly checkBeforeMaterialization?: () => Promise<void>;
    readonly unmetOtherRequirements?: (
      requirements: readonly PipelinePackageEnvironmentRequirement[],
    ) => Promise<PipelinePackageEnvironmentRequirement[]>;
    readonly validatePrepared?: (
      prepared: RevisedStoredCollection,
      answer: {
        installedSkills: Array<{ name: string; localName: string }>;
        unmetRequirements: PipelinePackageEnvironmentRequirement[];
        uninstalledResourceLabels: string[];
        keptLocalFiles: string[];
      },
    ) => void;
  }): Promise<CatalogCollectionPackageInstallResult> {
    const skillPort = options.skillPort;
    const installWriter = options.packageInstallWriter;
    if (!options.cloud) {
      throw new LocalOnlyCloudDeniedError();
    }
    if (!skillPort || !installWriter) {
      throw new PackageInstallDeclinedError(
        'Collection package install dependencies are not attached on this daemon.',
      );
    }
    if (Boolean(input.localCollectionId) === Boolean(input.createCollection)) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.catalog.collectionStore.invalid',
        message:
          'Specify an existing collection or a new collection, exclusively.',
        retry: { kind: 'never' },
      });
    }
    if (
      input.createCollection &&
      input.createCollection.name.trim().length === 0
    ) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.catalog.collectionStore.invalid',
        message: 'Collection name is required.',
        retry: { kind: 'never' },
      });
    }
    if (
      input.createCollection &&
      (input.createCollection.sharedSource?.remoteId !== input.collectionId ||
        Boolean(input.createCollection.sharedSource.fromPublicShare) !==
          Boolean(input.fromPublicShare))
    ) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.catalog.collectionStore.invalid',
        message: 'Collection install origin does not match the package.',
        retry: { kind: 'never' },
      });
    }
    input.signal?.throwIfAborted();
    const fence =
      input.fence ??
      (await captureContext(input.signal ?? new AbortController().signal, {
        ...(input.localCollectionId !== undefined
          ? { localId: input.localCollectionId }
          : {}),
        fromPublicShare: input.fromPublicShare,
      }));
    const boundAuth =
      input.boundAuth ??
      (input.fromPublicShare ? undefined : await capturePrivateAuth(fence));
    await fence.assertCurrent();
    await assertBoundAuthCurrent(boundAuth, fence);
    let existing: RevisedStoredCollection | undefined;
    if (input.localCollectionId) {
      const read = await readStoredCollection(
        options.store,
        input.localCollectionId,
      );
      if (read === null) {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: CATALOG_COLLECTION_ERROR_CODES.entryNotFound,
          message: 'Collection not found',
          retry: { kind: 'never' },
        });
      }
      if (read === UNREADABLE) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: CATALOG_COLLECTION_ERROR_CODES.entryUnreadable,
          message: "This collection's stored copy can't be read.",
          retry: { kind: 'never' },
        });
      }
      if (
        input.expectedRevision !== undefined &&
        read.revision !== input.expectedRevision
      ) {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: CATALOG_COLLECTION_ERROR_CODES.revisionConflict,
          message: 'Collection changed. Reload it before installing.',
          details: { currentRevision: read.revision },
          retry: { kind: 'never' },
        });
      }
      existing = read;
    }
    input.signal?.throwIfAborted();
    // SEC C1 + I-R3.3: always authorize the live Collection source (owner and
    // supplied create contentHash) BEFORE downloading package manifests/blobs.
    const live =
      input.live ??
      (await fetchLiveShare(input.collectionId, input.fromPublicShare, {
        signal: input.signal,
        boundAuth,
        fence,
      }));
    if (!input.live) {
      if (
        input.createCollection?.sharedSource?.contentHash !== undefined &&
        input.createCollection.sharedSource.contentHash !== live.contentHash
      ) {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
          message: 'The shared collection changed. Open the link again.',
          retry: { kind: 'never' },
        });
      }
      if (
        live.package !== undefined &&
        live.package.digest !== input.packageRef.digest
      ) {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
          message:
            'The capability package changed. Refresh and review it before installing.',
          retry: { kind: 'never' },
        });
      }
    }
    // Updates retain the target's origin, even after a local edit removed
    // sharedSource. Never rebind an old copy to the incoming package owner.
    const source =
      input.createCollection?.sharedSource ??
      existing?.sharedSource ??
      fence.priorSource;
    let origin = live;
    let originAuth = boundAuth;
    if (
      source &&
      (source.remoteId !== input.collectionId ||
        Boolean(source.fromPublicShare) !== input.fromPublicShare)
    ) {
      originAuth = source.fromPublicShare
        ? undefined
        : (boundAuth ?? (await capturePrivateAuth(fence)));
      origin = await fetchLiveShare(
        source.remoteId,
        Boolean(source.fromPublicShare),
        { signal: input.signal, boundAuth: originAuth, fence },
      );
    }
    requireReceiptPort(input.context, fence, Boolean(source));

    const download =
      input.prefetchedDownload ??
      (await fetchCollectionPackage(
        input.collectionId,
        input.packageRef.digest,
        input.fromPublicShare,
        input.signal,
        { boundAuth, fence },
      ));
    if (download.digest !== input.packageRef.digest) {
      throw new PipelinePackageInvalidError(
        'The capability package changed. Refresh and review it before installing.',
      );
    }
    input.signal?.throwIfAborted();
    const { mcpServerRefs, unmetRequirements } = await resolveMcpRequirements(
      download.manifest.environmentRequirements,
    );
    if (input.unmetOtherRequirements) {
      const other = download.manifest.environmentRequirements.filter(
        (req) => req.kind !== 'mcp',
      );
      unmetRequirements.push(...(await input.unmetOtherRequirements(other)));
    }
    const { bound, verifiedBlobs } = await downloadVerifiedSkillBlobs(
      input.collectionId,
      download,
      input.fromPublicShare,
      input.signal,
      undefined,
      { boundAuth, fence },
    );
    input.signal?.throwIfAborted();
    await fence.assertCurrent();
    await assertBoundAuthCurrent(boundAuth);

    const revision = randomUUID();
    let reservation: CollectionReservation | undefined;
    let ownedWrite: RevisedStoredCollection | undefined;
    let ownedInitial: RevisedStoredCollection | undefined;
    let savedCollection: RevisedStoredCollection | undefined;
    let rollbackToken: string | null = null;
    let attemptedInstall:
      | {
          readonly previous: CapabilityPackageInstallRecord | null;
          readonly wrote: CapabilityPackageInstallRecord;
        }
      | undefined;

    const rollbackNewCollection = async (): Promise<void> => {
      if (!ownedWrite) return;
      const acceptedRevisions = Array.from(
        new Set(
          [ownedWrite.revision, ownedInitial?.revision].filter(
            (rev): rev is string => typeof rev === 'string' && rev.length > 0,
          ),
        ),
      );
      let lastError: Error | undefined;
      for (const revision of acceptedRevisions) {
        try {
          await options.store.delete(
            ownedWrite.id,
            {
              kind: 'revision',
              revision,
            },
            undefined,
            reservation ? revision : undefined,
          );
          return;
        } catch (error) {
          if (
            error instanceof CollectionStoreRefusal &&
            error.code === 'not_found'
          ) {
            return;
          }
          if (
            error instanceof CollectionStoreRefusal &&
            error.code === 'conflict'
          ) {
            lastError = error;
            continue;
          }
          throw error;
        }
      }
      if (lastError) throw lastError;
    };

    try {
      let initial: RevisedStoredCollection;
      if (input.createCollection) {
        const now = new Date().toISOString();
        const created: RevisedStoredCollection = {
          revision: randomUUID(),
          id: randomUUID(),
          name: input.createCollection.name.trim(),
          description: input.createCollection.description,
          skills: [],
          plugins: [],
          mcpServers: [],
          createdAt: now,
          updatedAt: now,
          ...(input.createCollection.sharedSource
            ? {
                sharedSource: {
                  ...input.createCollection.sharedSource,
                  contentHash: live.contentHash,
                },
              }
            : {}),
        };
        // A hosted create reserves its ID in memory. Publish only the
        // complete config, never an empty Collection with no receipt.
        if (fence.enforced) initial = created;
        else {
          const written = await writeCollectionFenced(
            created,
            { kind: 'absent' },
            fence,
            boundAuth,
            input.signal,
          );
          if (!isRevised(written.collection)) {
            throw new Error('The collection store saved no revision.');
          }
          initial = written.collection;
          ownedWrite = initial;
          ownedInitial = initial;
        }
      } else {
        if (!existing) throw new Error('Collection not found');
        initial = existing;
      }

      if (fence.enforced && source) {
        reservation = await bindReceipt(
          input.context,
          fence,
          source,
          origin,
          initial.id,
          revision,
        );
        await fence.assertCurrent();
        await assertBoundAuthCurrent(boundAuth, fence);
        await assertBoundAuthCurrent(originAuth, fence);
      }
      const checkLive = (): void => {
        reservation?.signal.throwIfAborted();
        input.signal?.throwIfAborted();
        if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) {
          throw new Error("Couldn't finish the install in time. Try again.");
        }
      };

      // Binding may wait behind another publication. Recheck the authorized
      // source before publishing any folders, including a target whose prior
      // origin differs from the incoming package.
      const recheckSource = async (
        remoteId: string,
        fromPublicShare: boolean,
        expected: LiveCollectionShareSnapshot,
        auth: BoundCloudAuth | undefined,
      ): Promise<void> => {
        const latest = await fetchLiveShare(remoteId, fromPublicShare, {
          signal: input.signal,
          fence,
          boundAuth: auth,
        });
        if (
          latest.contentHash !== expected.contentHash ||
          latest.package?.digest !== expected.package?.digest ||
          !sameReceiptOwner(latest, expected)
        )
          throw new CanopyOperationError({
            kind: 'conflict',
            code: CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
            message: 'The shared collection changed.',
            retry: { kind: 'never' },
          });
      };

      const materialized = await skillPort.materializePackage({
        packageDigest: download.digest,
        pipelineContentHash: download.manifest.pipelineContentHash,
        resources: toMaterializeResources(bound),
        primarySkill: null,
        reusableIds: null,
        requireNoPendingUninstall: true,
        verifyStoredContext: false,
        verifiedBlobs,
        ...(input.signal ? { signal: input.signal } : {}),
        beforePublish: async (folders): Promise<void> => {
          checkLive();
          await authorizeReusedFolders(folders, fence, boundAuth, input.signal);
          if (input.checkBeforeMaterialization)
            await input.checkBeforeMaterialization();
          else if (reservation)
            await recheckSource(
              input.collectionId,
              input.fromPublicShare,
              live,
              boundAuth,
            );
          if (reservation && source && origin !== live)
            await recheckSource(
              source.remoteId,
              Boolean(source.fromPublicShare),
              origin,
              originAuth,
            );
          checkLive();
        },
        checkLive,
      });
      rollbackToken = materialized.rollbackToken;

      const skills = new Map<string, CollectionSkillRef>(
        initial.skills.map((skill) => [
          `${skill.sourceId}/${skill.skillName}`,
          skill,
        ]),
      );
      for (const skill of materialized.installedSkills) {
        skills.set(`custom:app/${skill.localName}`, {
          sourceId: 'custom:app',
          skillName: skill.localName,
        });
      }
      let nextMcpServers: CollectionMcpRef[] = mcpServerRefs;
      if (input.keepExistingMcp) {
        const kept = initial.mcpServers;
        nextMcpServers = [
          ...kept,
          ...mcpServerRefs.filter(
            (ref) =>
              !kept.some(
                (member) =>
                  member.serverId === ref.serverId &&
                  member.configId === ref.configId &&
                  member.owner?.type !== 'organization',
              ),
          ),
        ];
      }
      const nextCollection: RevisedStoredCollection = {
        ...initial,
        revision,
        skills: Array.from(skills.values()),
        mcpServers: nextMcpServers,
        updatedAt: new Date().toISOString(),
      };
      if (input.validatePrepared) {
        input.validatePrepared(nextCollection, {
          installedSkills: materialized.installedSkills.map(
            ({ name, localName }) => ({ name, localName }),
          ),
          unmetRequirements,
          uninstalledResourceLabels: materialized.uninstalledResourceLabels,
          keptLocalFiles: materialized.keptLocalFiles,
        });
      }
      checkLive();
      await assertBoundAuthCurrent(originAuth, fence);
      const writtenFinal = await writeCollectionFenced(
        nextCollection,
        reservation && input.createCollection
          ? { kind: 'absent' }
          : { kind: 'revision', revision: initial.revision },
        fence,
        boundAuth,
        input.signal,
        reservation,
      );
      if (!isRevised(writtenFinal.collection)) {
        throw new Error('The collection store saved no revision.');
      }
      savedCollection = writtenFinal.collection;
      if (input.createCollection) ownedWrite = savedCollection;

      // SEC I4: recheck fence + bound credential before ledger upsert & rollback disarm.
      checkLive();
      await fence.assertCurrent();
      await assertBoundAuthCurrent(boundAuth, fence);
      const previousInstall = await findPreviousInstall(initial.id);
      const installRecord: CapabilityPackageInstallRecord = {
        owner: { kind: 'collection', localId: initial.id },
        originExternalId: input.collectionId,
        pipelineContentHash: download.manifest.pipelineContentHash,
        packageDigest: download.digest,
        installedAt: wireInstalledAt(new Date().toISOString()),
      };
      attemptedInstall = { previous: previousInstall, wrote: installRecord };
      await installWriter.upsert(installRecord);
      await fence.assertCurrent();
      await assertBoundAuthCurrent(boundAuth, fence);
      if (rollbackToken !== null) {
        const committedToken = rollbackToken;
        rollbackToken = null;
        await skillPort.commitPackage?.(committedToken);
      }

      return {
        collection: savedCollection,
        supportingFileCount: materialized.supportingFileCount,
        installedSkills: materialized.installedSkills.map((skill) => ({
          name: skill.name,
          localName: skill.localName,
          resourceId: skill.resourceId,
        })),
        mcpServerRefs,
        unmetRequirements: unmetRequirements.map((req) => ({
          id: req.id,
          kind: req.kind,
          displayName: req.displayName,
          required: req.required,
          setupHint: req.setupHint,
        })),
        uninstalledResourceLabels: materialized.uninstalledResourceLabels,
        keptLocalFiles: materialized.keptLocalFiles,
        keptLocalFilesTruncated: materialized.keptLocalFilesTruncated,
      };
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      let ledgerConfirmed = true;
      if (attemptedInstall !== undefined) {
        try {
          await restorePackageInstallLedger(
            installWriter,
            attemptedInstall.wrote,
            attemptedInstall.previous,
          );
        } catch (restoreError) {
          ledgerConfirmed = false;
          rollbackErrors.push(restoreError);
        }
      }
      if (ledgerConfirmed) {
        const token = rollbackToken;
        rollbackToken = null;
        const tasks: Array<Promise<unknown>> = [];
        if (input.createCollection && ownedWrite) {
          tasks.push(rollbackNewCollection());
        } else if (savedCollection && existing) {
          // METH minor 6: restored under a fresh revision, so neither the
          // failed write's token nor the one it replaced is valid again.
          tasks.push(
            options.store.write(
              {
                ...existing,
                revision: randomUUID(),
                updatedAt: new Date().toISOString(),
              },
              { kind: 'revision', revision: savedCollection.revision },
              undefined,
              reservation ? revision : undefined,
            ),
          );
        }
        if (token !== null) {
          tasks.push(
            skillPort.rollbackPackage(token).then((res) => {
              if (!res.rolledBack) {
                throw new Error(
                  'Some installed skill files could not be removed',
                );
              }
            }),
          );
        }
        const settled = await Promise.allSettled(tasks);
        for (const item of settled) {
          if (item.status === 'rejected') rollbackErrors.push(item.reason);
        }
      }
      if (rollbackErrors.length > 0) {
        const baseMessage =
          error instanceof Error ? error.message : 'Install failed';
        const rollbackMessage = rollbackErrors
          .map((e) => (e instanceof Error ? e.message : String(e)))
          .join('; ');
        throw new CanopyOperationError(
          {
            kind: 'internal',
            code: CATALOG_COLLECTION_ERROR_CODES.installRollbackIncomplete,
            message: `${baseMessage}; rollback was incomplete: ${rollbackMessage}`,
            retry: { kind: 'never' },
          },
          error,
        );
      }
      if (
        reservation &&
        (error instanceof PackageInstallDeclinedError ||
          (error instanceof CanopyOperationError &&
            error.payload.kind === 'capability_unavailable'))
      )
        throw new CloudUnavailableError('Collection publication failed.');
      throw error;
    } finally {
      await reservation?.settle();
    }
  }

  function mapPackageInstallError(error: unknown): never {
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof LocalOnlyCloudDeniedError) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    if (error instanceof ResourceContextRefusal) {
      throw new CanopyOperationError({
        kind: error.policy ? 'permission_denied' : 'conflict',
        code: error.policy
          ? CATALOG_COLLECTION_ERROR_CODES.entryUnreadable
          : CATALOG_COLLECTION_ERROR_CODES.revisionConflict,
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    if (error instanceof PackageInstallDeclinedError) {
      decline(error.message);
    }
    if (error instanceof CollectionStoreRefusal) {
      if (error.code === 'not_found') {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: CATALOG_COLLECTION_ERROR_CODES.entryNotFound,
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      if (error.code === 'invalid') {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          code: 'core.catalog.collectionStore.invalid',
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      if (error.code === 'index_rebuilding') {
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.catalog.collection.packageInstall.failed',
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      if (error.code === 'rollback_changed') {
        throw new CanopyOperationError({
          kind: 'internal',
          code: CATALOG_COLLECTION_ERROR_CODES.installRollbackIncomplete,
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      throw new CanopyOperationError({
        kind: 'conflict',
        code: CATALOG_COLLECTION_ERROR_CODES.revisionConflict,
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    if (error instanceof PipelinePackageInvalidError) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: CATALOG_COLLECTION_ERROR_CODES.packageInvalid,
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    if (error instanceof CloudAccessDeniedError) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    if (error instanceof CloudHttpError) {
      if (error.serverCode === 'pipeline_share_changed') {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      if (error.status === 404) {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: CATALOG_COLLECTION_ERROR_CODES.remoteNotFound,
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      if (error.status === 401 || error.status === 403) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: CATALOG_COLLECTION_ERROR_CODES.remoteUnavailable,
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    if (error instanceof CloudUnavailableError) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: CATALOG_COLLECTION_ERROR_CODES.remoteUnavailable,
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    throw new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.catalog.collection.packageInstall.failed',
        message:
          error instanceof Error
            ? error.message
            : 'Collection package install failed.',
        retry: { kind: 'never' },
      },
      error,
    );
  }

  async function loadMarketplaces(
    context: CanopyHandlerContext,
  ): Promise<CatalogPluginsCache> {
    const query =
      options.pluginReads?.handlers.queries[
        'core.catalog.plugin.marketplaces.load'
      ];
    if (!query) {
      throw new PackageInstallDeclinedError(
        'Plugin catalog reads are not attached on this daemon.',
      );
    }
    const raw: unknown = await Promise.resolve(query({}, context));
    const parsed = CatalogPluginMarketplacesLoadResultSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error('Could not read the plugin catalog.');
    }
    return parsed.data.cache;
  }

  async function runSharedUpdate(
    params: CatalogCollectionApplySharedUpdateParams,
    context: CanopyHandlerContext,
    fence: CapturedCollectionContextFence,
  ): Promise<CatalogCollectionApplySharedUpdateResult> {
    if (!options.cloud) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: 'core.catalog.collection.sharedUpdate.permissionDenied',
        message: 'Hosted Cloud features are unavailable in local-only mode.',
        details: { updateCode: 'permission_denied' },
        retry: { kind: 'never' },
      });
    }
    const effects: string[] = [];
    const recordEffect = (label: string): void => {
      if (!effects.includes(label)) effects.push(label);
    };
    let hasWritten = false;
    let pkgRollbackToken: string | null = null;
    let attemptedPkgInstall:
      | {
          readonly previous: CapabilityPackageInstallRecord | null;
          readonly wrote: CapabilityPackageInstallRecord;
        }
      | undefined;
    const rawSkillCommits: Array<() => Promise<void>> = [];
    const rawSkillRollbacks: Array<() => Promise<void>> = [];
    let initialForRollback: RevisedStoredCollection | undefined;
    let savedUpdateRevision: string | undefined;
    const revision = randomUUID();
    let reservation: CollectionReservation | undefined;
    try {
      await fence.assertCurrent();
      const initial = await readStoredCollection(
        options.store,
        params.collectionId,
      );
      if (initial === null) {
        throw new SharedUpdateFailureError(
          'not_found',
          'Collection not found.',
        );
      }
      if (initial === UNREADABLE || !isLocalCollectionConfig(initial)) {
        throw new SharedUpdateFailureError(
          'invalid_payload',
          'A complete local Collection snapshot is required.',
        );
      }
      initialForRollback = initial;
      if (
        initial.revision !== params.expectedRevision ||
        !initial.sharedSource
      ) {
        throw new SharedUpdateFailureError(
          'conflict',
          'Collection changed. Reload it before updating.',
        );
      }
      const source = initial.sharedSource;
      // SEC I4: keep ONE immutable context fence for the entire shared update.
      const scopedFence = fence;
      const boundAuth = source.fromPublicShare
        ? undefined
        : await capturePrivateAuth(scopedFence);
      const assertCurrent = async (): Promise<void> => {
        reservation?.signal.throwIfAborted();
        context.signal.throwIfAborted();
        await scopedFence.assertCurrent();
        await assertBoundAuthCurrent(boundAuth, scopedFence);
        const current = await readStoredCollection(options.store, initial.id);
        if (current === null) {
          throw new SharedUpdateFailureError(
            'not_found',
            'Collection was removed.',
          );
        }
        if (
          current === UNREADABLE ||
          current.revision !== initial.revision ||
          current.sharedSource?.remoteId !== source.remoteId ||
          current.sharedSource?.contentHash !== source.contentHash ||
          Boolean(current.sharedSource?.fromPublicShare) !==
            Boolean(source.fromPublicShare)
        ) {
          throw new SharedUpdateFailureError(
            'conflict',
            'Collection changed during the update.',
          );
        }
      };
      await assertCurrent();
      const snapshot = await fetchLiveShare(
        source.remoteId,
        Boolean(source.fromPublicShare),
        {
          signal: context.signal,
          readPluginPins: Boolean(source.fromPublicShare),
          boundAuth,
          fence: scopedFence,
        },
      );
      if (!snapshot.contentHash) {
        throw new SharedUpdateFailureError(
          'conflict',
          'The shared Collection has no verified revision.',
        );
      }
      requireReceiptPort(context, scopedFence, true);

      // Pre-write capability & member preflight: decide every daemon hand-off
      // BEFORE the first write so Electron main never replays over partial state.
      const uniqueItems: Array<SharedCollectionDocument['items'][number]> = [];
      const seenPreflight = new Set<string>();
      for (const item of snapshot.collection.items) {
        const identity = JSON.stringify(item);
        if (seenPreflight.has(identity)) continue;
        seenPreflight.add(identity);
        uniqueItems.push(item);
      }

      if (uniqueItems.some((item) => item.type === 'codex_plugin')) {
        decline('Codex plugin shared updates run in the desktop app.');
      }
      const hasPinnedClaudePlugin = uniqueItems.some(
        (item) => item.type === 'claude_plugin' && item.revision !== undefined,
      );
      if (hasPinnedClaudePlugin) {
        decline('Pinned GitHub plugin shared updates run in the desktop app.');
      }
      const needsSkills =
        Boolean(snapshot.package) ||
        uniqueItems.some(
          (item) => item.type === 'custom_skill' || item.type === 'skill',
        );
      const needsPlugins = uniqueItems.some(
        (item) => item.type === 'claude_plugin' || item.type === 'codex_plugin',
      );
      if (
        (snapshot.package && !options.packageInstallWriter) ||
        (needsSkills && !options.skillPort) ||
        (needsPlugins &&
          (!options.pluginReads ||
            !options.pluginWriteHost?.addMarketplace ||
            !options.pluginWriteHost?.installBuiltInPlugin ||
            !options.pluginWriteHost?.installExternalPlugin))
      ) {
        decline(
          'Required Collection shared-update dependencies are not attached on this daemon.',
        );
      }

      // No-write skill member preflight: confirm custom skill snapshots and
      // skill inventory readability before any package/ledger/skill write.
      if (needsSkills && options.skillPort) {
        if (!snapshot.package) {
          const hasUnpackagedCustomSkill = uniqueItems.some(
            (item) => item.type === 'custom_skill',
          );
          if (hasUnpackagedCustomSkill && scopedFence.enforced) {
            // SEC I1 + METH Minor 1: under hosted enforcement, unpackaged custom
            // skills need Main's skill-receipt provenance and allowedLocalIds
            // reuse check before writing disk.
            decline(
              'Unpackaged custom skill shared updates run in the desktop app.',
            );
          }
          for (const item of uniqueItems) {
            if (item.type !== 'custom_skill') continue;
            const skill = snapshot.customSkills.find(
              (candidate) =>
                candidate.id === item.skillId &&
                candidate.contentHash === item.contentHash,
            );
            if (!skill) {
              throw new Error(
                'The custom skill is missing from the authorized Collection snapshot.',
              );
            }
          }
        }
        if (uniqueItems.some((item) => item.type === 'skill')) {
          const inventory = options.skillPort.loadSkills();
          if (!inventory.success || !inventory.data) {
            throw new Error('Could not read the installed skills.');
          }
        }
      }

      // No-write plugin member preflight: hand off Codex/non-built-in
      // marketplaces, external plugins containing skills, and shared-pinned
      // plugins before the first write.
      if (needsPlugins) {
        const preflightCatalog = await loadMarketplaces(context);
        const preflightIndex = await readPluginCacheIndexPreflight(
          options.dataRoot,
        );
        for (const item of uniqueItems) {
          if (item.type !== 'claude_plugin') continue;
          const matches = sharedPluginMatches(
            equivalentShareablePluginRefKeys(item),
            preflightCatalog.marketplaces.flatMap((marketplace) =>
              marketplace.plugins.map((plugin) => ({ marketplace, plugin })),
            ),
            ({ marketplace, plugin }) =>
              pluginShareableRefKeys(plugin, marketplace),
          );
          if (matches.length === 1) {
            const { marketplace, plugin } = matches[0];
            if (marketplace.sourceType === 'codex') {
              decline(
                'Codex marketplace plugin shared updates run in the desktop app.',
              );
            }
            if (marketplace.builtIn) {
              if (marketplace.id !== BUILTIN_PLUGIN_MARKETPLACE_ID) {
                decline(
                  'Non-built-in marketplace plugin shared updates run in the desktop app.',
                );
              }
              if (cachedPluginHasSkills(plugin)) {
                decline(
                  'Built-in plugins containing skills run in the desktop app.',
                );
              }
              if (!options.canInstallBuiltInPlugin) {
                decline(
                  'Built-in plugin eligibility could not be verified on this daemon.',
                );
              }
              const eligible = await options
                .canInstallBuiltInPlugin({
                  marketplaceId: marketplace.id,
                  pluginName: plugin.name,
                  providers: ['claude'],
                })
                .catch(() => false);
              if (!eligible) {
                decline(
                  'This built-in plugin shared update runs in the desktop app.',
                );
              }
            } else {
              const ext = externalPluginSource(plugin);
              if (ext.present) {
                if (cachedPluginHasSkills(plugin)) {
                  decline(
                    'External plugins containing skills run in the desktop app.',
                  );
                }
                if (!cachedPluginHasVerifiedNoSkills(plugin)) {
                  decline(
                    'Uncached external plugin shared updates run in the desktop app.',
                  );
                }
                if (preflightIndex.sharedUnknown) {
                  decline(
                    'Plugin shared-pin state could not be verified on this daemon.',
                  );
                }
                const keys = marketplacePluginIndexKeys(marketplace, [
                  item.plugin_name,
                  ...sharedPluginNames(plugin),
                ]);
                if (
                  keys.some(
                    (key) =>
                      preflightIndex.shared.get(key)?.hasRevision === true,
                  )
                ) {
                  decline(
                    'Shared-pinned plugin updates run in the desktop app.',
                  );
                }
              }
            }
          } else if (
            matches.length === 0 &&
            item.marketplace.type === 'builtin'
          ) {
            if (!options.canInstallBuiltInPlugin) {
              decline(
                'Built-in plugin eligibility could not be verified on this daemon.',
              );
            }
            const eligible = await options
              .canInstallBuiltInPlugin({
                marketplaceId: BUILTIN_PLUGIN_MARKETPLACE_ID,
                pluginName: item.plugin_name,
                providers: ['claude'],
              })
              .catch(() => false);
            if (!eligible) {
              decline(
                'This built-in plugin shared update runs in the desktop app.',
              );
            }
          } else if (
            matches.length === 0 &&
            item.marketplace.type === 'github'
          ) {
            decline(
              'Uncached GitHub marketplace plugin shared updates run in the desktop app.',
            );
          }
        }
      }

      if (scopedFence.enforced) {
        reservation = await bindReceipt(
          context,
          scopedFence,
          source,
          snapshot,
          initial.id,
          revision,
        );
      }
      const assertAuthorizedCurrent = async (): Promise<void> => {
        reservation?.signal.throwIfAborted();
        await assertCurrent();
        const latest = await fetchLiveShare(
          source.remoteId,
          Boolean(source.fromPublicShare),
          {
            signal: context.signal,
            readPluginPins: Boolean(source.fromPublicShare),
            boundAuth,
            fence: scopedFence,
          },
        );
        if (
          latest.contentHash !== snapshot.contentHash ||
          !sameReceiptOwner(latest, snapshot) ||
          latest.package?.digest !== snapshot.package?.digest ||
          pinFingerprint(latest.collection) !==
            pinFingerprint(snapshot.collection)
        ) {
          throw new SharedUpdateFailureError(
            'conflict',
            'The shared Collection changed during the update.',
          );
        }
        await assertCurrent();
      };

      await assertCurrent();
      let packaged:
        | {
            readonly customSkills: Map<string, CollectionSkillRef>;
            readonly skills: CollectionSkillRef[];
            readonly mcpServers: CollectionMcpRef[];
            readonly uninstalledResourceLabels: string[];
            readonly pluginResources: CollectionPluginResource[];
            readonly keptLocalFiles: string[];
          }
        | undefined;

      if (snapshot.package) {
        const ref = snapshot.package;
        await assertAuthorizedCurrent();
        const download = await fetchCollectionPackage(
          source.remoteId,
          ref.digest,
          Boolean(source.fromPublicShare),
          context.signal,
          { boundAuth, fence: scopedFence },
        );
        if (download.digest !== ref.digest) {
          throw new SharedUpdateFailureError(
            'conflict',
            'The Collection package does not match the authorized snapshot.',
          );
        }
        const mcp = await resolveMcpRequirements(
          download.manifest.environmentRequirements,
          { catalogIdOnly: true },
        );
        if (mcp.unmetRequirements.length > 0) {
          throw new Error(
            'A Collection MCP requirement could not be resolved.',
          );
        }
        const { bound, verifiedBlobs } = await downloadVerifiedSkillBlobs(
          source.remoteId,
          download,
          Boolean(source.fromPublicShare),
          context.signal,
          assertAuthorizedCurrent,
          { boundAuth, fence: scopedFence },
        );
        await assertAuthorizedCurrent();
        const skillPort = options.skillPort;
        const installWriter = options.packageInstallWriter;
        if (!skillPort || !installWriter) {
          decline('Skill and package writers are not attached on this daemon.');
        }
        hasWritten = true;
        recordEffect('Collection capability package');
        const materialized = await skillPort.materializePackage({
          packageDigest: download.digest,
          pipelineContentHash: download.manifest.pipelineContentHash,
          resources: toMaterializeResources(bound),
          primarySkill: null,
          reusableIds: null,
          requireNoPendingUninstall: true,
          verifyStoredContext: false,
          verifiedBlobs,
          signal: context.signal,
          beforePublish: async (folders): Promise<void> => {
            await authorizeReusedFolders(
              folders,
              scopedFence,
              boundAuth,
              context.signal,
            );
            await assertAuthorizedCurrent();
          },
          checkLive: () => {
            reservation?.signal.throwIfAborted();
            context.signal.throwIfAborted();
          },
        });
        pkgRollbackToken = materialized.rollbackToken;
        const previousInstall = await findPreviousInstall(initial.id);
        const installRecord: CapabilityPackageInstallRecord = {
          owner: { kind: 'collection', localId: initial.id },
          originExternalId: source.remoteId,
          pipelineContentHash: download.manifest.pipelineContentHash,
          packageDigest: download.digest,
          installedAt: wireInstalledAt(new Date().toISOString()),
        };
        attemptedPkgInstall = {
          previous: previousInstall,
          wrote: installRecord,
        };
        await installWriter.upsert(installRecord);
        const customSkills = new Map<string, CollectionSkillRef>();
        for (const item of snapshot.collection.items) {
          if (item.type !== 'custom_skill') continue;
          const resourceIds = new Set(
            download.manifest.resources
              .filter((resource) =>
                resource.trees.some((tree) =>
                  tree.entries.some(
                    (entry) =>
                      entry.path === 'SKILL.md' &&
                      entry.sha256 === item.contentHash,
                  ),
                ),
              )
              .map((resource) => resource.id),
          );
          const matches = materialized.installedSkills.filter((skill) =>
            resourceIds.has(skill.resourceId),
          );
          const localNames = Array.from(
            new Set(matches.map((skill) => skill.localName)),
          );
          if (localNames.length !== 1) {
            throw new Error(
              'A custom skill has no unambiguous package resource mapping.',
            );
          }
          customSkills.set(item.skillId, {
            sourceId: 'custom:app',
            skillName: localNames[0],
          });
        }
        packaged = {
          customSkills,
          skills: materialized.installedSkills.map((skill) => ({
            sourceId: 'custom:app',
            skillName: skill.localName,
          })),
          mcpServers: mcp.mcpServerRefs,
          uninstalledResourceLabels: materialized.uninstalledResourceLabels,
          pluginResources: pluginResourcesOf(
            download.manifest.resources,
            materialized.uninstalledResourceLabels,
          ),
          keptLocalFiles: materialized.keptLocalFiles,
        };
      }

      const skills = new Map<string, CollectionSkillRef>();
      const plugins = new Map<string, CollectionPluginRef>();
      for (const skill of packaged?.skills ?? []) {
        skills.set(JSON.stringify([skill.sourceId, skill.skillName]), skill);
      }

      for (const item of uniqueItems) {
        await assertAuthorizedCurrent();
        const packagedSkill =
          item.type === 'custom_skill'
            ? packaged?.customSkills.get(item.skillId)
            : undefined;
        if (packaged && item.type === 'custom_skill' && !packagedSkill) {
          throw new SharedUpdateFailureError(
            'execution_failed',
            'A packaged custom skill could not be resolved.',
          );
        }
        if (packagedSkill) {
          skills.set(
            JSON.stringify([packagedSkill.sourceId, packagedSkill.skillName]),
            packagedSkill,
          );
          continue;
        }
        if (item.type === 'custom_skill') {
          const skillPort = options.skillPort;
          if (!skillPort) decline('Skill writer is not attached.');
          const skill = snapshot.customSkills.find(
            (candidate) =>
              candidate.id === item.skillId &&
              candidate.contentHash === item.contentHash,
          );
          if (!skill) {
            throw new Error(
              'The custom skill is missing from the authorized Collection snapshot.',
            );
          }
          await assertAuthorizedCurrent();
          hasWritten = true;
          recordEffect(item.skill_name);
          const imported = await skillPort.writeRawSkill(
            {
              skillName: skill.name,
              rawSkill: skill.rawSkill,
              inCollection: true,
              ...(source.fromPublicShare
                ? {
                    publicShare: {
                      externalId: skill.id,
                      contentHash: skill.contentHash,
                      collection: {
                        externalId: source.remoteId,
                        contentHash: snapshot.contentHash,
                      },
                    },
                  }
                : { sourceRemoteId: skill.id }),
            },
            context.signal,
            {
              beforeCommit: assertAuthorizedCurrent,
              deferAdopt: true,
            },
          );
          if (imported.rollback) rawSkillRollbacks.push(imported.rollback);
          if (imported.commit) rawSkillCommits.push(imported.commit);
          const verifiedRaw =
            imported.rawSkill ??
            (await skillPort.readRawSkill(imported.skillId, context.signal));
          if (sha256Text(verifiedRaw) !== item.contentHash) {
            throw new SharedUpdateFailureError(
              'conflict',
              'The custom skill changed during import.',
            );
          }
          const ref: CollectionSkillRef = {
            sourceId: 'custom:app',
            skillName: imported.skillName,
          };
          skills.set(JSON.stringify([ref.sourceId, ref.skillName]), ref);
          continue;
        }
        if (item.type === 'skill') {
          const skillPort = options.skillPort;
          if (!skillPort) decline('Skill writer is not attached.');
          const refKey = getShareablePluginRefKey(item);
          const find = (): NonNullable<
            ReturnType<DaemonSkillCollectionPort['loadSkills']>['data']
          > => {
            const inventory = skillPort.loadSkills();
            if (!inventory.success || !inventory.data) {
              throw new Error('Could not read the installed skills.');
            }
            return inventory.data.filter(
              (skill) =>
                skill.shareableSource &&
                getShareablePluginRefKey({
                  type: 'skill',
                  source: skill.shareableSource,
                  skill_name: skill.name,
                }) === refKey,
            );
          };
          let matches = find();
          if (matches.length === 0 && item.source.type === 'github') {
            await assertAuthorizedCurrent();
            hasWritten = true;
            recordEffect(item.skill_name);
            const installed = await skillPort.installSkills(
              item.source.repo,
              [item.skill_name],
              { signal: context.signal },
            );
            if (!installed.success) {
              throw new Error(installed.error ?? 'Skill installation failed.');
            }
            matches = find();
          }
          if (matches.length !== 1) {
            throw new Error('The exact skill reference could not be resolved.');
          }
          const matched = matches[0];
          const ref: CollectionSkillRef = {
            sourceId: matched.sourceId,
            skillName: matched.name,
          };
          skills.set(JSON.stringify([ref.sourceId, ref.skillName]), ref);
          continue;
        }
        // Plugin item (claude_plugin | codex_plugin)
        const writeHost = options.pluginWriteHost;
        if (
          !writeHost?.addMarketplace ||
          !writeHost.installBuiltInPlugin ||
          !writeHost.installExternalPlugin
        ) {
          decline('Plugin writer is not attached on this daemon.');
        }
        let catalog = await loadMarketplaces(context);
        const findPlugin = (): Array<{
          marketplace: CachedMarketplace;
          plugin: CachedPlugin;
        }> =>
          sharedPluginMatches(
            equivalentShareablePluginRefKeys(item),
            catalog.marketplaces.flatMap((marketplace) =>
              marketplace.plugins.map((plugin) => ({ marketplace, plugin })),
            ),
            ({ marketplace, plugin }) =>
              pluginShareableRefKeys(plugin, marketplace),
          );
        let matches = findPlugin();
        if (matches.length === 0 && item.marketplace.type === 'github') {
          await assertAuthorizedCurrent();
          const added = await writeHost.addMarketplace({
            repo: item.marketplace.repo,
          });
          if (!added.success) {
            throw new Error(
              added.error ?? 'The marketplace could not be added.',
            );
          }
          hasWritten = true;
          recordEffect(item.plugin_name);
          catalog = await loadMarketplaces(context);
          matches = findPlugin();
        }
        if (matches.length !== 1) {
          throw new Error('The exact plugin reference could not be resolved.');
        }
        const { marketplace, plugin } = matches[0];
        let resolvedPlugin: CollectionPluginRef = {
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
        };
        if (marketplace.builtIn || marketplace.sourceType === 'codex') {
          const providers: Array<'claude' | 'codex'> =
            item.type === 'codex_plugin' ? ['codex'] : ['claude'];
          await assertAuthorizedCurrent();
          const installed = await writeHost.installBuiltInPlugin({
            marketplaceId: marketplace.id,
            pluginName: plugin.name,
            providers,
          });
          if (!installed.success) {
            throw new Error(
              installed.error ?? 'The plugin could not be installed.',
            );
          }
          hasWritten = true;
          recordEffect(item.plugin_name);
        } else {
          const ext = externalPluginSource(plugin);
          if (ext.present) {
            if (!ext.url) {
              throw new Error(
                `Plugin "${plugin.name}" has no external source to install from.`,
              );
            }
            await assertAuthorizedCurrent();
            const installed = await writeHost.installExternalPlugin({
              marketplaceId: marketplace.id,
              pluginName: plugin.name,
              sourceUrl: ext.url,
              remote: true,
              disableRedirects: true,
              origin: {
                kind: 'main',
                strict: true,
                principalId: context.caller.principalId,
                clientInstanceId: context.caller.clientInstanceId,
                authorityId: context.caller.authorityId,
              },
            });
            if (!installed.success) {
              throw new Error(
                installed.error ?? 'The plugin could not be installed.',
              );
            }
            hasWritten = true;
            recordEffect(item.plugin_name);
            await writeHost.refreshMarketplaces?.({}).catch(() => undefined);
            catalog = await loadMarketplaces(context);
            const refreshed = findPlugin();
            if (refreshed.length === 1) {
              resolvedPlugin = {
                marketplaceId: refreshed[0].marketplace.id,
                pluginName: refreshed[0].plugin.name,
              };
            }
          }
        }
        plugins.set(
          JSON.stringify([
            resolvedPlugin.marketplaceId,
            resolvedPlugin.pluginName,
          ]),
          resolvedPlugin,
        );
      }

      await assertAuthorizedCurrent();
      const now = new Date().toISOString();
      const updatedConfig: RevisedStoredCollection = {
        ...initial,
        revision,
        skills: Array.from(skills.values()),
        plugins: Array.from(plugins.values()),
        mcpServers: packaged?.mcpServers ?? initial.mcpServers,
        updatedAt: now,
        sharedSource: {
          ...source,
          contentHash: snapshot.contentHash,
          fetchedAt: now,
        },
      };
      hasWritten = true;
      const saved = await writeCollectionFenced(
        updatedConfig,
        { kind: 'revision', revision: params.expectedRevision },
        scopedFence,
        boundAuth,
        context.signal,
        reservation,
      );
      savedUpdateRevision = isRevised(saved.collection)
        ? saved.collection.revision
        : undefined;
      await scopedFence.assertCurrent();
      await assertBoundAuthCurrent(boundAuth, scopedFence);
      for (const commitRaw of rawSkillCommits.splice(0)) {
        await commitRaw();
      }
      rawSkillRollbacks.length = 0;
      if (pkgRollbackToken !== null && options.skillPort) {
        const committedToken = pkgRollbackToken;
        pkgRollbackToken = null;
        await options.skillPort.commitPackage?.(committedToken);
      }
      attemptedPkgInstall = undefined;

      let uninstalledResourceLabels = [
        ...(packaged?.uninstalledResourceLabels ?? []),
      ];
      if (
        uninstalledResourceLabels.length > 0 &&
        (packaged?.pluginResources.length ?? 0) > 0 &&
        options.pluginReads
      ) {
        try {
          const catalog = await loadMarketplaces(context);
          const pluginList = Array.from(plugins.values());
          const rows = catalog.marketplaces.flatMap((marketplace) =>
            marketplace.plugins.flatMap((plugin) =>
              pluginList.some(
                (ref) =>
                  ref.marketplaceId === marketplace.id &&
                  ref.pluginName === plugin.name,
              )
                ? [plugin]
                : [],
            ),
          );
          const byLabel = new Map<string, boolean>();
          for (const resource of packaged?.pluginResources ?? []) {
            byLabel.set(
              resource.label,
              (byLabel.get(resource.label) ?? true) &&
                rows.some(
                  (plugin) =>
                    plugin.name === resource.pluginName &&
                    pluginListedLabels(plugin).has(resource.label),
                ),
            );
          }
          uninstalledResourceLabels = uninstalledResourceLabels.filter(
            (label) => !byLabel.get(label),
          );
        } catch {
          // Keep all labels when the catalog cannot be read.
        }
      }

      return {
        collection: saved.collection,
        preservedLegacyMcpRefs:
          !snapshot.package && initial.mcpServers.length > 0,
        ...(uninstalledResourceLabels.length > 0
          ? { uninstalledResourceLabels }
          : {}),
        ...(packaged?.keptLocalFiles.length
          ? { keptLocalFiles: packaged.keptLocalFiles }
          : {}),
      };
    } catch (error) {
      let rollbackFailed = false;
      let ledgerConfirmed = true;
      if (savedUpdateRevision !== undefined && initialForRollback) {
        const rev = savedUpdateRevision;
        savedUpdateRevision = undefined;
        try {
          // METH minor 6: a fresh revision, so the stale tokens stay stale.
          await options.store.write(
            {
              ...initialForRollback,
              revision: randomUUID(),
              updatedAt: new Date().toISOString(),
            },
            { kind: 'revision', revision: rev },
            undefined,
            reservation ? revision : undefined,
          );
        } catch {
          rollbackFailed = true;
        }
      }
      if (attemptedPkgInstall !== undefined && options.packageInstallWriter) {
        const pkgInstall = attemptedPkgInstall;
        attemptedPkgInstall = undefined;
        try {
          await restorePackageInstallLedger(
            options.packageInstallWriter,
            pkgInstall.wrote,
            pkgInstall.previous,
          );
        } catch {
          ledgerConfirmed = false;
          rollbackFailed = true;
        }
      }
      if (ledgerConfirmed && pkgRollbackToken !== null && options.skillPort) {
        const token = pkgRollbackToken;
        pkgRollbackToken = null;
        try {
          const res = await options.skillPort.rollbackPackage(token);
          if (!res.rolledBack) rollbackFailed = true;
        } catch {
          rollbackFailed = true;
        }
      }
      for (const rollbackRaw of rawSkillRollbacks.splice(0).reverse()) {
        try {
          await rollbackRaw();
        } catch {
          rollbackFailed = true;
        }
      }
      if (
        !reservation &&
        !hasWritten &&
        error instanceof CanopyOperationError &&
        error.payload.kind === 'capability_unavailable'
      ) {
        // Re-emit without any foreign pluginWrite.* code so dispatcher passes
        // the typed hand-off straight to Electron main (CAN-9911 I-R2.2).
        decline(error.message);
      }
      if (
        !reservation &&
        !hasWritten &&
        error instanceof PackageInstallDeclinedError
      ) {
        decline(error.message);
      }
      const updateCode: UpdateErrorCode =
        error instanceof SharedUpdateFailureError
          ? error.updateCode
          : error instanceof LocalOnlyCloudDeniedError
            ? 'permission_denied'
            : error instanceof ResourceContextRefusal
              ? error.policy
                ? 'permission_denied'
                : 'conflict'
              : error instanceof CollectionStoreRefusal
                ? error.code === 'not_found'
                  ? 'not_found'
                  : error.code === 'invalid'
                    ? 'invalid_payload'
                    : error.code === 'index_rebuilding' ||
                        error.code === 'rollback_changed'
                      ? 'execution_failed'
                      : 'conflict'
                : error instanceof CloudAccessDeniedError ||
                    (error instanceof CloudHttpError &&
                      (error.status === 401 || error.status === 403))
                  ? 'permission_denied'
                  : error instanceof CloudHttpError && error.status === 404
                    ? 'not_found'
                    : 'execution_failed';
      const baseMessage =
        error instanceof Error ? error.message : 'Collection update failed.';
      const rollbackSuffix = rollbackFailed
        ? ' Rollback of the capability package was incomplete.'
        : '';
      const message =
        effects.length > 0
          ? `${baseMessage}${rollbackSuffix} Some resources may have been added; refresh the inventory before retrying.`
          : baseMessage;
      throw new CanopyOperationError(
        {
          kind: updateErrorCodeToKind(updateCode),
          code: updateErrorCodeToProtocol(updateCode),
          message,
          details: {
            updateCode,
            ...(effects.length > 0 ? { partialResourceEffects: effects } : {}),
          },
          retry: { kind: 'never' },
        },
        error,
      );
    } finally {
      await reservation?.settle();
    }
  }

  async function installSkillPackage(
    params: SkillPackageInstallParams,
    context: CanopyHandlerContext,
  ): Promise<SkillPackageInstallResult> {
    const { skillPort, packageInstallWriter: writer, receipts } = options;
    const { remoteId, publicShare = false, packageRef } = params;
    const { signal } = context;
    const endpoint = requireCloudEndpoint();
    const fence = await captureContext(signal);
    if (
      !skillPort ||
      !writer ||
      !receipts?.available(context) ||
      (!publicShare && !fence.enforced)
    )
      throw new PackageInstallDeclinedError('Skill install unavailable');
    const boundAuth = publicShare ? undefined : await capturePrivateAuth(fence);
    const opts = { family: 'skills' as const, fence, boundAuth };
    const check = async (): Promise<void> => {
      signal.throwIfAborted();
      await fence.assertCurrent();
      await assertBoundAuthCurrent(boundAuth, fence);
    };
    const get = async (path: string): Promise<unknown> => {
      const raw = await sendVersionedJson({
        path,
        authenticated: !publicShare,
        boundAuth,
        fence,
        signal,
      });
      if (boundAuth && JSON.stringify(raw).includes(boundAuth.apiKey))
        throw new CloudUnavailableError('Invalid response');
      return raw;
    };
    const cached = boundAuth?.record.entry.capabilities;
    if (
      boundAuth &&
      !(Array.isArray(cached) && cached.includes('skills-crud-v1'))
    ) {
      const live = await get(`/.well-known/${endpoint.wellKnownNamespace}`);
      if (
        !isRecord(live) ||
        !Array.isArray(live.capabilities) ||
        !live.capabilities.includes('skills-crud-v1')
      )
        throw new PackageInstallDeclinedError('Skills unavailable');
    }
    const snapshot = async (): Promise<
      ReturnType<typeof parseSkillSnapshot>
    > => {
      const raw = await get(
        publicShare
          ? publicShareSnapshotApiPath(endpoint.apiNamespace, 'skill', remoteId)
          : `/api/v1/${endpoint.apiNamespace}/skills/${encodeURIComponent(remoteId)}`,
      );
      const detail = parseSkillSnapshot(raw, params);
      await fence.assertRemoteOwner(detail.owner, signal);
      return detail;
    };
    const detail = await snapshot();
    const download = await fetchCollectionPackage(
      remoteId,
      packageRef.digest,
      publicShare,
      signal,
      opts,
    );
    if (
      download.digest !== packageRef.digest ||
      download.manifest.pipelineContentHash !== detail.hash ||
      (boundAuth &&
        JSON.stringify(download.manifest).includes(boundAuth.apiKey))
    )
      throw new PipelinePackageInvalidError('Skill package changed');
    const { bound, verifiedBlobs } = await downloadVerifiedSkillBlobs(
      remoteId,
      download,
      publicShare,
      signal,
      check,
      opts,
    );
    return installVerifiedSkillPackage({
      context,
      params,
      fence,
      check,
      detail,
      snapshot,
      receipts,
      skillPort,
      writer,
      dataRoot: options.dataRoot,
      resources: toMaterializeResources(bound),
      verifiedBlobs,
      previous: () => findPreviousInstall(params.skillName, 'skill'),
      restore: (wrote, previous) =>
        restorePackageInstallLedger(writer, wrote, previous),
    });
  }

  return {
    async installSkillPackage(params, context) {
      try {
        return await installSkillPackage(params, context);
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.payload.code ===
            'core.catalog.skill.packageInstall.rollbackIncomplete'
        )
          throw error;
        if (context.signal.aborted) throw canopyCancelledError();
        // Never forward server text, credential-bearing causes, or filesystem paths.
        const kind =
          error instanceof PackageInstallDeclinedError
            ? 'capability_unavailable'
            : error instanceof LocalOnlyCloudDeniedError ||
                error instanceof CloudAccessDeniedError ||
                error instanceof ResourceContextRefusal ||
                (error instanceof CloudHttpError &&
                  [401, 403].includes(error.status))
              ? 'permission_denied'
              : error instanceof CloudUnavailableError ||
                  error instanceof CloudHttpError
                ? 'unavailable'
                : 'failed_precondition';
        throw new CanopyOperationError({
          kind,
          code: 'core.catalog.skill.packageInstall.failed',
          message: 'The skill package could not be installed.',
          retry: { kind: 'never' },
        });
      }
    },
    async installPackage(params, context) {
      try {
        return await runPackageInstallCore({
          context,
          collectionId: params.collectionId,
          fromPublicShare: Boolean(params.fromPublicShare),
          packageRef: params.packageRef,
          ...(params.localCollectionId !== undefined
            ? { localCollectionId: params.localCollectionId }
            : {}),
          ...(params.createCollection !== undefined
            ? { createCollection: params.createCollection }
            : {}),
          signal: context.signal,
        });
      } catch (error) {
        mapPackageInstallError(error);
      }
    },

    async preflightInstallEntry(
      request,
      context,
    ): Promise<PrefetchedCollectionEntryInstall> {
      if (!options.cloud) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
          message: 'Hosted Cloud features are unavailable in local-only mode.',
          retry: { kind: 'never' },
        });
      }
      if (!options.skillPort || !options.packageInstallWriter) {
        decline(
          'Collection entry install dependencies are not attached on this daemon.',
        );
      }
      if (!request.fromPublicShare && !options.cloudAccount) {
        decline('Cloud account authority is not attached on this daemon.');
      }
      if (context.signal.aborted) throw canopyCancelledError();
      let fence: CapturedCollectionContextFence | undefined;
      let boundAuth: BoundCloudAuth | undefined;
      let live: LiveCollectionShareSnapshot;
      let download: CollectionPackageDownload;
      try {
        fence = await captureContext(context.signal, {
          ...(request.targetLocalId !== undefined
            ? { localId: request.targetLocalId }
            : {}),
          fromPublicShare: request.fromPublicShare,
        });
        boundAuth = request.fromPublicShare
          ? undefined
          : await capturePrivateAuth(fence);
        live = await fetchLiveShare(request.remoteId, request.fromPublicShare, {
          signal: context.signal,
          boundAuth,
          fence,
        });
        if (
          live.contentHash !== request.expectedContentHash ||
          (live.package?.digest ?? null) !== request.package.digest
        ) {
          throw new CanopyOperationError({
            kind: 'conflict',
            code: CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
            message: 'The shared collection changed.',
            retry: { kind: 'never' },
          });
        }
        // SEC-I1 / I-R4.1: before the key is admitted. A create saves the
        // share as its source; so does a target that already has one.
        if (fence.enforced) {
          const target =
            request.targetLocalId === undefined
              ? null
              : await readStoredCollection(
                  options.store,
                  request.targetLocalId,
                );
          requireReceiptPort(
            context,
            fence,
            target === null ||
              target === UNREADABLE ||
              Boolean(target.sharedSource),
          );
        }
        download = await fetchCollectionPackage(
          request.remoteId,
          request.package.digest,
          request.fromPublicShare,
          context.signal,
          { boundAuth, fence },
        );
      } catch (error) {
        if (context.signal.aborted) throw canopyCancelledError();
        if (error instanceof PackageInstallDeclinedError) {
          decline(error.message);
        }
        if (error instanceof CanopyOperationError) {
          throw error;
        }
        if (error instanceof LocalOnlyCloudDeniedError) {
          throw new CanopyOperationError({
            kind: 'permission_denied',
            code: CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
            message: error.message,
            retry: { kind: 'never' },
          });
        }
        if (error instanceof ResourceContextRefusal) {
          throw new CanopyOperationError({
            kind: error.policy ? 'permission_denied' : 'conflict',
            code: error.policy
              ? CATALOG_COLLECTION_ERROR_CODES.entryUnreadable
              : CATALOG_COLLECTION_ERROR_CODES.revisionConflict,
            message: error.message,
            retry: { kind: 'never' },
          });
        }
        if (error instanceof PipelinePackageInvalidError) {
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: CATALOG_COLLECTION_ERROR_CODES.packageInvalid,
            message: error.message,
            retry: { kind: 'never' },
          });
        }
        if (error instanceof CloudAccessDeniedError) {
          throw new CanopyOperationError({
            kind: 'permission_denied',
            code: CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
            message: error.message,
            retry: { kind: 'never' },
          });
        }
        if (error instanceof CloudHttpError) {
          if (error.serverCode === 'pipeline_share_changed') {
            throw new CanopyOperationError({
              kind: 'conflict',
              code: CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
              message: error.message,
              retry: { kind: 'never' },
            });
          }
          if (error.status === 404) {
            const latest = await fetchLiveShare(
              request.remoteId,
              request.fromPublicShare,
              {
                signal: context.signal,
                boundAuth,
                ...(fence ? { fence } : {}),
              },
            ).catch(() => null);
            if (
              latest !== null &&
              (latest.package?.digest ?? null) !== request.package.digest
            ) {
              throw new CanopyOperationError({
                kind: 'conflict',
                code: CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
                message: 'The shared collection changed.',
                retry: { kind: 'never' },
              });
            }
            throw new CanopyOperationError({
              kind: 'not_found',
              code: CATALOG_COLLECTION_ERROR_CODES.remoteNotFound,
              message: error.message,
              retry: { kind: 'never' },
            });
          }
          if (error.status === 401 || error.status === 403) {
            throw new CanopyOperationError({
              kind: 'permission_denied',
              code: CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
              message: error.message,
              retry: { kind: 'never' },
            });
          }
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: CATALOG_COLLECTION_ERROR_CODES.remoteUnavailable,
            message: error.message,
            retry: { kind: 'same_idempotency_key' },
          });
        }
        if (error instanceof CloudUnavailableError) {
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: CATALOG_COLLECTION_ERROR_CODES.remoteUnavailable,
            message: error.message,
            retry: { kind: 'same_idempotency_key' },
          });
        }
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            code: CATALOG_COLLECTION_ERROR_CODES.remoteUnavailable,
            message:
              error instanceof Error ? error.message : 'Cloud request failed.',
            retry: { kind: 'same_idempotency_key' },
          },
          error,
        );
      }
      if (download.digest !== request.package.digest) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: CATALOG_COLLECTION_ERROR_CODES.packageInvalid,
          message:
            'The capability package changed. Refresh and review it before installing.',
          retry: { kind: 'never' },
        });
      }
      const requirements = download.manifest.environmentRequirements;
      if (
        requirements.some((req) => req.kind === 'mcp') &&
        !options.mcpServerRepository
      ) {
        decline('MCP server repository is not attached on this daemon.');
      }
      if (
        requirements.some(
          (req) =>
            req.kind === 'model' ||
            (req.kind === 'runtime' && req.displayName === 'ollama'),
        )
      ) {
        decline(
          'Model and Ollama package requirement probes run in the desktop app.',
        );
      }
      if (!fence) {
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: CATALOG_COLLECTION_ERROR_CODES.remoteUnavailable,
          message: 'Workspace context fence could not be captured.',
          retry: { kind: 'same_idempotency_key' },
        });
      }
      return {
        live,
        download,
        fence,
        ...(boundAuth ? { boundAuth } : {}),
      };
    },

    async installEntry(
      request,
      context,
      prefetched,
    ): Promise<CollectionEntryInstall> {
      if (!options.cloud) {
        return { status: 'refused', refusal: 'remoteAccessDenied' };
      }
      // Admitted: a decline here would be recorded under the key (SEC-I4).
      if (!options.skillPort || !options.packageInstallWriter) {
        return { status: 'refused', refusal: 'remoteUnavailable' };
      }
      const { signal, target } = request;
      const checkLive = (): void => {
        if (signal.aborted) throw new Error('The install was cancelled.');
      };
      try {
        checkLive();
        const { live, download, fence, boundAuth } = prefetched;
        await fence.assertCurrent();
        await assertBoundAuthCurrent(boundAuth, fence);
        if (
          live.contentHash !== request.expectedContentHash ||
          (live.package?.digest ?? null) !== request.package.digest
        ) {
          return { status: 'refused', refusal: 'remoteVersionConflict' };
        }
        checkLive();
        const installed = await runPackageInstallCore({
          context,
          live,
          collectionId: request.remoteId,
          fromPublicShare: request.fromPublicShare,
          packageRef: request.package,
          prefetchedDownload: download,
          fence,
          ...(boundAuth ? { boundAuth } : {}),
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
            : {
                localCollectionId: target.id,
                expectedRevision: target.expectedRevision,
              }),
          keepExistingMcp: true,
          signal,
          ...(request.deadlineAt !== undefined
            ? { deadlineAt: request.deadlineAt }
            : {}),
          checkBeforeMaterialization: async () => {
            await fence.assertCurrent();
            await assertBoundAuthCurrent(boundAuth);
            const now = await fetchLiveShare(
              request.remoteId,
              request.fromPublicShare,
              { signal, boundAuth, fence },
            );
            if (
              now.contentHash !== request.expectedContentHash ||
              !sameReceiptOwner(now, live) ||
              (now.package?.digest ?? null) !== request.package.digest
            ) {
              throw new CanopyOperationError({
                kind: 'conflict',
                code: CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
                message: 'The shared collection changed.',
                retry: { kind: 'never' },
              });
            }
          },
          unmetOtherRequirements: async (requirements) => {
            const unmet: PipelinePackageEnvironmentRequirement[] = [];
            for (const req of requirements) {
              checkLive();
              if (
                req.kind === 'model' ||
                (req.kind === 'runtime' && req.displayName === 'ollama')
              ) {
                throw new PackageInstallDeclinedError(
                  'Model and Ollama package requirement probes run in the desktop app.',
                );
              }
              if (req.kind === 'connector') {
                if (/^github(?: authentication)?$/i.test(req.displayName)) {
                  const token = options.githubToken
                    ? await options.githubToken().catch(() => null)
                    : null;
                  if (!token) unmet.push(req);
                }
                continue;
              }
              const probed = await probeRequirementInDaemon(req, env);
              if (probed.status === 'missing') unmet.push(req);
            }
            return unmet;
          },
          validatePrepared: (prepared, answer) => {
            const entry = projected(prepared);
            const parts: CollectionEntryInstallParts = {
              installedSkills: answer.installedSkills,
              unmetRequirements: answer.unmetRequirements.map((r) => ({
                id: r.id,
                kind: r.kind,
                displayName: r.displayName,
                required: r.required,
                setupHint: r.setupHint,
              })),
              uninstalledResourceLabels: answer.uninstalledResourceLabels,
              keptLocalFiles: answer.keptLocalFiles,
            };
            if (entry === null || !request.fits(entry, parts)) {
              throw new EntryTooLargeError();
            }
          },
        });
        if (!isRevised(installed.collection)) {
          throw new Error('The collection store saved no revision.');
        }
        return {
          status: 'installed',
          entry: storedEntry(installed.collection),
          installedSkills: installed.installedSkills.map(
            ({ name, localName }) => ({ name, localName }),
          ),
          unmetRequirements: installed.unmetRequirements.map((r) => ({
            id: r.id,
            kind: r.kind,
            displayName: r.displayName,
            required: r.required,
            setupHint: r.setupHint,
          })),
          uninstalledResourceLabels: installed.uninstalledResourceLabels,
          keptLocalFiles: installed.keptLocalFiles,
        };
      } catch (error) {
        // SEC-I4 / METH minor 3: this runs inside the admitted keyed effect,
        // whose failure the key records. A check that newly can't confirm
        // access (a lagging membership refresh, custody) is never the
        // desktop hand-off here: main could only replay it. It is this
        // operation's own refusal, after the rollback above.
        if (
          error instanceof PackageInstallDeclinedError ||
          (error instanceof CanopyOperationError &&
            error.payload.kind === 'capability_unavailable')
        ) {
          if (signal.aborted) throw canopyCancelledError();
          return { status: 'refused', refusal: 'remoteUnavailable' };
        }
        if (error instanceof ResourceContextRefusal) {
          throw new CanopyOperationError({
            kind: error.policy ? 'permission_denied' : 'conflict',
            code: error.policy
              ? CATALOG_COLLECTION_ERROR_CODES.entryUnreadable
              : CATALOG_COLLECTION_ERROR_CODES.revisionConflict,
            message: error.message,
            retry: { kind: 'never' },
          });
        }
        if (
          error instanceof CanopyOperationError &&
          error.payload.code ===
            CATALOG_COLLECTION_ERROR_CODES.installRollbackIncomplete
        ) {
          return { status: 'refused', refusal: 'installRollbackIncomplete' };
        }
        if (signal.aborted) throw error;
        if (error instanceof EntryTooLargeError) {
          return { status: 'refused', refusal: 'answerTooLarge' };
        }
        if (error instanceof PipelinePackageInvalidError) {
          return { status: 'refused', refusal: 'packageInvalid' };
        }
        if (error instanceof CloudAccessDeniedError) {
          return { status: 'refused', refusal: 'remoteAccessDenied' };
        }
        if (error instanceof CloudUnavailableError) {
          return { status: 'refused', refusal: 'remoteUnavailable' };
        }
        if (error instanceof CloudHttpError) {
          if (error.serverCode === 'pipeline_share_changed') {
            return { status: 'refused', refusal: 'remoteVersionConflict' };
          }
          if (error.status === 404) {
            let live: LiveCollectionShareSnapshot | null = null;
            try {
              live = await fetchLiveShare(
                request.remoteId,
                request.fromPublicShare,
                {
                  signal,
                  ...(prefetched.boundAuth
                    ? { boundAuth: prefetched.boundAuth }
                    : {}),
                  fence: prefetched.fence,
                },
              );
            } catch (liveError) {
              if (liveError instanceof ResourceContextRefusal) {
                throw new CanopyOperationError({
                  kind: liveError.policy ? 'permission_denied' : 'conflict',
                  code: liveError.policy
                    ? CATALOG_COLLECTION_ERROR_CODES.entryUnreadable
                    : CATALOG_COLLECTION_ERROR_CODES.revisionConflict,
                  message: liveError.message,
                  retry: { kind: 'never' },
                });
              }
              live = null;
            }
            if (
              live !== null &&
              (live.package?.digest ?? null) !== request.package.digest
            ) {
              return { status: 'refused', refusal: 'remoteVersionConflict' };
            }
            return { status: 'refused', refusal: 'remoteNotFound' };
          }
          if (error.status === 401 || error.status === 403) {
            return { status: 'refused', refusal: 'remoteAccessDenied' };
          }
          return { status: 'refused', refusal: 'remoteUnavailable' };
        }
        if (error instanceof CanopyOperationError) {
          if (
            error.payload.code ===
            CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict
          ) {
            return { status: 'refused', refusal: 'remoteVersionConflict' };
          }
          if (
            error.payload.code === CATALOG_COLLECTION_ERROR_CODES.entryNotFound
          ) {
            return { status: 'refused', refusal: 'entryNotFound' };
          }
          if (
            error.payload.code ===
            CATALOG_COLLECTION_ERROR_CODES.revisionConflict
          ) {
            if ('id' in target) {
              const latest = await readStoredCollection(
                options.store,
                target.id,
              );
              if (latest === null) {
                return { status: 'refused', refusal: 'entryNotFound' };
              }
              if (latest !== UNREADABLE) {
                return {
                  status: 'conflict',
                  currentRevision: latest.revision,
                };
              }
            }
          }
        }
        if (error instanceof CollectionStoreRefusal) {
          if (error.code === 'not_found') {
            return { status: 'refused', refusal: 'entryNotFound' };
          }
          if (error.code === 'conflict' && 'id' in target) {
            const latest = await readStoredCollection(options.store, target.id);
            if (latest === null) {
              return { status: 'refused', refusal: 'entryNotFound' };
            }
            if (latest !== UNREADABLE) {
              return { status: 'conflict', currentRevision: latest.revision };
            }
          }
        }
        throw error;
      }
    },

    async applySharedUpdate(params, context) {
      if (!options.cloud) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: 'core.catalog.collection.sharedUpdate.permissionDenied',
          message: 'Hosted Cloud features are unavailable in local-only mode.',
          details: { updateCode: 'permission_denied' },
          retry: { kind: 'never' },
        });
      }
      let fence: CapturedCollectionContextFence;
      try {
        fence = await captureContext(context.signal, {
          localId: params.collectionId,
        });
      } catch (error) {
        if (error instanceof PackageInstallDeclinedError) {
          decline(error.message);
        }
        if (error instanceof ResourceContextRefusal) {
          const updateCode: UpdateErrorCode = error.policy
            ? 'permission_denied'
            : 'conflict';
          throw new CanopyOperationError(
            {
              kind: updateErrorCodeToKind(updateCode),
              code: updateErrorCodeToProtocol(updateCode),
              message: error.message,
              details: { updateCode },
              retry: { kind: 'never' },
            },
            error,
          );
        }
        throw error;
      }
      const key = JSON.stringify([
        fence.key,
        params.collectionId,
        context.lease?.leaseId,
      ]);
      // SEC Minor 2: wait for any draining aborted update on this key to finish
      // its rollback before starting a fresh retry.
      const pendingDrain = drainingUpdates.get(key);
      if (pendingDrain) {
        await pendingDrain;
        context.signal.throwIfAborted();
        await fence.assertCurrent();
      }
      let entry = activeUpdates.get(key);
      if (entry) {
        if (entry.revision !== params.expectedRevision) {
          throw new CanopyOperationError({
            kind: 'conflict',
            code: 'core.catalog.collection.sharedUpdate.conflict',
            message: 'Another update is in progress.',
            details: { updateCode: 'conflict' },
            retry: { kind: 'never' },
          });
        }
      } else {
        const controller = new AbortController();
        const sharedContext: CanopyHandlerContext = {
          ...context,
          signal: controller.signal,
        };
        const result = runSharedUpdate(params, sharedContext, fence);
        entry = {
          revision: params.expectedRevision,
          result,
          waiters: 0,
          controller,
        };
        activeUpdates.set(key, entry);
        const cleanup = (): void => {
          if (activeUpdates.get(key)?.result === result) {
            activeUpdates.delete(key);
          }
        };
        void result.then(cleanup, cleanup);
      }
      // Isolate each caller's abort from sibling coalesced waiters; abort the
      // underlying update only once every waiter has cancelled (security Minor 4).
      entry.waiters += 1;
      const currentEntry = entry;
      const releaseWaiter = (): void => {
        currentEntry.waiters -= 1;
        if (currentEntry.waiters === 0) {
          if (activeUpdates.get(key) === currentEntry) {
            activeUpdates.delete(key);
          }
          const drain = currentEntry.result.then(
            () => undefined,
            () => undefined,
          );
          drainingUpdates.set(key, drain);
          void drain.finally(() => {
            if (drainingUpdates.get(key) === drain) {
              drainingUpdates.delete(key);
            }
          });
          currentEntry.controller.abort();
        }
      };
      if (context.signal.aborted) {
        releaseWaiter();
        throw canopyCancelledError();
      }
      let settled = false;
      return new Promise<CatalogCollectionApplySharedUpdateResult>(
        (resolve, reject) => {
          const onAbort = (): void => {
            if (settled) return;
            settled = true;
            releaseWaiter();
            reject(canopyCancelledError());
          };
          context.signal.addEventListener('abort', onAbort, { once: true });
          currentEntry.result.then(
            (value) => {
              if (settled) return;
              settled = true;
              context.signal.removeEventListener('abort', onAbort);
              currentEntry.waiters -= 1;
              resolve(value);
            },
            (err: unknown) => {
              if (settled) return;
              settled = true;
              context.signal.removeEventListener('abort', onAbort);
              currentEntry.waiters -= 1;
              reject(err instanceof Error ? err : new Error(String(err)));
            },
          );
        },
      );
    },
  };
}
