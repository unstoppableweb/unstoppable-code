import { createHash } from 'node:crypto';
import type {
  CanopyJsonValue,
  CatalogPackageAnalysisCommitParams,
  CatalogPackageAnalysisCommitResult,
  CatalogPackageManifestV1,
  CoreCatalogPackageAnalysisErrorCode,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_MAX_FILES,
  PIPELINE_PACKAGE_MAX_MANIFEST_BYTES,
  PIPELINE_PACKAGE_VERSION_HEADER,
  canonicalizePipelinePackageManifest,
} from '@canopy/protocol/pipelines';
import {
  packagedSkillSecretMessage,
  scanSharedSkillForSecrets,
} from '@canopy/protocol/skills';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import type { CloudAccountAuthority } from '../../cloud-account/authority';
import { applyCloudAccountHeader } from '../../cloud-account/authorization';
import { assertExpectedCloudAccount } from '../../cloud-account/expected-account';
import { hasCloudAccountCredential } from '../../cloud-account/record';
import { echoes, echoesDecoded } from '../../cloud-account/request-port';
import type { PackageAnalysisRegistry } from './registry';

/**
 * Daemon-side capability package upload commit engine (CAN-9911).
 *
 * Runs inside `core-daemon` over the sole-owner `PackageAnalysisRegistry` and
 * the daemon's own `CloudAccountAuthority`:
 * 1. Verifies the live analysis record in-process (`registry.prepareCommit`),
 *    refusing missing, expired, cloud-copy-mismatched, blocked, stale, or
 *    secret-holding records BEFORE reading Cloud credentials or sending any
 *    HTTP request.
 * 2. Scans every custom skill's `SKILL.md` in the selected manifest via
 *    `scanSharedSkillForSecrets` + `packagedSkillSecretMessage` (CAN-7226)
 *    before any upload request.
 * 3. Pins one `CloudAccountAuthority` credential snapshot under a
 *    `beginProbe()` fence, enforces `_meta.expectedCloudAccountId`, verifies
 *    any `requiredCapability` against `/.well-known/<wellKnownNamespace>`, and
 *    executes prepare -> bounded-concurrency blob PUTs (reading verified blobs
 *    directly from `registry.readBlob`, never over the socket) -> commit with
 *    426 version negotiation, transient retry/backoff, overall deadline,
 *    validated-401 credential eviction, and credential-echo defense.
 */

const PACKAGE_API_PREFIX = '/api/v1';
const CUSTOM_SKILL_SOURCE_ID = 'custom:app';
const PACKAGE_REQUEST_TIMEOUT_MS = 30_000;
const PREPARE_ATTEMPTS = 2;
const BLOB_RETRY_ATTEMPTS = 3;
const COMMIT_ATTEMPTS = 2;
const UPLOAD_CONCURRENCY = 4;
const RETRY_AFTER_CAP_MS = 5_000;
const PACKAGE_DEADLINE_BASE_MS = 120_000;
const PACKAGE_DEADLINE_PER_BLOB_MS = 10_000;
const PACKAGE_DEADLINE_MAX_MS = 10 * 60_000;
const PACKAGE_DEADLINE_MESSAGE =
  "Couldn't upload the included files in time. Check your connection and try again.";
const MAX_JSON_SUCCESS_BYTES = 1024 * 1024;
/**
 * The hosted commit receipt carries the package summary derived from the
 * manifest (executable file paths per resource), so it is bounded by the
 * manifest limit rather than by the generic 1 MiB JSON cap.
 */
const MAX_COMMIT_RECEIPT_BYTES = PIPELINE_PACKAGE_MAX_MANIFEST_BYTES;
/** Re-admissions when the account changes between admission and `fetch`. */
const MAX_SEND_READMISSIONS = 3;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_MISSING_BLOBS = PIPELINE_PACKAGE_MAX_FILES + 64;

const SAFE_UPLOAD_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const BOUNDED_TOKEN_PATTERN = /^[\w.:-]{1,128}$/;

type CommitStage = 'prepare' | 'upload' | 'commit';

export type PackageAnalysisCloudAuthority = Pick<
  CloudAccountAuthority,
  | 'beginProbe'
  | 'isCredentialRefused'
  | 'isProbeSuperseded'
  | 'onAccountChanged'
  | 'read'
  | 'recordCredentialRejected'
>;

export interface PackageAnalysisCommitCloudPort {
  readonly authority: PackageAnalysisCloudAuthority;
  readonly baseUrl: string;
  readonly wellKnownNamespace: string;
  readonly fetch?: typeof globalThis.fetch;
  /** Optional pre-known capabilities (e.g. test seam); skips well-known fetch when matched. */
  readonly knownCapabilities?: readonly string[];
}

export interface PackageAnalysisCommitOptions {
  readonly cloud?: PackageAnalysisCommitCloudPort;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface HttpFailureMeta {
  readonly stage: CommitStage;
  readonly writeSent: boolean;
  readonly httpStatus?: number;
  readonly serverCode?: string;
  readonly serverReason?: string;
  readonly serverOrganizationId?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly validatedServerError?: boolean;
  readonly requiredPackageVersion?: number;
  readonly clientCode?:
    | 'cloud-not-configured'
    | 'missing-api-key'
    | 'network-error'
    | 'http-error'
    | 'invalid-response'
    | 'unsupported-capability';
  readonly deadlineExceeded?: boolean;
}

class PackageUploadHttpError extends Error {
  constructor(
    message: string,
    readonly meta: HttpFailureMeta,
  ) {
    super(message);
    this.name = 'PackageUploadHttpError';
  }
}

function opError(
  kind:
    | 'invalid_argument'
    | 'unauthenticated'
    | 'permission_denied'
    | 'not_found'
    | 'failed_precondition'
    | 'unavailable'
    | 'capability_unavailable'
    | 'deadline_exceeded'
    | 'cancelled'
    | 'internal',
  code: CoreCatalogPackageAnalysisErrorCode,
  message: string,
  details?: Readonly<Record<string, CanopyJsonValue>>,
  retryKind: 'never' | 'same_request' = 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    ...(details !== undefined ? { details } : {}),
    retry: { kind: retryKind },
  });
}

function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new Error('Aborted');
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeManifestDigest(manifest: CatalogPackageManifestV1): string {
  const digest = createHash('sha256')
    .update(canonicalizePipelinePackageManifest(manifest))
    .digest('base64url');
  return `pp:v1:${digest}`;
}

function boundedToken(value: unknown): string | undefined {
  return typeof value === 'string' && BOUNDED_TOKEN_PATTERN.test(value)
    ? value
    : undefined;
}

function parseRetryAfterMs(
  header: string | null,
  nowMs: number,
): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return RETRY_AFTER_CAP_MS;
    const ms = seconds * 1_000;
    return Number.isFinite(ms)
      ? Math.min(Math.max(0, ms), RETRY_AFTER_CAP_MS)
      : RETRY_AFTER_CAP_MS;
  }
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  const delta = Math.max(0, at - nowMs);
  return Number.isFinite(delta)
    ? Math.min(delta, RETRY_AFTER_CAP_MS)
    : RETRY_AFTER_CAP_MS;
}

function rawRequestId(response: Response): string | undefined {
  return (
    response.headers.get('x-request-id') ??
    response.headers.get('request-id') ??
    undefined
  );
}

function boundedRequestId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed.slice(0, MAX_REQUEST_ID_LENGTH) : undefined;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false };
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
        return { text: '', truncated: true };
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated: false };
}

async function readBoundedTextOrThrow(
  response: Response,
  maxBytes: number,
  stage: CommitStage,
  writeSent: boolean,
  signal: AbortSignal,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  try {
    return await readBoundedText(response, maxBytes);
  } catch {
    if (signal.aborted) {
      throw opError(
        'cancelled',
        'core.catalog.packageAnalysis.cloudUploadFailed',
        'Package upload was cancelled.',
        { stage, writeSent },
      );
    }
    throw new PackageUploadHttpError('Failed to read Cloud response.', {
      stage,
      writeSent,
      clientCode: 'network-error',
    });
  }
}

function parseCloudErrorBody(
  body: unknown,
  status: number,
): {
  readonly message: string;
  readonly validatedServerError: boolean;
  readonly serverCode?: string;
  readonly serverReason?: string;
  readonly serverOrganizationId?: string;
  readonly requiredPackageVersion?: number;
} {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return {
      message: `Cloud request failed with status ${status}.`,
      validatedServerError: false,
    };
  }
  const record: Record<string, unknown> = { ...body };
  let message: string | undefined;
  let serverCode = boundedToken(record['code']);
  let serverReason = boundedToken(record['reason']);
  let serverOrganizationId = boundedToken(record['organizationId']);
  let requiredPackageVersion =
    typeof record['requiredPackageVersion'] === 'number' &&
    Number.isInteger(record['requiredPackageVersion']) &&
    record['requiredPackageVersion'] > 0
      ? record['requiredPackageVersion']
      : undefined;

  const rawError = record['error'];
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    message = rawError.trim().slice(0, 1_024);
  } else if (
    typeof rawError === 'object' &&
    rawError !== null &&
    !Array.isArray(rawError)
  ) {
    const nested: Record<string, unknown> = { ...rawError };
    if (
      typeof nested['message'] === 'string' &&
      nested['message'].trim().length > 0
    ) {
      message = nested['message'].trim().slice(0, 1_024);
    }
    serverCode ??= boundedToken(nested['code']);
    serverReason ??= boundedToken(nested['reason']);
    serverOrganizationId ??= boundedToken(nested['organizationId']);
    if (
      requiredPackageVersion === undefined &&
      typeof nested['requiredPackageVersion'] === 'number' &&
      Number.isInteger(nested['requiredPackageVersion']) &&
      nested['requiredPackageVersion'] > 0
    ) {
      requiredPackageVersion = nested['requiredPackageVersion'];
    }
  }
  const validatedServerError = message !== undefined;
  return {
    message: message ?? `Cloud request failed with status ${status}.`,
    validatedServerError,
    ...(serverCode !== undefined ? { serverCode } : {}),
    ...(serverReason !== undefined ? { serverReason } : {}),
    ...(serverOrganizationId !== undefined ? { serverOrganizationId } : {}),
    ...(requiredPackageVersion !== undefined ? { requiredPackageVersion } : {}),
  };
}

function isSafeUploadId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_UPLOAD_ID_PATTERN.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}

function manifestBlobDigests(manifest: CatalogPackageManifestV1): Set<string> {
  const digests = new Set<string>();
  for (const resource of manifest.resources) {
    for (const tree of resource.trees) {
      for (const entry of tree.entries) {
        digests.add(entry.sha256);
      }
    }
  }
  return digests;
}

/**
 * CAN-7226: scan every custom skill's SKILL.md as the package would upload it
 * before any upload request starts.
 */
function assertCustomSkillsHoldNoSecret(
  manifest: CatalogPackageManifestV1,
  readBlob: (sha256: string) => Uint8Array,
): void {
  const checked = new Set<string>();
  const decoder = new TextDecoder();
  for (const resource of manifest.resources) {
    const ref = resource.installedItemRef;
    if (
      resource.kind !== 'standalone_skill' ||
      ref?.kind !== 'skill' ||
      ref.sourceId !== CUSTOM_SKILL_SOURCE_ID
    ) {
      continue;
    }
    let carriesSkillFile = false;
    for (const tree of resource.trees) {
      for (const entry of tree.entries) {
        if (entry.path.toLowerCase() !== 'skill.md') continue;
        carriesSkillFile = true;
        const key = `${ref.skillName}\u0000${entry.sha256}`;
        if (checked.has(key)) continue;
        checked.add(key);
        const bytes = readBlob(entry.sha256);
        const finding = scanSharedSkillForSecrets({
          skillName: ref.skillName,
          files: [{ path: 'SKILL.md', text: decoder.decode(bytes) }],
        });
        if (finding !== null) {
          throw opError(
            'failed_precondition',
            'core.catalog.packageAnalysis.secretDetected',
            packagedSkillSecretMessage(finding),
            { stage: 'prepare', writeSent: false },
          );
        }
      }
    }
    if (!carriesSkillFile) {
      const finding = scanSharedSkillForSecrets({
        skillName: ref.skillName,
        files: [{ path: 'SKILL.md', text: '' }],
      });
      if (finding !== null) {
        throw opError(
          'failed_precondition',
          'core.catalog.packageAnalysis.secretDetected',
          packagedSkillSecretMessage(finding),
          { stage: 'prepare', writeSent: false },
        );
      }
    }
  }
}

function isRetryableHttpError(
  error: unknown,
  allowAmbiguousNetwork: boolean,
): boolean {
  if (!(error instanceof PackageUploadHttpError)) return false;
  const { clientCode, httpStatus } = error.meta;
  if (allowAmbiguousNetwork) {
    if (clientCode === 'network-error') return true;
    if (
      clientCode === 'http-error' &&
      httpStatus !== undefined &&
      (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500)
    ) {
      return true;
    }
    return false;
  }
  // Prepare creates a fresh staging record on Cloud; only retry explicit
  // throttling / service-unavailable responses, never ambiguous network drops.
  return (
    clientCode === 'http-error' && (httpStatus === 429 || httpStatus === 503)
  );
}

function legacyPackageVersionRequired(error: unknown): number | null {
  if (!(error instanceof PackageUploadHttpError)) return null;
  const { clientCode, httpStatus, serverCode, requiredPackageVersion } =
    error.meta;
  if (
    clientCode !== 'http-error' ||
    httpStatus !== 426 ||
    serverCode !== 'pipeline_package_client_upgrade_required'
  ) {
    return null;
  }
  return requiredPackageVersion !== undefined &&
    Number.isInteger(requiredPackageVersion) &&
    requiredPackageVersion >= 1 &&
    requiredPackageVersion < PIPELINE_PACKAGE_CLIENT_VERSION
    ? requiredPackageVersion
    : null;
}

function packageDeadline(missingBlobCount: number, startedAt: number): number {
  return (
    startedAt +
    Math.min(
      PACKAGE_DEADLINE_BASE_MS +
        PACKAGE_DEADLINE_PER_BLOB_MS * missingBlobCount,
      PACKAGE_DEADLINE_MAX_MS,
    )
  );
}

function retryDelayMs(error: unknown, attempt: number): number {
  if (
    error instanceof PackageUploadHttpError &&
    error.meta.retryAfterMs !== undefined
  ) {
    return Math.min(error.meta.retryAfterMs, RETRY_AFTER_CAP_MS);
  }
  return 100 * 2 ** (attempt - 1) + Math.floor(Math.random() * 75);
}

async function runBounded<T>(
  values: readonly T[],
  parentSignal: AbortSignal,
  worker: (value: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const batchAbort = new AbortController();
  const signal = AbortSignal.any([parentSignal, batchAbort.signal]);
  let next = 0;
  let firstError: unknown;
  let failed = false;
  await Promise.all(
    Array.from(
      { length: Math.min(UPLOAD_CONCURRENCY, values.length) },
      async () => {
        while (!failed && !signal.aborted && next < values.length) {
          const index = next;
          next += 1;
          const value = values[index];
          if (value === undefined) continue;
          try {
            await worker(value, signal);
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
              batchAbort.abort(error);
            }
          }
        }
      },
    ),
  );
  if (failed) throw firstError;
}

function toOperationError(
  error: PackageUploadHttpError,
  writeSent: boolean,
): CanopyOperationError {
  const meta: HttpFailureMeta = {
    ...error.meta,
    writeSent: error.meta.writeSent || writeSent,
  };
  const details: Record<string, CanopyJsonValue> = {
    stage: meta.stage,
    writeSent: meta.writeSent,
    ...(meta.clientCode !== undefined ? { clientCode: meta.clientCode } : {}),
    ...(meta.httpStatus !== undefined ? { httpStatus: meta.httpStatus } : {}),
    ...(meta.serverCode !== undefined ? { serverCode: meta.serverCode } : {}),
    ...(meta.serverReason !== undefined
      ? { serverReason: meta.serverReason }
      : {}),
    ...(meta.serverOrganizationId !== undefined
      ? { serverOrganizationId: meta.serverOrganizationId }
      : {}),
    ...(meta.requestId !== undefined ? { requestId: meta.requestId } : {}),
    ...(meta.retryAfterMs !== undefined
      ? { retryAfterMs: meta.retryAfterMs }
      : {}),
    ...(meta.validatedServerError === true
      ? { validatedServerError: true }
      : {}),
    ...(meta.requiredPackageVersion !== undefined
      ? { requiredPackageVersion: meta.requiredPackageVersion }
      : {}),
    ...(meta.deadlineExceeded === true ? { deadlineExceeded: true } : {}),
  };
  if (meta.clientCode === 'unsupported-capability') {
    return opError(
      'capability_unavailable',
      'core.catalog.packageAnalysis.cloudCapabilityUnavailable',
      error.message,
      details,
    );
  }
  if (
    meta.clientCode === 'missing-api-key' ||
    meta.clientCode === 'cloud-not-configured' ||
    (meta.httpStatus === 401 && meta.validatedServerError === true)
  ) {
    return opError(
      'unauthenticated',
      'core.catalog.packageAnalysis.cloudUnauthenticated',
      error.message,
      details,
    );
  }
  if (meta.deadlineExceeded) {
    return opError(
      'deadline_exceeded',
      'core.catalog.packageAnalysis.cloudUploadFailed',
      error.message,
      details,
    );
  }
  return opError(
    'unavailable',
    'core.catalog.packageAnalysis.cloudUploadFailed',
    error.message,
    details,
  );
}

/**
 * Commit a live analyzed capability package inside `core-daemon` (CAN-9911).
 */
export async function commitPackageAnalysis(
  registry: PackageAnalysisRegistry,
  params: CatalogPackageAnalysisCommitParams,
  context: CanopyHandlerContext,
  options: PackageAnalysisCommitOptions = {},
): Promise<CatalogPackageAnalysisCommitResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  // Step 1: Verify the live analysis in-process before touching Cloud custody
  // or network. Generic commit passes no cloud-copy subject/account so a
  // cloud-copy review can never be committed through this path.
  const prepared = await registry.prepareCommit({
    analysisId: params.analysisId,
    selectedOptionalResourceIds: [
      ...(params.selectedOptionalResourceIds ?? []),
    ],
    checkSkillSecret: true,
  });
  switch (prepared.status) {
    case 'missing':
      throw opError(
        'not_found',
        'core.catalog.packageAnalysis.missing',
        'Dependency analysis expired. Run the analysis again.',
        { stage: 'prepare', writeSent: false },
      );
    case 'cloud_copy_mismatch':
      throw opError(
        'failed_precondition',
        'core.catalog.packageAnalysis.cloudCopyMismatch',
        'This review was not made for adding this item to the cloud. Review it again.',
        { stage: 'prepare', writeSent: false },
      );
    case 'share_source_mismatch':
      throw opError(
        'failed_precondition',
        'core.catalog.packageAnalysis.blocked',
        'Package analysis provenance does not match.',
        { stage: 'prepare', writeSent: false },
      );
    case 'blocked':
      throw opError(
        'failed_precondition',
        'core.catalog.packageAnalysis.blocked',
        prepared.secretRefusal ??
          'Dependencies are not ready to package. Resolve the listed problems first.',
        {
          stage: 'prepare',
          writeSent: false,
          ...(prepared.secretRefusal !== undefined
            ? { secretRefusal: prepared.secretRefusal }
            : {}),
        },
      );
    case 'stale':
      throw opError(
        'failed_precondition',
        'core.catalog.packageAnalysis.stale',
        'Dependency files changed since analysis. Review the updated dependency list before sharing.',
        { stage: 'prepare', writeSent: false },
      );
    case 'skill_secret_detected':
      throw opError(
        'failed_precondition',
        'core.catalog.packageAnalysis.secretDetected',
        prepared.message,
        { stage: 'prepare', writeSent: false },
      );
    case 'ready':
      break;
  }

  const manifest = prepared.manifest;
  const readVerifiedBlob = (sha256: string): Uint8Array => {
    let bytes: Uint8Array;
    try {
      bytes = registry.readBlob(params.analysisId, sha256);
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        (error.payload.code === 'core.catalog.packageAnalysis.notFound' ||
          error.payload.code === 'core.catalog.packageAnalysis.blobNotFound')
      ) {
        throw opError(
          'not_found',
          'core.catalog.packageAnalysis.missing',
          'Dependency analysis expired. Run the analysis again.',
          { stage: 'upload', writeSent: true },
        );
      }
      throw error;
    }
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== sha256) {
      throw opError(
        'internal',
        'core.catalog.packageAnalysis.blobHashMismatch',
        `Analyzed package blob ${sha256} failed digest verification.`,
        { stage: 'upload', writeSent: true },
      );
    }
    return bytes;
  };

  // Step 2 (CAN-7226): check every custom skill's SKILL.md before any Cloud
  // credential read or HTTP upload request.
  assertCustomSkillsHoldNoSecret(manifest, (sha256) => {
    try {
      return registry.readBlob(params.analysisId, sha256);
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        (error.payload.code === 'core.catalog.packageAnalysis.notFound' ||
          error.payload.code === 'core.catalog.packageAnalysis.blobNotFound')
      ) {
        throw opError(
          'not_found',
          'core.catalog.packageAnalysis.missing',
          'Dependency analysis expired. Run the analysis again.',
          { stage: 'prepare', writeSent: false },
        );
      }
      throw error;
    }
  });

  // Step 3: Require explicit caller account binding (_meta.expectedCloudAccountId)
  // before touching Cloud custody or sending any network request.
  const expectedCloudAccountId =
    context.metadata?.expectedCloudAccountId?.trim();
  if (!expectedCloudAccountId) {
    throw opError(
      'failed_precondition',
      'core.catalog.packageAnalysis.cloudAccountMismatch',
      'Cloud account binding is required to commit a capability package.',
      { stage: 'prepare', writeSent: false },
    );
  }

  // Step 4: Admit Cloud account custody, pinned to one credential generation
  // and account ID for the whole commit, and re-verified before every send.
  const cloud = options.cloud;
  if (!cloud) {
    throw opError(
      'capability_unavailable',
      'core.catalog.packageAnalysis.cloudCapabilityUnavailable',
      'Cloud is not configured for capability packages.',
      {
        stage: 'prepare',
        writeSent: false,
        clientCode: 'cloud-not-configured',
      },
    );
  }
  const baseUrl = cloud.baseUrl.replace(/\/+$/, '');
  const fetcher = cloud.fetch ?? globalThis.fetch;
  const authority = cloud.authority;
  let anyWriteSent = false;
  // Bumped synchronously by the authority's account-change notice, which a
  // credential refusal raises before its persistence settles.
  let accountChangeEpoch = 0;

  interface PinnedCredential {
    readonly credentialGeneration: number;
    readonly accountId: string;
  }

  interface AdmittedCredential extends PinnedCredential {
    readonly apiKey: string;
    readonly probe: ReturnType<CloudAccountAuthority['beginProbe']>;
    readonly accountChangeEpoch: number;
  }

  async function admitCredentialForSend(
    stage: CommitStage,
    pinned: PinnedCredential | undefined,
    signal: AbortSignal,
  ): Promise<AdmittedCredential> {
    if (signal.aborted) {
      throw opError(
        'cancelled',
        'core.catalog.packageAnalysis.cloudUploadFailed',
        'Package upload was cancelled.',
        { stage, writeSent: anyWriteSent },
      );
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const admittedEpoch = accountChangeEpoch;
      let probe: ReturnType<CloudAccountAuthority['beginProbe']>;
      try {
        probe = authority.beginProbe();
      } catch {
        throw opError(
          'unavailable',
          'core.catalog.packageAnalysis.cloudUploadFailed',
          'Cloud account credential store is unavailable.',
          { stage, writeSent: anyWriteSent, clientCode: 'network-error' },
        );
      }
      let auth: Awaited<ReturnType<CloudAccountAuthority['read']>>;
      try {
        auth = await authority.read();
      } catch {
        throw opError(
          'unavailable',
          'core.catalog.packageAnalysis.cloudUploadFailed',
          'Cloud account credential store is unavailable.',
          { stage, writeSent: anyWriteSent, clientCode: 'network-error' },
        );
      }
      if (signal.aborted) {
        throw opError(
          'cancelled',
          'core.catalog.packageAnalysis.cloudUploadFailed',
          'Package upload was cancelled.',
          { stage, writeSent: anyWriteSent },
        );
      }
      if (auth.kind === 'unavailable') {
        throw opError(
          'unavailable',
          'core.catalog.packageAnalysis.cloudUploadFailed',
          'Cloud account credential store is unavailable.',
          { stage, writeSent: anyWriteSent, clientCode: 'network-error' },
        );
      }
      if (auth.kind !== 'ok' || !hasCloudAccountCredential(auth.record)) {
        if (pinned !== undefined) {
          throw opError(
            'failed_precondition',
            'core.catalog.packageAnalysis.cloudAccountMismatch',
            "The background service's cloud account changed during package upload.",
            { stage, writeSent: anyWriteSent },
          );
        }
        throw opError(
          'unauthenticated',
          'core.catalog.packageAnalysis.cloudUnauthenticated',
          'Cloud account sign-in is required to commit a capability package.',
          { stage, writeSent: false, clientCode: 'missing-api-key' },
        );
      }
      if (auth.sessionExpired || auth.credentialRefused) {
        throw opError(
          'unauthenticated',
          'core.catalog.packageAnalysis.cloudUnauthenticated',
          'Cloud account session has expired.',
          {
            stage,
            writeSent: anyWriteSent,
            clientCode: 'http-error',
            httpStatus: 401,
            validatedServerError: true,
          },
        );
      }
      assertExpectedCloudAccount(
        context.metadata,
        auth.record.accountId,
        'core.catalog.packageAnalysis.cloudAccountMismatch',
      );
      const accountId = auth.record.accountId?.trim() ?? '';
      if (!accountId) {
        throw opError(
          'failed_precondition',
          'core.catalog.packageAnalysis.cloudAccountMismatch',
          'Cloud account identity could not be verified.',
          { stage, writeSent: anyWriteSent },
        );
      }
      if (
        pinned !== undefined &&
        (auth.credentialGeneration !== pinned.credentialGeneration ||
          accountId !== pinned.accountId)
      ) {
        throw opError(
          'failed_precondition',
          'core.catalog.packageAnalysis.cloudAccountMismatch',
          "The background service's cloud account changed during package upload.",
          { stage, writeSent: anyWriteSent },
        );
      }
      let superseded: boolean;
      try {
        superseded = authority.isProbeSuperseded(probe);
      } catch {
        throw opError(
          'unavailable',
          'core.catalog.packageAnalysis.cloudUploadFailed',
          'Cloud account credential store is unavailable.',
          { stage, writeSent: anyWriteSent, clientCode: 'network-error' },
        );
      }
      if (!superseded) {
        return {
          apiKey: auth.record.apiKey,
          accountId,
          credentialGeneration: auth.credentialGeneration,
          probe,
          accountChangeEpoch: admittedEpoch,
        };
      }
    }
    throw opError(
      'failed_precondition',
      'core.catalog.packageAnalysis.cloudAccountMismatch',
      "The background service's cloud account changed during package upload.",
      { stage, writeSent: anyWriteSent },
    );
  }

  const offAccountChanged = authority.onAccountChanged(() => {
    accountChangeEpoch += 1;
  });
  let initialAdmission: AdmittedCredential;
  try {
    initialAdmission = await admitCredentialForSend(
      'prepare',
      undefined,
      context.signal,
    );
  } catch (error) {
    offAccountChanged();
    throw error;
  }
  const pinnedCredential: PinnedCredential = {
    credentialGeneration: initialAdmission.credentialGeneration,
    accountId: initialAdmission.accountId,
  };

  async function sendCloud(request: {
    readonly stage: CommitStage;
    readonly isWrite: boolean;
    readonly method: 'GET' | 'POST' | 'PUT';
    readonly path: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string | Uint8Array;
    readonly timeoutMs: number;
    /** Absolute stage deadline, rechecked after credential admission. */
    readonly deadlineAt: number;
    readonly expectJson: boolean;
    readonly maxJsonBytes?: number;
    readonly signal?: AbortSignal;
  }): Promise<unknown> {
    const callerSignal = request.signal ?? context.signal;
    let admitted = await admitCredentialForSend(
      request.stage,
      pinnedCredential,
      callerSignal,
    );
    // A refusal or account change can land after admission's async custody
    // read and before this send. Everything from this check to `fetch` is
    // synchronous, so a notice that fired in between forces a re-admission,
    // which sees the refusal (or a benign refresh) in a fresh snapshot.
    for (
      let readmissions = 0;
      admitted.accountChangeEpoch !== accountChangeEpoch;
      readmissions += 1
    ) {
      if (readmissions >= MAX_SEND_READMISSIONS) {
        throw opError(
          'failed_precondition',
          'core.catalog.packageAnalysis.cloudAccountMismatch',
          "The background service's cloud account changed during package upload.",
          { stage: request.stage, writeSent: anyWriteSent },
        );
      }
      admitted = await admitCredentialForSend(
        request.stage,
        pinnedCredential,
        callerSignal,
      );
    }
    const { apiKey, credentialGeneration, probe } = admitted;
    // A refusal of an older generation while a credential replacement is
    // still persisting raises no notice, so the epoch alone cannot see it.
    // This read is synchronous and stays inside the check-to-fetch window.
    let refused: boolean;
    try {
      refused = authority.isCredentialRefused(credentialGeneration, apiKey);
    } catch {
      throw opError(
        'unavailable',
        'core.catalog.packageAnalysis.cloudUploadFailed',
        'Cloud account credential store is unavailable.',
        {
          stage: request.stage,
          writeSent: anyWriteSent,
          clientCode: 'network-error',
        },
      );
    }
    if (refused) {
      throw opError(
        'unauthenticated',
        'core.catalog.packageAnalysis.cloudUnauthenticated',
        'Cloud account session has expired.',
        {
          stage: request.stage,
          writeSent: anyWriteSent,
          clientCode: 'http-error',
          httpStatus: 401,
          validatedServerError: true,
        },
      );
    }
    const headers = new Headers(request.headers);
    if (request.expectJson) {
      headers.set('Accept', 'application/json');
    }
    try {
      applyCloudAccountHeader(headers, apiKey);
    } catch {
      throw new PackageUploadHttpError('Cloud account credential is invalid.', {
        stage: request.stage,
        writeSent: anyWriteSent,
        clientCode: 'missing-api-key',
      });
    }
    // Admission can consume the budget the caller computed, so recompute it
    // from the absolute deadline immediately before the send.
    const timeoutMs = Math.min(
      request.timeoutMs,
      remainingBudgetMs(request.stage, request.deadlineAt),
    );
    const deadline = AbortSignal.timeout(Math.max(1, timeoutMs));
    const signal = AbortSignal.any([callerSignal, deadline]);
    if (request.isWrite) {
      anyWriteSent = true;
    }
    let response: Response;
    try {
      response = await fetcher(`${baseUrl}${request.path}`, {
        method: request.method,
        headers,
        redirect: 'error',
        signal,
        ...(request.body !== undefined
          ? {
              body:
                typeof request.body === 'string'
                  ? request.body
                  : Buffer.from(request.body),
            }
          : {}),
      });
    } catch (error) {
      if (callerSignal.aborted) {
        throw opError(
          'cancelled',
          'core.catalog.packageAnalysis.cloudUploadFailed',
          'Package upload was cancelled.',
          { stage: request.stage, writeSent: anyWriteSent },
        );
      }
      throw new PackageUploadHttpError(
        error instanceof Error && error.name === 'TimeoutError'
          ? 'Cloud request timed out.'
          : 'Failed to reach Cloud.',
        {
          stage: request.stage,
          writeSent: anyWriteSent,
          clientCode: 'network-error',
        },
      );
    } finally {
      headers.delete('authorization');
    }

    const fullReqId = rawRequestId(response);
    const reqId = boundedRequestId(fullReqId);
    const retryAfter = parseRetryAfterMs(
      response.headers.get('retry-after'),
      now(),
    );
    if (echoes(fullReqId, apiKey)) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) {
        await authority
          .recordCredentialRejected(credentialGeneration, 'rejected', probe)
          .catch(() => undefined);
      }
      throw new PackageUploadHttpError('Cloud returned an invalid response.', {
        stage: request.stage,
        writeSent: anyWriteSent,
        clientCode: 'invalid-response',
      });
    }

    const ok = response.status >= 200 && response.status <= 299;
    if (!ok) {
      const read = await readBoundedTextOrThrow(
        response,
        MAX_ERROR_BYTES,
        request.stage,
        anyWriteSent,
        callerSignal,
      );
      if (echoes(read.text, apiKey)) {
        if (response.status === 401) {
          await authority
            .recordCredentialRejected(credentialGeneration, 'rejected', probe)
            .catch(() => undefined);
        }
        throw new PackageUploadHttpError(
          'Cloud returned an invalid response.',
          {
            stage: request.stage,
            writeSent: anyWriteSent,
            clientCode: 'invalid-response',
          },
        );
      }
      const isJson = (response.headers.get('content-type') ?? '')
        .toLowerCase()
        .includes('json');
      let parsedBody: unknown = null;
      if (isJson && !read.truncated && read.text.trim().length > 0) {
        try {
          parsedBody = JSON.parse(read.text);
        } catch {
          parsedBody = null;
        }
      }
      if (echoesDecoded(parsedBody, apiKey)) {
        if (response.status === 401) {
          await authority
            .recordCredentialRejected(credentialGeneration, 'rejected', probe)
            .catch(() => undefined);
        }
        throw new PackageUploadHttpError(
          'Cloud returned an invalid response.',
          {
            stage: request.stage,
            writeSent: anyWriteSent,
            clientCode: 'invalid-response',
          },
        );
      }
      const parsed = parseCloudErrorBody(parsedBody, response.status);
      if (response.status === 401 && parsed.validatedServerError) {
        await authority
          .recordCredentialRejected(credentialGeneration, 'rejected', probe)
          .catch(() => undefined);
      }
      throw new PackageUploadHttpError(parsed.message, {
        stage: request.stage,
        writeSent: anyWriteSent,
        clientCode: 'http-error',
        httpStatus: response.status,
        validatedServerError: parsed.validatedServerError,
        ...(parsed.serverCode !== undefined
          ? { serverCode: parsed.serverCode }
          : {}),
        ...(parsed.serverReason !== undefined
          ? { serverReason: parsed.serverReason }
          : {}),
        ...(parsed.serverOrganizationId !== undefined
          ? { serverOrganizationId: parsed.serverOrganizationId }
          : {}),
        ...(parsed.requiredPackageVersion !== undefined
          ? { requiredPackageVersion: parsed.requiredPackageVersion }
          : {}),
        ...(reqId !== undefined ? { requestId: reqId } : {}),
        ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
      });
    }

    if (!request.expectJson || response.status === 204) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }

    const read = await readBoundedTextOrThrow(
      response,
      request.maxJsonBytes ?? MAX_JSON_SUCCESS_BYTES,
      request.stage,
      anyWriteSent,
      callerSignal,
    );
    if (read.truncated || echoes(read.text, apiKey)) {
      throw new PackageUploadHttpError('Cloud returned an invalid response.', {
        stage: request.stage,
        writeSent: anyWriteSent,
        clientCode: 'invalid-response',
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      throw new PackageUploadHttpError('Cloud returned invalid JSON.', {
        stage: request.stage,
        writeSent: anyWriteSent,
        clientCode: 'invalid-response',
      });
    }
    if (echoesDecoded(parsed, apiKey)) {
      throw new PackageUploadHttpError('Cloud returned an invalid response.', {
        stage: request.stage,
        writeSent: anyWriteSent,
        clientCode: 'invalid-response',
      });
    }
    return parsed;
  }

  function remainingBudgetMs(stage: CommitStage, deadline: number): number {
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new PackageUploadHttpError(PACKAGE_DEADLINE_MESSAGE, {
        stage,
        writeSent: anyWriteSent,
        clientCode: 'network-error',
        deadlineExceeded: true,
      });
    }
    return Math.min(PACKAGE_REQUEST_TIMEOUT_MS, remaining);
  }

  async function withPackageVersionFallback<T>(
    stage: CommitStage,
    deadline: number,
    allowLegacy: boolean,
    run: (
      versionHeader: Record<string, string>,
      timeoutMs: number,
    ) => Promise<T>,
  ): Promise<T> {
    try {
      return await run(
        {
          [PIPELINE_PACKAGE_VERSION_HEADER]: String(
            PIPELINE_PACKAGE_CLIENT_VERSION,
          ),
        },
        remainingBudgetMs(stage, deadline),
      );
    } catch (error) {
      const required = legacyPackageVersionRequired(error);
      if (!allowLegacy || required === null) throw error;
      return run(
        {
          [PIPELINE_PACKAGE_VERSION_HEADER]: String(required),
        },
        remainingBudgetMs(stage, deadline),
      );
    }
  }

  async function withRetry<T>(
    stage: CommitStage,
    attempts: number,
    deadline: number,
    allowAmbiguousNetwork: boolean,
    signal: AbortSignal,
    task: () => Promise<T>,
  ): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      if (signal.aborted) {
        throw opError(
          'cancelled',
          'core.catalog.packageAnalysis.cloudUploadFailed',
          'Package upload was cancelled.',
          { stage, writeSent: anyWriteSent },
        );
      }
      remainingBudgetMs(stage, deadline);
      try {
        return await task();
      } catch (error) {
        if (error instanceof CanopyOperationError) throw error;
        const delay = retryDelayMs(error, attempt);
        const willRetry =
          isRetryableHttpError(error, allowAmbiguousNetwork) &&
          attempt < attempts &&
          now() + delay < deadline;
        if (!willRetry) throw error;
        try {
          await sleep(delay, signal);
        } catch (sleepError) {
          if (signal.aborted) {
            throw opError(
              'cancelled',
              'core.catalog.packageAnalysis.cloudUploadFailed',
              'Package upload was cancelled.',
              { stage, writeSent: anyWriteSent },
            );
          }
          throw sleepError;
        }
      }
    }
  }

  try {
    const startedAt = now();
    const prepareDeadline = packageDeadline(0, startedAt);

    // Step 5: Verify requiredCapability against /.well-known/<wellKnownNamespace>
    // unless already known.
    if (
      params.requiredCapability !== undefined &&
      !cloud.knownCapabilities?.includes(params.requiredCapability)
    ) {
      const wellKnown = await sendCloud({
        stage: 'prepare',
        isWrite: false,
        method: 'GET',
        path: `/.well-known/${cloud.wellKnownNamespace}`,
        deadlineAt: prepareDeadline,
        timeoutMs: remainingBudgetMs('prepare', prepareDeadline),
        expectJson: true,
      });
      const rawCapabilities =
        typeof wellKnown === 'object' &&
        wellKnown !== null &&
        !Array.isArray(wellKnown) &&
        'capabilities' in wellKnown
          ? wellKnown.capabilities
          : undefined;
      const capabilities = Array.isArray(rawCapabilities)
        ? rawCapabilities.filter(
            (item): item is string => typeof item === 'string',
          )
        : [];
      if (!capabilities.includes(params.requiredCapability)) {
        throw new PackageUploadHttpError(
          `Cloud does not support ${params.requiredCapability}.`,
          {
            stage: 'prepare',
            writeSent: false,
            clientCode: 'unsupported-capability',
          },
        );
      }
    }

    // Step 6: Prepare package upload.
    const digest = computeManifestDigest(manifest);
    const requiresPublisherNotes =
      Array.isArray(manifest.publisherNotes) &&
      manifest.publisherNotes.length > 0;
    const preparedUploadRaw = await withRetry(
      'prepare',
      PREPARE_ATTEMPTS,
      prepareDeadline,
      false,
      context.signal,
      () =>
        withPackageVersionFallback(
          'prepare',
          prepareDeadline,
          !requiresPublisherNotes,
          (versionHeaders, timeoutMs) =>
            sendCloud({
              stage: 'prepare',
              isWrite: true,
              method: 'POST',
              path: `${PACKAGE_API_PREFIX}/pipeline-packages/uploads`,
              headers: {
                ...versionHeaders,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ manifest, expectedDigest: digest }),
              deadlineAt: prepareDeadline,
              timeoutMs,
              expectJson: true,
            }),
        ),
    );

    if (
      typeof preparedUploadRaw !== 'object' ||
      preparedUploadRaw === null ||
      Array.isArray(preparedUploadRaw)
    ) {
      throw new PackageUploadHttpError(
        'Cloud returned an invalid prepare upload response.',
        {
          stage: 'prepare',
          writeSent: anyWriteSent,
          clientCode: 'invalid-response',
        },
      );
    }
    const preparedRecord: Record<string, unknown> = { ...preparedUploadRaw };
    const uploadId = preparedRecord['uploadId'];
    const rawMissingBlobs = preparedRecord['missingBlobs'];
    if (
      !isSafeUploadId(uploadId) ||
      !Array.isArray(rawMissingBlobs) ||
      rawMissingBlobs.length > MAX_MISSING_BLOBS
    ) {
      throw new PackageUploadHttpError(
        'Cloud returned an invalid prepare upload response.',
        {
          stage: 'prepare',
          writeSent: anyWriteSent,
          clientCode: 'invalid-response',
        },
      );
    }
    const allowedDigests = manifestBlobDigests(manifest);
    const missingBlobs: string[] = [];
    const seenBlobs = new Set<string>();
    for (const candidate of rawMissingBlobs) {
      if (
        typeof candidate !== 'string' ||
        !SHA256_HEX_PATTERN.test(candidate) ||
        !allowedDigests.has(candidate)
      ) {
        throw new PackageUploadHttpError(
          'Cloud requested an unknown package blob digest.',
          {
            stage: 'prepare',
            writeSent: anyWriteSent,
            clientCode: 'invalid-response',
          },
        );
      }
      if (!seenBlobs.has(candidate)) {
        seenBlobs.add(candidate);
        missingBlobs.push(candidate);
      }
    }

    // Step 7: Upload each missing blob directly from daemon's in-process registry.
    const uploadDeadline = packageDeadline(missingBlobs.length, startedAt);
    if (missingBlobs.length > 0) {
      await runBounded(missingBlobs, context.signal, async (sha256, signal) => {
        const bytes = readVerifiedBlob(sha256);
        await withRetry(
          'upload',
          BLOB_RETRY_ATTEMPTS,
          uploadDeadline,
          true,
          signal,
          () =>
            withPackageVersionFallback(
              'upload',
              uploadDeadline,
              true,
              (versionHeaders, timeoutMs) =>
                sendCloud({
                  stage: 'upload',
                  isWrite: true,
                  method: 'PUT',
                  path: `${PACKAGE_API_PREFIX}/pipeline-packages/uploads/${encodeURIComponent(uploadId)}/blobs/${encodeURIComponent(sha256)}`,
                  headers: {
                    ...versionHeaders,
                    'Content-Type': 'application/octet-stream',
                    'Content-Length': String(bytes.byteLength),
                  },
                  body: bytes,
                  deadlineAt: uploadDeadline,
                  timeoutMs,
                  expectJson: false,
                  signal,
                }),
            ),
        );
      });
    }

    // Step 8: Commit the upload.
    const committedRaw = await withRetry(
      'commit',
      COMMIT_ATTEMPTS,
      uploadDeadline,
      true,
      context.signal,
      () =>
        withPackageVersionFallback(
          'commit',
          uploadDeadline,
          true,
          (versionHeaders, timeoutMs) =>
            sendCloud({
              stage: 'commit',
              isWrite: true,
              method: 'POST',
              path: `${PACKAGE_API_PREFIX}/pipeline-packages/uploads/${encodeURIComponent(uploadId)}/commit`,
              headers: versionHeaders,
              deadlineAt: uploadDeadline,
              timeoutMs,
              expectJson: true,
              maxJsonBytes: MAX_COMMIT_RECEIPT_BYTES,
            }),
        ),
    );
    if (
      typeof committedRaw !== 'object' ||
      committedRaw === null ||
      Array.isArray(committedRaw)
    ) {
      throw new PackageUploadHttpError(
        'Cloud returned an invalid commit upload response.',
        {
          stage: 'commit',
          writeSent: anyWriteSent,
          clientCode: 'invalid-response',
        },
      );
    }
    const committedRecord: Record<string, unknown> = { ...committedRaw };
    const committedUploadId = committedRecord['uploadId'];
    const committedDigest = committedRecord['digest'];
    if (
      !isSafeUploadId(committedUploadId) ||
      committedUploadId !== uploadId ||
      typeof committedDigest !== 'string' ||
      committedDigest !== digest
    ) {
      throw new PackageUploadHttpError(
        'Cloud returned a mismatched capability package digest.',
        {
          stage: 'commit',
          writeSent: anyWriteSent,
          clientCode: 'invalid-response',
        },
      );
    }

    return {
      capabilityPackage: { version: 1, digest: committedDigest },
      committedPackageUploadId: committedUploadId,
    };
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof PackageUploadHttpError) {
      throw toOperationError(error, anyWriteSent);
    }
    if (context.signal.aborted) {
      throw opError(
        'cancelled',
        'core.catalog.packageAnalysis.cloudUploadFailed',
        'Package upload was cancelled.',
        { stage: 'prepare', writeSent: anyWriteSent },
      );
    }
    throw opError(
      'internal',
      'core.catalog.packageAnalysis.cloudUploadFailed',
      error instanceof Error ? error.message : 'Package commit failed.',
      { stage: 'prepare', writeSent: anyWriteSent },
    );
  } finally {
    // Every send has settled: runBounded awaits all upload workers.
    offAccountChanged();
  }
}
