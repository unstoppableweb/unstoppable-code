import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  CatalogPackageAnalysisBindCloudCopyParams,
  CatalogPackageAnalysisCloudCopyAudience,
  CatalogPackageAnalysisCloudCopySubject,
  CatalogPackageAnalysisConsentFacts,
  CatalogPackageAnalysisInspectParams,
  CatalogPackageAnalysisInspectResult,
  CatalogPackageAnalysisPrepareCommitParams,
  CatalogPackageAnalysisPrepareCommitResult,
  CatalogPackageAnalysisRegisterParams,
  CatalogPackageAnalysisRegisterResult,
  CatalogPackageAnalysisShareSource,
  CatalogPackageAnalysisSkillSubject,
  CatalogPackageAnalysisSummary,
  CatalogPackageManifestV1,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_MAX_FILE_BYTES,
  PIPELINE_PACKAGE_MAX_TOTAL_BYTES,
  capabilityPackageBindingFromKey,
  capabilityPackageBindingKey,
  type PipelinePackageBinding,
} from '@canopy/protocol/pipelines';
import {
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
} from '@canopy/protocol/skills';
import { CanopyOperationError } from '../../../runtime/errors';

/** Maximum number of live package analyses retained in memory at once. */
export const PACKAGE_ANALYSIS_REGISTRY_LIMIT = 8;

/**
 * Once `prepareCommit` returns `ready`, keep the analysis record readable for
 * at least this long so multi-blob uploads do not lose blobs mid-flight. It
 * covers the desktop's ten-minute package upload deadline with margin.
 */
export const PACKAGE_ANALYSIS_COMMIT_READ_GRACE_MS = 15 * 60 * 1000;

/**
 * Records inside their commit read grace do not count toward the ordinary
 * limit, but never more than this many records are retained in total.
 */
export const PACKAGE_ANALYSIS_REGISTRY_HARD_LIMIT =
  PACKAGE_ANALYSIS_REGISTRY_LIMIT * 2;

/**
 * Bounded, order-independent digest of one directory's sorted
 * `name\0type` entries. Producers send this instead of the raw listing so a
 * huge directory never makes a registration exceed protocol bounds.
 */
export function packageAnalysisDirectoryEntriesDigest(
  entries: readonly string[],
): { readonly entriesSha256: string; readonly entryCount: number } {
  const hash = createHash('sha256');
  const sorted = [...entries].sort();
  for (const entry of sorted) {
    hash.update(entry);
    hash.update('\n');
  }
  return { entriesSha256: hash.digest('hex'), entryCount: sorted.length };
}

function base64CharValue(code: number): number {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 71; // a-z
  if (code >= 48 && code <= 57) return code + 4; // 0-9
  if (code === 43) return 62; // +
  if (code === 47) return 63; // /
  return -1;
}

/**
 * Stack-safe O(n) RFC 4648 strict base64 validator. Avoids recursive regex
 * backtracking that throws `RangeError` on multi-megabyte payloads.
 */
export function isValidStrictBase64(value: string): boolean {
  const len = value.length;
  if (len === 0) return true;
  if (len % 4 !== 0) return false;
  let pad = 0;
  if (value.charCodeAt(len - 1) === 61) {
    pad = 1;
    if (value.charCodeAt(len - 2) === 61) {
      pad = 2;
    }
  }
  const dataEnd = len - pad;
  for (let i = 0; i < dataEnd; i += 1) {
    if (base64CharValue(value.charCodeAt(i)) < 0) {
      return false;
    }
  }
  // Enforce canonical zero trailing bits on padded base64 encodings.
  if (pad === 2) {
    return (base64CharValue(value.charCodeAt(len - 3)) & 0x0f) === 0;
  }
  if (pad === 1) {
    return (base64CharValue(value.charCodeAt(len - 2)) & 0x03) === 0;
  }
  return true;
}

interface StoredSourceStat {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

interface StoredSourceDirectory {
  readonly path: string;
  readonly entriesSha256: string;
  readonly entryCount: number;
  readonly missing?: true;
}

interface StoredSkillMeta {
  readonly sourceId: string;
  readonly skillName: string;
  readonly rawSkill: string;
  readonly cloudCopy?: true;
}

interface StoredRegistrationFields {
  readonly summary: CatalogPackageAnalysisSummary;
  readonly optionalBindings: readonly PipelinePackageBinding[];
  readonly publisherNoteSources?: Readonly<
    Record<
      string,
      { readonly direct: boolean; readonly resourceIds: readonly string[] }
    >
  >;
  readonly blobs: ReadonlyMap<string, Uint8Array>;
  readonly sourceStats: readonly StoredSourceStat[];
  readonly sourceDirectories: readonly StoredSourceDirectory[];
  readonly secretRefusal?: string;
  readonly shareSource?: CatalogPackageAnalysisShareSource;
  readonly shareBytes?: string;
  readonly cloudCopy?: CatalogPackageAnalysisCloudCopySubject;
  readonly skill?: StoredSkillMeta;
}

interface StoredPackageAnalysisRecord extends StoredRegistrationFields {
  readonly generation: number;
  cloudCopyAccountId?: string;
  cloudCopyAudience?: CatalogPackageAnalysisCloudCopyAudience;
  preparedUntilMs?: number;
}

export interface PackageAnalysisRegistryOptions {
  readonly now?: () => number;
  readonly limit?: number;
  readonly hardLimit?: number;
  readonly commitReadGraceMs?: number;
  readonly checkStaleness?: (input: {
    readonly sourceDirectories: readonly StoredSourceDirectory[];
    readonly sourceStats: readonly StoredSourceStat[];
  }) => Promise<boolean>;
}

export interface PackageAnalysisRegistry {
  register(
    params: CatalogPackageAnalysisRegisterParams,
  ): CatalogPackageAnalysisRegisterResult;
  cancel(analysisId: string): boolean;
  bindCloudCopy(params: CatalogPackageAnalysisBindCloudCopyParams): boolean;
  inspect(
    params: CatalogPackageAnalysisInspectParams,
  ): CatalogPackageAnalysisInspectResult;
  prepareCommit(
    params: CatalogPackageAnalysisPrepareCommitParams,
  ): Promise<CatalogPackageAnalysisPrepareCommitResult>;
  readBlob(analysisId: string, sha256: string): Uint8Array;
  size(): number;
}

function invalidRecordError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.catalog.packageAnalysis.invalidRecord',
    message,
    retry: { kind: 'never' },
  });
}

function cloudCopySubjectMatches(
  recorded: CatalogPackageAnalysisCloudCopySubject | undefined,
  expected: CatalogPackageAnalysisCloudCopySubject,
): boolean {
  return (
    recorded !== undefined &&
    recorded.kind === expected.kind &&
    recorded.marketplaceId === expected.marketplaceId &&
    recorded.pluginName === expected.pluginName
  );
}

function registrationFieldsEqual(
  existing: StoredRegistrationFields,
  candidate: StoredRegistrationFields,
): boolean {
  return (
    isDeepStrictEqual(existing.summary, candidate.summary) &&
    isDeepStrictEqual(existing.optionalBindings, candidate.optionalBindings) &&
    isDeepStrictEqual(
      existing.publisherNoteSources,
      candidate.publisherNoteSources,
    ) &&
    isDeepStrictEqual(existing.blobs, candidate.blobs) &&
    isDeepStrictEqual(existing.sourceStats, candidate.sourceStats) &&
    isDeepStrictEqual(
      existing.sourceDirectories,
      candidate.sourceDirectories,
    ) &&
    existing.secretRefusal === candidate.secretRefusal &&
    isDeepStrictEqual(existing.shareSource, candidate.shareSource) &&
    existing.shareBytes === candidate.shareBytes &&
    isDeepStrictEqual(existing.cloudCopy, candidate.cloudCopy) &&
    isDeepStrictEqual(existing.skill, candidate.skill)
  );
}

/**
 * Selects the manifest resources and bindings for the required closure plus
 * any caller-selected optional resources. Pure over protocol DTOs.
 */
export function selectPackageManifestForAnalysis(
  manifest: CatalogPackageManifestV1,
  selectedOptionalResourceIds: readonly string[],
  optionalBindings: readonly PipelinePackageBinding[] = [],
  publisherNoteSources?: Readonly<
    Record<
      string,
      { readonly direct: boolean; readonly resourceIds: readonly string[] }
    >
  >,
): CatalogPackageManifestV1 {
  const selectedOptional = new Set(selectedOptionalResourceIds);
  const included = new Set<string>();
  const pending = [
    ...manifest.bindings.flatMap((binding) => binding.resourceIds),
    ...selectedOptionalResourceIds,
  ];
  const resourcesById = new Map(
    manifest.resources.map((resource) => [resource.id, resource]),
  );
  const addClosure = (ids: readonly string[], target: Set<string>): void => {
    const closurePending = [...ids];
    while (closurePending.length > 0) {
      const id = closurePending.pop();
      if (!id || target.has(id)) continue;
      const resource = resourcesById.get(id);
      if (!resource) continue;
      target.add(id);
      closurePending.push(...resource.dependencyResourceIds);
    }
  };
  addClosure(pending, included);
  const bindings = new Map<string, Set<string>>();
  for (const binding of manifest.bindings) {
    bindings.set(
      capabilityPackageBindingKey(binding),
      new Set(binding.resourceIds.filter((id) => included.has(id))),
    );
  }
  for (const binding of optionalBindings) {
    const selectedRoots = binding.resourceIds.filter((id) =>
      selectedOptional.has(id),
    );
    if (selectedRoots.length === 0) continue;
    const selectedClosure = new Set<string>();
    addClosure(selectedRoots, selectedClosure);
    const key = capabilityPackageBindingKey(binding);
    const resourceIds = bindings.get(key) ?? new Set<string>();
    for (const id of Array.from(selectedClosure)) resourceIds.add(id);
    bindings.set(key, resourceIds);
  }
  const resources = manifest.resources.filter((resource) =>
    included.has(resource.id),
  );
  const publisherNotes = manifest.publisherNotes?.filter((note) => {
    const source = publisherNoteSources?.[note.id];
    return (
      source === undefined ||
      source.direct ||
      source.resourceIds.some((resourceId) => included.has(resourceId))
    );
  });
  return {
    ...manifest,
    resources,
    bindings: Array.from(bindings.entries()).map(([key, resourceIds]) =>
      capabilityPackageBindingFromKey(key, Array.from(resourceIds).sort()),
    ),
    totalFiles: resources.reduce(
      (sum, resource) =>
        sum +
        resource.trees.reduce(
          (treeSum, tree) => treeSum + tree.entries.length,
          0,
        ),
      0,
    ),
    totalBytes: resources.reduce(
      (sum, resource) =>
        sum +
        resource.trees.reduce(
          (treeSum, tree) =>
            treeSum +
            tree.entries.reduce((entrySum, entry) => entrySum + entry.size, 0),
          0,
        ),
      0,
    ),
    ...(publisherNotes && publisherNotes.length > 0
      ? { publisherNotes }
      : { publisherNotes: undefined }),
  };
}

/**
 * Computes deterministic consent facts for an analysis summary and selected
 * optional resources.
 */
export function consentFactsForSummary(
  summary: CatalogPackageAnalysisSummary,
  selectedOptionalResourceIds: readonly string[],
): CatalogPackageAnalysisConsentFacts {
  const manifest = summary.manifest
    ? selectPackageManifestForAnalysis(
        summary.manifest,
        selectedOptionalResourceIds,
      )
    : null;
  return {
    contentHash: summary.pipelineContentHash,
    ready: summary.state === 'ready' && summary.blockers.length === 0,
    files: (manifest?.resources ?? [])
      .flatMap((resource) =>
        resource.trees.flatMap((tree) =>
          tree.entries.map(
            (entry) =>
              `${resource.id}|${tree.provider}|${tree.rootName}/${entry.path}`,
          ),
        ),
      )
      .sort(),
    withheld: [
      ...(summary.withheldFiles ?? []).map(
        (file) => `${file.assetId}/${file.relativePath}`,
      ),
      ...(summary.withheldMemberFiles ?? []).map(
        (file) => `member:${file.rootName}/${file.relativePath}`,
      ),
    ].sort(),
  };
}

/**
 * Verifies whether any recorded source directory or file changed on disk since
 * the package was analyzed. Returns only a boolean; never surfaces filesystem
 * contents or OS errors over the protocol.
 */
export async function defaultCheckPackageAnalysisStaleness(input: {
  readonly sourceDirectories: readonly StoredSourceDirectory[];
  readonly sourceStats: readonly StoredSourceStat[];
}): Promise<boolean> {
  for (const directory of input.sourceDirectories) {
    if (directory.missing) {
      try {
        await fs.lstat(directory.path);
        return true;
      } catch {
        continue;
      }
    }
    try {
      const children = await fs.readdir(directory.path, {
        withFileTypes: true,
      });
      const digest = packageAnalysisDirectoryEntriesDigest(
        children.map((child) =>
          [
            child.name,
            child.isDirectory()
              ? 'directory'
              : child.isFile()
                ? 'file'
                : child.isSymbolicLink()
                  ? 'symlink'
                  : 'other',
          ].join('\0'),
        ),
      );
      if (
        digest.entryCount !== directory.entryCount ||
        digest.entriesSha256 !== directory.entriesSha256
      ) {
        return true;
      }
    } catch {
      return true;
    }
  }
  for (const source of input.sourceStats) {
    try {
      if (await sourceFileChanged(source)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Non-blocking open so a FIFO swapped in for a source never stalls open(). */
const SOURCE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  ('O_NONBLOCK' in fsConstants ? fsConstants.O_NONBLOCK : 0);

/**
 * Verifies and hashes one source through a single open handle, so the
 * regular-file, size and mtime checks apply to the exact bytes read, and the
 * read itself never exceeds the recorded size (plus one byte to detect growth).
 */
async function sourceFileChanged(source: StoredSourceStat): Promise<boolean> {
  if (source.size > PIPELINE_PACKAGE_MAX_FILE_BYTES) return true;
  const handle = await fs.open(source.path, SOURCE_OPEN_FLAGS);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size !== source.size ||
      stat.mtimeMs !== source.mtimeMs
    ) {
      return true;
    }
    const buffer = Buffer.alloc(source.size + 1);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.byteLength - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== source.size) return true;
    const sha256 = createHash('sha256')
      .update(buffer.subarray(0, offset))
      .digest('hex');
    return sha256 !== source.sha256;
  } finally {
    await handle.close();
  }
}

function assertAbsolutePath(filePath: string, label: string): void {
  if (!path.isAbsolute(filePath)) {
    throw invalidRecordError(`${label} must be an absolute path.`);
  }
}

function decodeAndVerifyBlobs(
  entries: CatalogPackageAnalysisRegisterParams['blobs'],
): Map<string, Uint8Array> {
  const blobs = new Map<string, Uint8Array>();
  let totalBytes = 0;
  for (const entry of entries) {
    if (blobs.has(entry.sha256)) {
      throw invalidRecordError(`Duplicate blob digest: ${entry.sha256}`);
    }
    if (!isValidStrictBase64(entry.dataBase64)) {
      throw invalidRecordError(`Blob ${entry.sha256} is not valid base64.`);
    }
    const bytes = new Uint8Array(Buffer.from(entry.dataBase64, 'base64'));
    if (bytes.byteLength > PIPELINE_PACKAGE_MAX_FILE_BYTES) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.catalog.packageAnalysis.sizeLimitExceeded',
        message: `Blob ${entry.sha256} exceeds the per-file size limit.`,
        retry: { kind: 'never' },
      });
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > PIPELINE_PACKAGE_MAX_TOTAL_BYTES) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.catalog.packageAnalysis.sizeLimitExceeded',
        message: 'Analyzed package blobs exceed the total size limit.',
        retry: { kind: 'never' },
      });
    }
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== entry.sha256) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.catalog.packageAnalysis.blobHashMismatch',
        message: `Blob digest mismatch for ${entry.sha256}.`,
        retry: { kind: 'never' },
      });
    }
    blobs.set(entry.sha256, bytes);
  }
  return blobs;
}

/**
 * Creates the sole-owner in-memory registry for capability and pipeline package
 * analyses (CAN-9911).
 */
export function createPackageAnalysisRegistry(
  options: PackageAnalysisRegistryOptions = {},
): PackageAnalysisRegistry {
  const now = options.now ?? ((): number => Date.now());
  const limit = options.limit ?? PACKAGE_ANALYSIS_REGISTRY_LIMIT;
  const hardLimit = Math.max(
    limit,
    options.hardLimit ?? PACKAGE_ANALYSIS_REGISTRY_HARD_LIMIT,
  );
  const commitReadGraceMs =
    options.commitReadGraceMs ?? PACKAGE_ANALYSIS_COMMIT_READ_GRACE_MS;
  const checkStaleness =
    options.checkStaleness ?? defaultCheckPackageAnalysisStaleness;
  const records = new Map<string, StoredPackageAnalysisRecord>();
  let nextGeneration = 1;

  const effectiveExpiresAtMs = (record: StoredPackageAnalysisRecord): number =>
    Math.max(Date.parse(record.summary.expiresAt), record.preparedUntilMs ?? 0);

  /**
   * `admitted` is a record registered in this same call: it is never evicted,
   * so a successful registration is always inspectable afterwards.
   */
  const prune = (admitted?: string): void => {
    const current = now();
    for (const [id, record] of Array.from(records.entries())) {
      if (effectiveExpiresAtMs(record) <= current) {
        records.delete(id);
      }
    }
    // Evict the oldest records outside their commit read grace first, so a
    // prepared upload keeps its blobs while new reviews arrive.
    // The ordinary limit counts only records outside their commit read grace,
    // so prepared uploads never crowd out new reviews (or get evicted by them).
    const unprepared = Array.from(records.entries())
      .filter(([, record]) => (record.preparedUntilMs ?? 0) <= current)
      .map(([id]) => id);
    let excess = unprepared.length - limit;
    for (const id of unprepared) {
      if (excess <= 0) break;
      if (id === admitted) continue;
      records.delete(id);
      excess -= 1;
    }
    // Prepared records fill the headroom up to the hard cap; past it the
    // oldest go, never the record just admitted.
    for (const id of Array.from(records.keys())) {
      if (records.size <= hardLimit) break;
      if (id === admitted) continue;
      records.delete(id);
    }
  };

  const getLive = (
    analysisId: string,
  ): StoredPackageAnalysisRecord | undefined => {
    prune();
    const record = records.get(analysisId);
    if (!record || effectiveExpiresAtMs(record) <= now()) {
      records.delete(analysisId);
      return undefined;
    }
    return record;
  };

  return {
    register(
      params: CatalogPackageAnalysisRegisterParams,
    ): CatalogPackageAnalysisRegisterResult {
      prune();
      const expiresAtMs = Date.parse(params.summary.expiresAt);
      if (!Number.isFinite(expiresAtMs)) {
        throw invalidRecordError('Analysis expiresAt timestamp is invalid.');
      }
      for (const source of params.sourceStats) {
        assertAbsolutePath(source.path, 'sourceStats.path');
      }
      for (const directory of params.sourceDirectories) {
        assertAbsolutePath(directory.path, 'sourceDirectories.path');
      }
      const blobs = decodeAndVerifyBlobs(params.blobs);
      const candidate: StoredRegistrationFields = {
        summary: params.summary,
        optionalBindings: params.optionalBindings,
        ...(params.publisherNoteSources !== undefined
          ? { publisherNoteSources: params.publisherNoteSources }
          : {}),
        blobs,
        sourceStats: params.sourceStats,
        sourceDirectories: params.sourceDirectories,
        ...(params.secretRefusal !== undefined
          ? { secretRefusal: params.secretRefusal }
          : {}),
        ...(params.shareSource !== undefined
          ? { shareSource: params.shareSource }
          : {}),
        ...(params.shareBytes !== undefined
          ? { shareBytes: params.shareBytes }
          : {}),
        ...(params.cloudCopy !== undefined
          ? { cloudCopy: params.cloudCopy }
          : {}),
        ...(params.skill !== undefined ? { skill: params.skill } : {}),
      };
      const existing = records.get(params.summary.analysisId);
      if (existing !== undefined && effectiveExpiresAtMs(existing) > now()) {
        // Idempotent registration retries keep the existing generation and any
        // already-recorded cloud-copy consent binding intact.
        if (registrationFieldsEqual(existing, candidate)) {
          return {
            analysisId: existing.summary.analysisId,
            expiresAt: existing.summary.expiresAt,
          };
        }
        throw new CanopyOperationError({
          kind: 'conflict',
          code: 'core.catalog.packageAnalysis.conflict',
          message:
            'A different live package analysis is already registered under this analysisId.',
          retry: { kind: 'never' },
        });
      }
      const generation = nextGeneration;
      nextGeneration += 1;
      records.set(params.summary.analysisId, {
        ...candidate,
        generation,
      });
      prune(params.summary.analysisId);
      return {
        analysisId: params.summary.analysisId,
        expiresAt: params.summary.expiresAt,
      };
    },

    cancel(analysisId: string): boolean {
      prune();
      return records.delete(analysisId);
    },

    bindCloudCopy(params: CatalogPackageAnalysisBindCloudCopyParams): boolean {
      const record = getLive(params.analysisId);
      if (!record || (!record.cloudCopy && record.skill?.cloudCopy !== true)) {
        return false;
      }
      // Once bound, an identical retry is idempotent while any change to either
      // the consented account or audience is refused.
      if (
        record.cloudCopyAccountId !== undefined ||
        record.cloudCopyAudience !== undefined
      ) {
        return (
          record.cloudCopyAccountId === params.accountId &&
          record.cloudCopyAudience === params.audience
        );
      }
      record.cloudCopyAccountId = params.accountId;
      record.cloudCopyAudience = params.audience;
      return true;
    },

    inspect(
      params: CatalogPackageAnalysisInspectParams,
    ): CatalogPackageAnalysisInspectResult {
      const record = getLive(params.analysisId);
      if (!record) return { found: false };
      const baseFacts = consentFactsForSummary(
        record.summary,
        params.selectedOptionalResourceIds ?? [],
      );
      const consentFacts: CatalogPackageAnalysisConsentFacts =
        record.secretRefusal === undefined
          ? baseFacts
          : { ...baseFacts, secretRefusal: record.secretRefusal };
      const skillSubject: CatalogPackageAnalysisSkillSubject | null =
        record.skill
          ? {
              sourceId: record.skill.sourceId,
              skillName: record.skill.skillName,
              contentHash: record.summary.pipelineContentHash,
              cloudCopy: record.skill.cloudCopy === true,
              accountId: record.cloudCopyAccountId ?? null,
              audience: record.cloudCopyAudience ?? null,
            }
          : null;
      return {
        found: true,
        consentFacts,
        resources: record.summary.manifest?.resources ?? [],
        skillSubject,
        optionalBindings: [...record.optionalBindings],
        ...(record.publisherNoteSources !== undefined
          ? {
              publisherNoteSources: Object.fromEntries(
                Object.entries(record.publisherNoteSources).map(([k, v]) => [
                  k,
                  { direct: v.direct, resourceIds: [...v.resourceIds] },
                ]),
              ),
            }
          : {}),
        ...(record.shareSource !== undefined
          ? { shareSource: record.shareSource }
          : {}),
        ...(record.shareBytes !== undefined ? { hasShareBytes: true } : {}),
      };
    },

    async prepareCommit(
      params: CatalogPackageAnalysisPrepareCommitParams,
    ): Promise<CatalogPackageAnalysisPrepareCommitResult> {
      const record = getLive(params.analysisId);
      if (!record) return { status: 'missing' };
      const isPluginCloudCopy = record.cloudCopy !== undefined;
      const isSkillCloudCopy = record.skill?.cloudCopy === true;
      if (isPluginCloudCopy) {
        if (
          params.cloudCopyOf === undefined ||
          !cloudCopySubjectMatches(record.cloudCopy, params.cloudCopyOf) ||
          record.cloudCopyAccountId === undefined ||
          params.cloudCopyAccountId !== record.cloudCopyAccountId ||
          record.cloudCopyAudience === undefined ||
          params.cloudCopyAudience !== record.cloudCopyAudience
        ) {
          return { status: 'cloud_copy_mismatch' };
        }
      } else if (isSkillCloudCopy) {
        if (
          params.cloudCopyOf !== undefined ||
          record.cloudCopyAccountId === undefined ||
          params.cloudCopyAccountId !== record.cloudCopyAccountId ||
          record.cloudCopyAudience === undefined ||
          params.cloudCopyAudience !== record.cloudCopyAudience
        ) {
          return { status: 'cloud_copy_mismatch' };
        }
      } else if (
        params.cloudCopyOf !== undefined ||
        params.cloudCopyAccountId !== undefined ||
        params.cloudCopyAudience !== undefined
      ) {
        return { status: 'cloud_copy_mismatch' };
      }
      if (params.expectedShareSource !== undefined) {
        if (
          record.shareSource === undefined ||
          !isDeepStrictEqual(params.expectedShareSource, record.shareSource) ||
          record.shareBytes === undefined
        ) {
          return { status: 'share_source_mismatch' };
        }
      }
      // Load-bearing even when blocked analyses retain a partial manifest.
      if (record.summary.state !== 'ready' || !record.summary.manifest) {
        return {
          status: 'blocked',
          ...(record.secretRefusal !== undefined
            ? { secretRefusal: record.secretRefusal }
            : {}),
        };
      }
      const expectedGeneration = record.generation;
      const stale = await checkStaleness({
        sourceDirectories: record.sourceDirectories,
        sourceStats: record.sourceStats,
      });
      // Re-verify the exact generation is still live; never delete a newer
      // replacement record registered while staleness ran.
      const current = records.get(params.analysisId);
      if (current === undefined || current.generation !== expectedGeneration) {
        return { status: 'missing' };
      }
      if (stale) {
        records.delete(params.analysisId);
        return { status: 'stale' };
      }
      if (effectiveExpiresAtMs(current) <= now()) {
        records.delete(params.analysisId);
        return { status: 'missing' };
      }
      if (params.checkSkillSecret && current.skill !== undefined) {
        const finding = scanSharedSkillForSecrets({
          skillName: current.skill.skillName,
          files: [{ path: 'SKILL.md', text: current.skill.rawSkill }],
        });
        if (finding !== null) {
          return {
            status: 'skill_secret_detected',
            message: sharedSkillSecretMessage(finding),
          };
        }
      }
      if (!current.summary.manifest) {
        return { status: 'blocked' };
      }
      // Keep the prepared record readable across its multi-blob upload window
      // and move it to the newest slot so concurrent analyses evict older ones.
      current.preparedUntilMs = Math.max(
        current.preparedUntilMs ?? 0,
        now() + commitReadGraceMs,
      );
      records.delete(params.analysisId);
      records.set(params.analysisId, current);
      const manifest = selectPackageManifestForAnalysis(
        current.summary.manifest,
        params.selectedOptionalResourceIds,
        current.optionalBindings,
        current.publisherNoteSources,
      );
      return {
        status: 'ready',
        manifest,
        ...(params.expectedShareSource !== undefined &&
        current.shareBytes !== undefined
          ? { shareBytes: current.shareBytes }
          : {}),
      };
    },

    readBlob(analysisId: string, sha256: string): Uint8Array {
      const record = getLive(analysisId);
      if (!record) {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.catalog.packageAnalysis.notFound',
          message: 'Package analysis expired or does not exist.',
          retry: { kind: 'never' },
        });
      }
      const bytes = record.blobs.get(sha256);
      if (!bytes) {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.catalog.packageAnalysis.blobNotFound',
          message: `Analyzed package blob ${sha256} is missing.`,
          retry: { kind: 'never' },
        });
      }
      return bytes;
    },

    size(): number {
      prune();
      return records.size;
    },
  };
}
