import { SHARED_CONTAINER_STAGING_SESSION_TTL_MS } from '@/lib/shared-containers/shared-container-retention';
import { createHash } from 'node:crypto';
import {
  detectPipelinePackageNativeExecutable,
  isPipelinePackageExecutableScript,
  PIPELINE_PACKAGE_MAX_FILE_BYTES,
  PIPELINE_PACKAGE_VERSION,
  computePipelinePackageDigest,
  isPipelinePackageDigest,
  validatePipelinePackageManifest,
  forEachPipelinePackageManifestText,
  secretShapedTextMessage,
  type PipelineDistributionMode,
  type PipelinePackageManifestV1,
  type PipelinePackageSummary,
} from '@canopy/protocol/pipelines';
import {
  canReadPipeline,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import {
  capabilityBlobHashesFromManifests,
  deleteOrphanedCapabilityBlobs,
  lockCapabilityBlobReferences,
} from '@/lib/capabilities/capability-blob-gc';
import { hashRawPipeline } from '@/lib/pipelines/pipeline-revisions';
import { summarizePipelinePackage } from '@/lib/pipelines/pipeline-package-summary';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import { canReadSharedResource } from '@/lib/shared-resources/shared-resource-auth';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import { WORKSPACE_TEMPLATE_SHARE_LABEL } from '@canopy/protocol';
import { curatedAutomationVisibility } from '@/lib/curated-automations/catalog-service';
import { loggerFor } from '@/lib/logger';
import {
  findPackageEntryCredential,
  findSharedMemberFileCredentialRule,
  packageDefinitionDocumentEntry,
  packageFileSecretMessage,
  packageFileUncheckedMessage,
  SHARED_SKILL_SECRET_DETECTED_CODE,
  sharedSkillSecretRuleLabel,
  type PackageFileOwner,
} from '@canopy/protocol/skills';
import {
  sharedTextLabelCheck,
  type SharedTextCredentialRule,
} from '@canopy/protocol/shared-containers';
import {
  displayableLabel,
  labelSecretRule,
} from '@canopy/protocol/capability-files';

export { summarizePipelinePackage };

const UPLOAD_TTL_MS = 60 * 60 * 1_000;
const PACKAGE_GRACE_MS = 24 * 60 * 60 * 1_000;

export class PipelinePackageServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'PipelinePackageServiceError';
  }
}

/**
 * A package upload refused because a file looks like it holds a secret
 * (CAN-7226). It carries the file's path and the rule, never the matched
 * text.
 */
export class PipelinePackageSecretError extends PipelinePackageServiceError {
  constructor(
    message: string,
    code: string,
    public readonly path: string,
    public readonly rule: string,
  ) {
    super(422, message, code);
    this.name = 'PipelinePackageSecretError';
  }
}

/**
 * A package attachment refused because a skill or plugin file trips the
 * shared member check (CAN-7596). `body` is the skill share's 422 body.
 */
export class PipelinePackageMemberSecretError extends PipelinePackageServiceError {
  readonly body: {
    error: string;
    code: string;
    skillName: string;
    file: string;
    rule: string;
  };

  constructor(finding: PackageMemberSecretFinding) {
    super(422, finding.message, SHARED_SKILL_SECRET_DETECTED_CODE);
    this.name = 'PipelinePackageMemberSecretError';
    this.body = {
      error: finding.message,
      code: SHARED_SKILL_SECRET_DETECTED_CODE,
      skillName: finding.ownerName,
      file: finding.file,
      rule: finding.rule,
    };
  }
}

const packageSecretLog = loggerFor('pipelines/package-secret-scan');
/**
 * Refuses an upload whose files look like they hold a secret, reading each
 * entry exactly as the desktop package analysis does before it uploads
 * (findPackageEntryCredential, CAN-7226), so a package the desktop lets a
 * person share is never refused here. Every member file is read, binary or
 * not; a definition document gets the desktop's definition validator.
 * Each distinct blob is read once, so the work is bounded by the upload's own
 * size limits. Only new uploads are checked; committed packages are never
 * rescanned.
 */
function assertPackageFilesHoldNoSecrets(
  manifest: PipelinePackageManifestV1,
  blobsByHash: ReadonlyMap<string, { content: Uint8Array }>,
  upload: { uploadId: string; digest: string },
): void {
  // A folder or file whose own name looks like a secret is refused whatever
  // it holds, since its path travels in the package (CAN-7476). Each name is
  // checked apart, as the desktop analysis checks it, and before any content
  // is read, so a file read once under a clean name can't hide a second one.
  for (const resource of manifest.resources)
    for (const tree of resource.trees)
      for (const name of [tree.rootName, ...tree.entries.map((e) => e.path)]) {
        const rule = labelSecretRule(name, sharedTextLabelCheck);
        if (rule === null) continue;
        packageSecretLog.warn('Package upload refused: secret-looking path', {
          ...upload,
          path: '[redacted path]',
          rule,
        });
        throw new PipelinePackageSecretError(
          `A file path in this package looks like it contains a secret (${sharedSkillSecretRuleLabel(rule)}). Rename it, then upload again.`,
          'capability_package_secret_detected',
          '[redacted path]',
          rule,
        );
      }
  const kinds: string[] = [];
  const rules: SharedTextCredentialRule[] = [];
  forEachPipelinePackageManifestText(manifest, ({ kind, value }) => {
    // Folder and file names were refused just above.
    if (kind === 'folder name' || kind === 'file path') return;
    const rule = labelSecretRule(value, sharedTextLabelCheck);
    if (rule === null) return;
    rules.push(rule);
    if (!kinds.includes(kind)) kinds.push(kind);
  });
  const [rule] = rules;
  if (rule !== undefined) {
    packageSecretLog.warn('Package upload refused: secret-looking name', {
      ...upload,
      path: '[redacted name]',
      rule,
    });
    throw new PipelinePackageSecretError(
      secretShapedTextMessage({
        kinds,
        ruleLabel: sharedSkillSecretRuleLabel(rule),
        isPath: false,
        verb: 'upload',
      }),
      'capability_package_secret_detected',
      '[redacted name]',
      rule,
    );
  }
  const scanned = new Set<string>();
  for (const resource of manifest.resources) {
    const definitionDocument = packageDefinitionDocumentEntry(resource);
    for (const tree of resource.trees) {
      for (const entry of tree.entries) {
        const routed = entry === definitionDocument;
        const key = `${routed ? 'definition' : 'file'}\0${entry.sha256}`;
        if (scanned.has(key)) continue;
        scanned.add(key);
        const blob = blobsByHash.get(entry.sha256);
        if (!blob) continue;
        const finding = findPackageEntryCredential({
          definitionDocument: routed,
          bytes: blob.content,
        });
        if (finding === null) continue;
        const { rule, field, nextStep } = finding;
        // A path that looks like a secret is never logged or sent back
        // (CAN-7476).
        const fullPath = `${tree.rootName}/${entry.path}`;
        const path = displayableLabel(
          fullPath,
          '[redacted path]',
          sharedTextLabelCheck,
        );
        packageSecretLog.warn('Package upload refused: secret-looking file', {
          ...upload,
          path,
          rule,
        });
        throw new PipelinePackageSecretError(
          field === undefined
            ? `The package file ${path} looks like it contains a secret (${sharedSkillSecretRuleLabel(rule)}). Remove it, then upload again.`
            : `The definition in ${path} looks like it contains a secret in ${field}. ${(nextStep ?? 'Remove it.').replace(/\.$/, '')}, then upload again.`,
          'capability_package_secret_detected',
          path,
          rule,
        );
      }
    }
  }
}

export interface PackageMemberSecretFinding {
  readonly message: string;
  readonly ownerName: string;
  readonly file: string;
  readonly rule: SharedTextCredentialRule | 'unreadable';
}

// Skill and plugin files, and a workflow's assets, pipelines, child pipelines
// and pipeline actions (CAN-7492): the desktop withholds or blocks one that
// trips the shared check, so only a client that skips it sends one.
// Definitions keep the package rule; their fields are checked one by one.
const SHARED_MEMBER_RESOURCE_KINDS: ReadonlySet<
  PipelinePackageManifestV1['resources'][number]['kind']
> = new Set([
  'standalone_skill',
  'plugin_skill',
  'plugin_command',
  'plugin_agent',
  'file_asset',
  'automation_pipeline',
  'child_pipeline',
  'pipeline_action',
]);

/** What a refusal names a file's owner by, from its resource's kind. */
function packageFileOwnerKind(
  resourceKind: PipelinePackageManifestV1['resources'][number]['kind'],
  runtimeKind: string,
): PackageFileOwner['kind'] {
  switch (resourceKind) {
    case 'file_asset':
      return 'asset';
    case 'automation_pipeline':
      return 'pipeline';
    case 'child_pipeline':
      return 'child pipeline';
    case 'pipeline_action':
      return 'pipeline action';
    default:
      return runtimeKind === 'plugin_fragment' ? 'plugin' : 'skill';
  }
}

export async function findCommittedPackageMemberSecret(
  tx: Prisma.TransactionClient,
  input: {
    ownerUserId: number;
    committedPackageUploadId?: string;
    expectedDigest?: string;
  },
): Promise<PackageMemberSecretFinding | null> {
  const packageRow = await resolveCommittedPackageUpload(tx, input);
  return findPackageMemberSecret(
    tx,
    packageRow,
    input.committedPackageUploadId,
  );
}

/**
 * Refuses a package whose skill or plugin files hold something the shared
 * member check catches (CAN-7596). Every attachment runs it, whichever
 * subject carries the package.
 */
async function assertNoMemberSecret(
  tx: Prisma.TransactionClient,
  packageRow: CommittedPackageRow,
  uploadId: string | undefined,
): Promise<void> {
  const finding = await findPackageMemberSecret(tx, packageRow, uploadId);
  if (finding !== null) throw new PipelinePackageMemberSecretError(finding);
}

/**
 * The same check for a package already linked by id, such as one a
 * shared-container revision carries from its parent (CAN-7599).
 */
export async function assertPackageHoldsNoMemberSecret(
  tx: Prisma.TransactionClient,
  packageId: number,
  uploadId: string | undefined,
): Promise<void> {
  const packageRow = await tx.pipelinePackage.findUniqueOrThrow({
    where: { id: packageId },
    select: { manifest: true, digest: true },
  });
  await assertNoMemberSecret(tx, packageRow, uploadId);
}

type CommittedPackageRow = Pick<
  Awaited<ReturnType<typeof resolveCommittedPackageUpload>>,
  'manifest' | 'digest'
>;

async function findPackageMemberSecret(
  tx: Prisma.TransactionClient,
  packageRow: CommittedPackageRow,
  uploadId: string | undefined,
): Promise<PackageMemberSecretFinding | null> {
  const trees = asManifest(packageRow.manifest)
    .resources.filter((resource) =>
      SHARED_MEMBER_RESOURCE_KINDS.has(resource.kind),
    )
    .flatMap((resource) =>
      resource.trees.map((tree) => ({ ...tree, resourceKind: resource.kind })),
    );
  const hashes = new Set(
    trees.flatMap((tree) => tree.entries.map((entry) => entry.sha256)),
  );
  if (hashes.size === 0) return null;
  const blobs = await tx.capabilityBlob.findMany({
    where: { sha256: { in: [...hashes] } },
    select: { sha256: true, content: true },
  });
  const contentByHash = new Map(
    blobs.map((blob) => [blob.sha256, blob.content]),
  );
  const scanned = new Set<string>();
  for (const tree of trees) {
    for (const entry of tree.entries) {
      if (scanned.has(entry.sha256)) continue;
      scanned.add(entry.sha256);
      const content = contentByHash.get(entry.sha256);
      if (content === undefined) continue;
      const rule = findSharedMemberFileCredentialRule(content);
      if (rule === null) continue;
      const owner: PackageFileOwner = {
        kind: packageFileOwnerKind(tree.resourceKind, tree.runtimeKind),
        name: displayableLabel(
          tree.rootName,
          '[redacted name]',
          sharedTextLabelCheck,
        ),
      };
      const file = displayableLabel(
        entry.path,
        '[redacted path]',
        sharedTextLabelCheck,
      );
      packageSecretLog.warn('Package attachment refused: secret-looking file', {
        uploadId,
        digest: packageRow.digest,
        path: file,
        rule,
      });
      const message =
        rule === 'unreadable'
          ? packageFileUncheckedMessage(owner, file)
          : packageFileSecretMessage(owner, file, rule);
      return { message, ownerName: owner.name, file, rule };
    }
  }
  return null;
}

export interface PreparedPipelinePackageUpload {
  uploadId: string;
  expiresAt: string;
  missingBlobs: string[];
}

export interface CommittedPipelinePackageUpload {
  uploadId: string;
  digest: string;
  package: PipelinePackageSummary;
}

export interface PipelinePackageDownload {
  digest: string;
  manifest: PipelinePackageManifestV1;
}

/**
 * Every subject that can carry a capability package.
 *
 * Exported as a value so link handling is table-driven rather than a chain of
 * `if (kind === ...)` branches: a missing branch is invisible until a
 * publisher's share silently loses its files, and the exhaustive record below
 * makes the compiler catch an unhandled subject instead.
 */
export const CAPABILITY_PACKAGE_OWNER_KINDS = [
  'pipeline',
  'automation',
  'skill',
  'agent',
  'collection',
  'blueprint',
  'shared-container',
] as const;

export type CapabilityPackageOwnerKind =
  (typeof CAPABILITY_PACKAGE_OWNER_KINDS)[number];

export interface CapabilityPackageOwner {
  kind: CapabilityPackageOwnerKind;
  subjectId: number;
}

export interface CapabilityPackagePublicShareOwner {
  kind: 'pipeline' | 'automation' | 'skill' | 'agent' | 'collection';
  publicShareId: number;
}

interface CapabilityPackageLinkTable {
  upsert(
    tx: Prisma.TransactionClient,
    id: number,
    packageId: number,
  ): Promise<unknown>;
  deleteMany(tx: Prisma.TransactionClient, id: number): Promise<unknown>;
}

/**
 * The row a subject's own package link lives in.
 *
 * Each entry names its own delegate and primary-key column rather than going
 * through a generic helper: Prisma types every model's `where` shape
 * separately, and a shared signature would only type-check behind a cast.
 * The `Record<CapabilityPackageOwnerKind, ...>` is the part that matters —
 * it makes the compiler reject a new subject that forgot its link table.
 */
const OWNER_LINK_TABLES: Record<
  CapabilityPackageOwnerKind,
  CapabilityPackageLinkTable
> = {
  'shared-container': {
    upsert: (tx, id, packageId) =>
      tx.sharedContainerRevisionPackageLink.upsert({
        where: { revisionId: id },
        create: { revisionId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.sharedContainerRevisionPackageLink.deleteMany({
        where: { revisionId: id },
      }),
  },
  pipeline: {
    upsert: (tx, id, packageId) =>
      tx.pipelinePackagePipelineLink.upsert({
        where: { pipelineId: id },
        create: { pipelineId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.pipelinePackagePipelineLink.deleteMany({ where: { pipelineId: id } }),
  },
  automation: {
    upsert: (tx, id, packageId) =>
      tx.automationPackageLink.upsert({
        where: { automationId: id },
        create: { automationId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.automationPackageLink.deleteMany({ where: { automationId: id } }),
  },
  skill: {
    upsert: (tx, id, packageId) =>
      tx.customSkillPackageLink.upsert({
        where: { skillId: id },
        create: { skillId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.customSkillPackageLink.deleteMany({ where: { skillId: id } }),
  },
  agent: {
    upsert: (tx, id, packageId) =>
      tx.customAgentPackageLink.upsert({
        where: { agentId: id },
        create: { agentId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.customAgentPackageLink.deleteMany({ where: { agentId: id } }),
  },
  collection: {
    upsert: (tx, id, packageId) =>
      tx.skillCollectionPackageLink.upsert({
        where: { collectionId: id },
        create: { collectionId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.skillCollectionPackageLink.deleteMany({ where: { collectionId: id } }),
  },
  blueprint: {
    upsert: (tx, id, packageId) =>
      tx.workspaceTemplateSharePackageLink.upsert({
        where: { shareId: id },
        create: { shareId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.workspaceTemplateSharePackageLink.deleteMany({
        where: { shareId: id },
      }),
  },
};

/**
 * The row a subject's PUBLIC share pins its package in.
 *
 * A Collection and a Blueprint have no separate public-share row — a
 * Collection is shared through its owner scope, and a Blueprint share row *is*
 * the share — so they pin through their own link table.
 */
const PUBLIC_SHARE_LINK_TABLES: Record<
  CapabilityPackagePublicShareOwner['kind'],
  CapabilityPackageLinkTable
> = {
  pipeline: {
    upsert: (tx, id, packageId) =>
      tx.pipelinePackagePublicShareLink.upsert({
        where: { publicShareId: id },
        create: { publicShareId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.pipelinePackagePublicShareLink.deleteMany({
        where: { publicShareId: id },
      }),
  },
  automation: {
    upsert: (tx, id, packageId) =>
      tx.automationPublicSharePackageLink.upsert({
        where: { publicShareId: id },
        create: { publicShareId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.automationPublicSharePackageLink.deleteMany({
        where: { publicShareId: id },
      }),
  },
  skill: {
    upsert: (tx, id, packageId) =>
      tx.customSkillPublicSharePackageLink.upsert({
        where: { publicShareId: id },
        create: { publicShareId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.customSkillPublicSharePackageLink.deleteMany({
        where: { publicShareId: id },
      }),
  },
  agent: {
    upsert: (tx, id, packageId) =>
      tx.customAgentPublicSharePackageLink.upsert({
        where: { publicShareId: id },
        create: { publicShareId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.customAgentPublicSharePackageLink.deleteMany({
        where: { publicShareId: id },
      }),
  },
  collection: {
    upsert: (tx, id, packageId) =>
      tx.skillCollectionPublicSharePackageLink.upsert({
        where: { publicShareId: id },
        create: { publicShareId: id, packageId },
        update: { packageId },
      }),
    deleteMany: (tx, id) =>
      tx.skillCollectionPublicSharePackageLink.deleteMany({
        where: { publicShareId: id },
      }),
  },
};

function asManifest(value: unknown): PipelinePackageManifestV1 {
  const validation = validatePipelinePackageManifest(value);
  if (!validation.ok) {
    throw new PipelinePackageServiceError(
      400,
      `Invalid workflow package manifest: ${validation.errors.join('; ')}`,
      'invalid_pipeline_package_manifest',
    );
  }
  return value as PipelinePackageManifestV1;
}

async function validateManifestDigest(
  manifestValue: unknown,
  expectedDigest: unknown,
): Promise<PipelinePackageManifestV1> {
  const manifest = asManifest(manifestValue);
  if (!isPipelinePackageDigest(expectedDigest)) {
    throw new PipelinePackageServiceError(
      400,
      'Invalid workflow package digest',
      'invalid_pipeline_package_digest',
    );
  }
  if ((await computePipelinePackageDigest(manifest)) !== expectedDigest) {
    throw new PipelinePackageServiceError(
      400,
      'Workflow package digest does not match its canonical manifest',
      'pipeline_package_digest_mismatch',
    );
  }
  return manifest;
}

export function collectPipelinePackageBlobRequirements(
  manifest: PipelinePackageManifestV1,
): Map<string, number> {
  const requirements = new Map<string, number>();
  for (const resource of manifest.resources) {
    for (const tree of resource.trees) {
      for (const entry of tree.entries) {
        const existingSize = requirements.get(entry.sha256);
        if (existingSize !== undefined && existingSize !== entry.size) {
          throw new PipelinePackageServiceError(
            400,
            `Blob ${entry.sha256} has conflicting sizes`,
            'invalid_pipeline_package_manifest',
          );
        }
        requirements.set(entry.sha256, entry.size);
      }
    }
  }
  return requirements;
}

export async function preparePipelinePackageUpload(
  ownerUserId: number,
  input: { manifest?: unknown; expectedDigest?: unknown },
): Promise<PreparedPipelinePackageUpload> {
  const manifest = await validateManifestDigest(
    input.manifest,
    input.expectedDigest,
  );
  const expectedDigest = input.expectedDigest as string;
  const requirements = collectPipelinePackageBlobRequirements(manifest);
  const hashes = [...requirements.keys()];
  return prisma.$transaction(async (tx) => {
    await lockCapabilityBlobReferences(tx);
    const existing =
      hashes.length === 0
        ? []
        : await tx.capabilityBlob.findMany({
            where: { sha256: { in: hashes } },
            select: { sha256: true, size: true },
          });
    const existingHashes = new Set(
      existing
        .filter((blob) => requirements.get(blob.sha256) === blob.size)
        .map((blob) => blob.sha256),
    );
    const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS);
    const upload = await tx.pipelinePackageUpload.create({
      data: {
        ownerUserId,
        expectedDigest,
        manifest: manifest as unknown as Prisma.InputJsonValue,
        state: 'PREPARED',
        expiresAt,
      },
      select: { externalId: true },
    });
    return {
      uploadId: upload.externalId,
      expiresAt: expiresAt.toISOString(),
      missingBlobs: hashes.filter((hash) => !existingHashes.has(hash)).sort(),
    };
  });
}

async function readVerifiedBlob(
  request: Request,
  expectedSize: number,
  expectedHash: string,
): Promise<Uint8Array> {
  const contentLength = request.headers.get('content-length');
  if (contentLength === null || !/^\d+$/.test(contentLength)) {
    throw new PipelinePackageServiceError(400, 'Content-Length is required');
  }
  if (Number(contentLength) !== expectedSize) {
    throw new PipelinePackageServiceError(
      400,
      'Blob size does not match the manifest',
      'pipeline_package_blob_size_mismatch',
    );
  }
  if (expectedSize > PIPELINE_PACKAGE_MAX_FILE_BYTES) {
    throw new PipelinePackageServiceError(
      413,
      'Blob exceeds the per-file package limit',
    );
  }
  const reader = request.body?.getReader();
  if (!reader) {
    if (expectedSize === 0) return new Uint8Array();
    throw new PipelinePackageServiceError(400, 'Blob body is required');
  }
  const chunks: Uint8Array[] = [];
  const hash = createHash('sha256');
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > expectedSize || received > PIPELINE_PACKAGE_MAX_FILE_BYTES) {
      await reader.cancel();
      throw new PipelinePackageServiceError(
        400,
        'Blob size does not match the manifest',
        'pipeline_package_blob_size_mismatch',
      );
    }
    hash.update(value);
    chunks.push(value);
  }
  if (received !== expectedSize) {
    throw new PipelinePackageServiceError(
      400,
      'Blob size does not match the manifest',
      'pipeline_package_blob_size_mismatch',
    );
  }
  if (hash.digest('hex') !== expectedHash) {
    throw new PipelinePackageServiceError(
      400,
      'Blob hash does not match the requested content address',
      'pipeline_package_blob_hash_mismatch',
    );
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function manifestBlobRequiresExecutableMode(
  manifest: PipelinePackageManifestV1,
  sha256: string,
): boolean {
  return manifest.resources.some((resource) =>
    resource.trees.some((tree) =>
      tree.entries.some(
        (entry) => entry.sha256 === sha256 && entry.mode === 'execute',
      ),
    ),
  );
}

function assertPipelinePackageBlobSafety(
  bytes: Uint8Array,
  executable: boolean,
): void {
  const executableKind = detectPipelinePackageNativeExecutable(bytes);
  if (executableKind) {
    throw new PipelinePackageServiceError(
      400,
      `${executableKind} native executables cannot be included in workflow packages`,
      'pipeline_package_native_executable_blocked',
    );
  }
  if (executable && !isPipelinePackageExecutableScript(bytes)) {
    throw new PipelinePackageServiceError(
      400,
      'Opaque executable files cannot be included in workflow packages',
      'pipeline_package_opaque_executable_blocked',
    );
  }
}

async function requirePreparedUpload(
  ownerUserId: number,
  uploadId: string,
): Promise<{ id: number; manifest: unknown; expiresAt: Date; state: string }> {
  if (!isUuid(uploadId))
    throw new PipelinePackageServiceError(404, 'Package upload not found');
  const upload = await prisma.pipelinePackageUpload.findFirst({
    where: { externalId: uploadId, ownerUserId },
    select: { id: true, manifest: true, expiresAt: true, state: true },
  });
  if (!upload)
    throw new PipelinePackageServiceError(404, 'Package upload not found');
  if (upload.expiresAt.getTime() <= Date.now()) {
    await prisma.pipelinePackageUpload.updateMany({
      where: { id: upload.id, state: 'PREPARED' },
      data: { state: 'EXPIRED' },
    });
    throw new PipelinePackageServiceError(
      410,
      'Package upload expired',
      'pipeline_package_upload_expired',
    );
  }
  if (upload.state !== 'PREPARED') {
    throw new PipelinePackageServiceError(
      409,
      'Package upload is not prepared',
      'pipeline_package_upload_not_prepared',
    );
  }
  return upload;
}

export async function uploadPipelinePackageBlob(
  ownerUserId: number,
  uploadId: string,
  sha256: string,
  request: Request,
): Promise<void> {
  const upload = await requirePreparedUpload(ownerUserId, uploadId);
  const manifest = asManifest(upload.manifest);
  const expectedSize =
    collectPipelinePackageBlobRequirements(manifest).get(sha256);
  if (expectedSize === undefined) {
    throw new PipelinePackageServiceError(
      404,
      'Blob is not part of this package upload',
    );
  }
  const content = await readVerifiedBlob(request, expectedSize, sha256);
  assertPipelinePackageBlobSafety(
    content,
    manifestBlobRequiresExecutableMode(manifest, sha256),
  );
  const existing = await prisma.capabilityBlob.findUnique({
    where: { sha256 },
  });
  if (existing) {
    if (existing.size !== expectedSize)
      throw new PipelinePackageServiceError(
        500,
        'Stored blob metadata is inconsistent',
      );
    return;
  }
  try {
    const storedContent = new Uint8Array(content.byteLength);
    storedContent.set(content);
    await prisma.capabilityBlob.create({
      data: { sha256, size: expectedSize, content: storedContent },
    });
  } catch (error) {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== 'P2002'
    )
      throw error;
  }
}

export async function commitPipelinePackageUpload(
  ownerUserId: number,
  uploadId: string,
): Promise<CommittedPipelinePackageUpload> {
  if (!isUuid(uploadId))
    throw new PipelinePackageServiceError(404, 'Package upload not found');
  return prisma.$transaction(async (tx) => {
    const upload = await tx.pipelinePackageUpload.findFirst({
      where: { externalId: uploadId, ownerUserId },
    });
    if (!upload)
      throw new PipelinePackageServiceError(404, 'Package upload not found');
    if (upload.state === 'COMMITTED' && upload.committedPackageId !== null) {
      const existingPackage = await tx.pipelinePackage.findUniqueOrThrow({
        where: { id: upload.committedPackageId },
      });
      const manifest = asManifest(existingPackage.manifest);
      return {
        uploadId,
        digest: existingPackage.digest,
        package: summarizePipelinePackage(existingPackage.digest, manifest),
      };
    }
    if (upload.expiresAt.getTime() <= Date.now()) {
      await tx.pipelinePackageUpload.update({
        where: { id: upload.id },
        data: { state: 'EXPIRED' },
      });
      throw new PipelinePackageServiceError(
        410,
        'Package upload expired',
        'pipeline_package_upload_expired',
      );
    }
    if (upload.state !== 'PREPARED')
      throw new PipelinePackageServiceError(
        409,
        'Package upload is not prepared',
      );
    const manifest = await validateManifestDigest(
      upload.manifest,
      upload.expectedDigest,
    );
    const requirements = collectPipelinePackageBlobRequirements(manifest);
    const blobs = await tx.capabilityBlob.findMany({
      where: { sha256: { in: [...requirements.keys()] } },
      select: { id: true, sha256: true, size: true, content: true },
    });
    const blobsByHash = new Map(blobs.map((blob) => [blob.sha256, blob]));
    for (const [hash, size] of requirements) {
      const blob = blobsByHash.get(hash);
      if (blob?.size !== size) {
        throw new PipelinePackageServiceError(
          409,
          `Package blob ${hash} is missing`,
          'pipeline_package_blob_missing',
        );
      }
      assertPipelinePackageBlobSafety(
        blob.content,
        manifestBlobRequiresExecutableMode(manifest, hash),
      );
    }
    assertPackageFilesHoldNoSecrets(manifest, blobsByHash, {
      uploadId,
      digest: upload.expectedDigest,
    });
    const packageRow = await tx.pipelinePackage.upsert({
      where: { digest: upload.expectedDigest },
      create: {
        digest: upload.expectedDigest,
        version: PIPELINE_PACKAGE_VERSION,
        pipelineContentHash: manifest.pipelineContentHash,
        manifest: manifest as unknown as Prisma.InputJsonValue,
        createdByUserId: ownerUserId,
      },
      update: {},
    });
    await tx.pipelinePackageBlob.createMany({
      data: [...requirements.keys()].map((hash) => ({
        packageId: packageRow.id,
        blobId: blobsByHash.get(hash)!.id,
      })),
      skipDuplicates: true,
    });
    await tx.pipelinePackageUpload.update({
      where: { id: upload.id },
      data: { state: 'COMMITTED', committedPackageId: packageRow.id },
    });
    return {
      uploadId,
      digest: packageRow.digest,
      package: summarizePipelinePackage(packageRow.digest, manifest),
    };
  });
}

/** Resolve an upload token once, while staging or attaching its durable package pin. */
export async function resolveCommittedPackageUpload(
  tx: Prisma.TransactionClient,
  input: {
    ownerUserId: number;
    committedPackageUploadId?: string;
    expectedDigest?: string;
  },
) {
  if (
    !input.committedPackageUploadId ||
    !isUuid(input.committedPackageUploadId)
  )
    throw new PipelinePackageServiceError(
      400,
      'A committed package upload is required for package distribution',
    );
  const upload = await tx.pipelinePackageUpload.findFirst({
    where: {
      externalId: input.committedPackageUploadId,
      ownerUserId: input.ownerUserId,
      state: 'COMMITTED',
      expiresAt: { gt: new Date() },
      committedPackageId: { not: null },
    },
    include: { committedPackage: true },
  });
  if (!upload?.committedPackage) {
    const expired = await tx.pipelinePackageUpload.findFirst({
      where: {
        externalId: input.committedPackageUploadId,
        ownerUserId: input.ownerUserId,
        state: 'COMMITTED',
        expiresAt: { lte: new Date() },
        committedPackageId: { not: null },
      },
      select: { externalId: true },
    });
    throw new PipelinePackageServiceError(
      400,
      'Committed package upload is invalid or expired',
      expired ? 'pipeline_package_upload_expired' : undefined,
    );
  }
  if (
    input.expectedDigest !== undefined &&
    upload.committedPackage.digest !== input.expectedDigest
  ) {
    throw new PipelinePackageServiceError(
      409,
      'Package digest does not match the owner document',
      'pipeline_package_digest_mismatch',
    );
  }
  return upload.committedPackage;
}

export async function applyCapabilityPackageAttachment(
  tx: Prisma.TransactionClient,
  input: {
    owner: CapabilityPackageOwner;
    ownerUserId: number;
    contentHash?: string;
    expectedDigest?: string;
    distributionMode: PipelineDistributionMode;
    committedPackageUploadId?: string;
  },
): Promise<void> {
  if (input.distributionMode === 'definition_only') {
    if (input.committedPackageUploadId !== undefined)
      throw new PipelinePackageServiceError(
        400,
        'Definition-only shares cannot attach a package upload',
      );
    await OWNER_LINK_TABLES[input.owner.kind].deleteMany(
      tx,
      input.owner.subjectId,
    );
    return;
  }
  const packageRow = await resolveCommittedPackageUpload(tx, input);
  await assertNoMemberSecret(tx, packageRow, input.committedPackageUploadId);
  if (
    input.contentHash !== undefined &&
    packageRow.pipelineContentHash !== input.contentHash
  )
    throw new PipelinePackageServiceError(
      409,
      'Package content hash does not match its owner document',
      'pipeline_package_content_hash_mismatch',
    );
  if (
    input.owner.kind === 'collection' &&
    asManifest(packageRow.manifest).environmentRequirements.some(
      (requirement) => requirement.kind === 'mcp',
    )
  ) {
    throw new PipelinePackageServiceError(
      400,
      'Collections containing MCP servers cannot be shared.',
    );
  }
  await OWNER_LINK_TABLES[input.owner.kind].upsert(
    tx,
    input.owner.subjectId,
    packageRow.id,
  );
}

export async function applyPipelinePackageAttachment(
  tx: Prisma.TransactionClient,
  input: {
    pipelineId: number;
    ownerUserId: number;
    rawPipeline: string;
    distributionMode: PipelineDistributionMode;
    committedPackageUploadId?: string;
  },
): Promise<void> {
  return applyCapabilityPackageAttachment(tx, {
    owner: { kind: 'pipeline', subjectId: input.pipelineId },
    ownerUserId: input.ownerUserId,
    contentHash: hashRawPipeline(input.rawPipeline),
    distributionMode: input.distributionMode,
    ...(input.committedPackageUploadId !== undefined
      ? { committedPackageUploadId: input.committedPackageUploadId }
      : {}),
  });
}

/**
 * An automation binds its package by digest, not by content hash.
 *
 * A pipeline package pins `pipelineContentHash` to the pipeline YAML the
 * server also receives, so both sides can derive the same value. An
 * automation has no such shared preimage: the desktop hashes a local
 * packaging key (the activity's name and raw local action), while the
 * server only ever sees the canonical portable document. Binding those two
 * would also be circular — the document's own content hash covers
 * `capabilityPackage.digest`, which is computed over a manifest that
 * contains `pipelineContentHash`. `expectedDigest` is the exact binding:
 * the document names the package it was built with, and the upload must
 * be that package, owned by this user and still committed.
 */
export async function applyAutomationPackageAttachment(
  tx: Prisma.TransactionClient,
  input: {
    automationId: number;
    ownerUserId: number;
    expectedDigest?: string;
    distributionMode: PipelineDistributionMode;
    committedPackageUploadId?: string;
  },
): Promise<void> {
  return applyCapabilityPackageAttachment(tx, {
    owner: { kind: 'automation', subjectId: input.automationId },
    ownerUserId: input.ownerUserId,
    ...(input.expectedDigest !== undefined
      ? { expectedDigest: input.expectedDigest }
      : {}),
    distributionMode: input.distributionMode,
    ...(input.committedPackageUploadId !== undefined
      ? { committedPackageUploadId: input.committedPackageUploadId }
      : {}),
  });
}

export async function pinCapabilityPackageForPublicShare(
  tx: Prisma.TransactionClient,
  owner: CapabilityPackagePublicShareOwner,
  packageId: number | null,
): Promise<void> {
  const table = PUBLIC_SHARE_LINK_TABLES[owner.kind];
  if (packageId === null) {
    await table.deleteMany(tx, owner.publicShareId);
    return;
  }
  await table.upsert(tx, owner.publicShareId, packageId);
}

export async function pinPipelinePackageForPublicShare(
  tx: Prisma.TransactionClient,
  publicShareId: number,
  packageId: number | null,
): Promise<void> {
  return pinCapabilityPackageForPublicShare(
    tx,
    { kind: 'pipeline', publicShareId },
    packageId,
  );
}

export async function pinAutomationPackageForPublicShare(
  tx: Prisma.TransactionClient,
  publicShareId: number,
  packageId: number | null,
): Promise<void> {
  return pinCapabilityPackageForPublicShare(
    tx,
    { kind: 'automation', publicShareId },
    packageId,
  );
}

export async function getPipelinePackageForUser(
  user: CurrentCanopyApiUser,
  pipelineExternalId: string,
): Promise<PipelinePackageDownload> {
  if (!isUuid(pipelineExternalId))
    throw new PipelinePackageServiceError(404, 'Workflow package not found');
  const pipeline = await prisma.pipeline.findUnique({
    where: { externalId: pipelineExternalId },
    include: { packageLink: { include: { package: true } } },
  });
  if (!pipeline || !canReadPipeline(user, pipeline) || !pipeline.packageLink)
    throw new PipelinePackageServiceError(404, 'Workflow package not found');
  return {
    digest: pipeline.packageLink.package.digest,
    manifest: asManifest(pipeline.packageLink.package.manifest),
  };
}

export async function getAutomationPackageForUser(
  user: CurrentCanopyApiUser,
  automationExternalId: string,
): Promise<PipelinePackageDownload> {
  if (!isUuid(automationExternalId))
    throw new PipelinePackageServiceError(404, 'Automation package not found');
  const automation = await prisma.automation.findUnique({
    where: { externalId: automationExternalId },
    include: {
      ownerOrganizationTeam: { select: { organizationId: true } },
      packageLink: { include: { package: true } },
    },
  });
  if (
    !automation ||
    !canReadSharedResource(user, automation) ||
    !automation.packageLink
  ) {
    throw new PipelinePackageServiceError(404, 'Automation package not found');
  }
  return {
    digest: automation.packageLink.package.digest,
    manifest: asManifest(automation.packageLink.package.manifest),
  };
}

export async function getSkillPackageForUser(
  user: CurrentCanopyApiUser,
  skillExternalId: string,
): Promise<PipelinePackageDownload> {
  if (!isUuid(skillExternalId))
    throw new PipelinePackageServiceError(404, 'Skill package not found');
  const skill = await prisma.customSkill.findUnique({
    where: { externalId: skillExternalId },
    include: {
      ownerOrganizationTeam: { select: { organizationId: true } },
      packageLink: { include: { package: true } },
    },
  });
  if (!skill || !canReadSharedResource(user, skill) || !skill.packageLink) {
    throw new PipelinePackageServiceError(404, 'Skill package not found');
  }
  return {
    digest: skill.packageLink.package.digest,
    manifest: asManifest(skill.packageLink.package.manifest),
  };
}

export async function getSkillPackageBlobForUser(
  user: CurrentCanopyApiUser,
  skillExternalId: string,
  sha256: string,
): Promise<Uint8Array> {
  const download = await getSkillPackageForUser(user, skillExternalId);
  return readPackageBlob(download, sha256, 'Skill package blob not found');
}

export async function getAgentPackageForUser(
  user: CurrentCanopyApiUser,
  agentExternalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(agentExternalId))
    throw new PipelinePackageServiceError(404, 'Agent package not found');
  const agent = await prisma.customAgent.findUnique({
    where: { externalId: agentExternalId },
    include: {
      ownerOrganizationTeam: { select: { organizationId: true } },
      packageLink: { include: { package: true } },
    },
  });
  if (!agent || !canReadSharedResource(user, agent) || !agent.packageLink) {
    throw new PipelinePackageServiceError(404, 'Agent package not found');
  }
  if (!expectedDigest || expectedDigest !== agent.packageLink.package.digest) {
    throw new PipelinePackageServiceError(
      409,
      'Agent package digest does not match the requested pin',
      'pipeline_share_changed',
    );
  }
  return {
    digest: agent.packageLink.package.digest,
    manifest: asManifest(agent.packageLink.package.manifest),
  };
}

export async function getAgentPackageBlobForUser(
  user: CurrentCanopyApiUser,
  agentExternalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getAgentPackageForUser(user, agentExternalId, expectedDigest),
    sha256,
    'Agent package blob not found',
  );
}

export async function getCollectionPackageForUser(
  user: CurrentCanopyApiUser,
  collectionExternalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(collectionExternalId))
    throw new PipelinePackageServiceError(404, 'Collection package not found');
  const collection = await prisma.skillCollection.findUnique({
    where: { externalId: collectionExternalId },
    include: {
      ownerOrganizationTeam: { select: { organizationId: true } },
      packageLink: { include: { package: true } },
    },
  });
  if (
    !collection ||
    !canReadSharedResource(user, collection) ||
    !collection.packageLink
  ) {
    throw new PipelinePackageServiceError(404, 'Collection package not found');
  }
  if (
    !expectedDigest ||
    expectedDigest !== collection.packageLink.package.digest
  ) {
    throw new PipelinePackageServiceError(
      409,
      'Collection package digest does not match the requested pin',
      'pipeline_share_changed',
    );
  }
  return {
    digest: collection.packageLink.package.digest,
    manifest: asManifest(collection.packageLink.package.manifest),
  };
}

export async function getCollectionPackageBlobForUser(
  user: CurrentCanopyApiUser,
  collectionExternalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getCollectionPackageForUser(
      user,
      collectionExternalId,
      expectedDigest,
    ),
    sha256,
    'Collection package blob not found',
  );
}

export async function getPublicSkillPackage(
  skillExternalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(skillExternalId))
    throw new PipelinePackageServiceError(404, 'Skill package not found');
  const skill = await prisma.customSkill.findFirst({
    where: {
      externalId: skillExternalId,
      ...LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: {
      publicShare: {
        select: { packageLink: { include: { package: true } } },
      },
    },
  });
  const packageRow = skill?.publicShare?.packageLink?.package;
  if (!packageRow)
    throw new PipelinePackageServiceError(404, 'Skill package not found');
  // A pin is required, matching the pipeline and automation siblings. Serving
  // "whatever is current" to an unpinned caller would hand them a package the
  // share page never showed them, instead of telling them their pin is stale.
  if (!expectedDigest || expectedDigest !== packageRow.digest)
    throw new PipelinePackageServiceError(
      409,
      'Skill package digest does not match the requested pin',
      'pipeline_share_changed',
    );
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getPublicSkillPackageBlob(
  skillExternalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  const download = await getPublicSkillPackage(skillExternalId, expectedDigest);
  return readPackageBlob(download, sha256, 'Skill package blob not found');
}

export async function getPublicAgentPackage(
  publicShareExternalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(publicShareExternalId))
    throw new PipelinePackageServiceError(404, 'Agent package not found');
  const share = await prisma.customAgentPublicShare.findFirst({
    where: {
      externalId: publicShareExternalId,
      agent: LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: { packageLink: { include: { package: true } } },
  });
  const packageRow = share?.packageLink?.package;
  if (!packageRow)
    throw new PipelinePackageServiceError(404, 'Agent package not found');
  if (!expectedDigest || expectedDigest !== packageRow.digest)
    throw new PipelinePackageServiceError(
      409,
      'Agent package digest does not match the requested pin',
      'pipeline_share_changed',
    );
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getPublicAgentPackageBlob(
  publicShareExternalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getPublicAgentPackage(publicShareExternalId, expectedDigest),
    sha256,
    'Agent package blob not found',
  );
}

export async function getPublicBlueprintPackage(
  externalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(externalId))
    throw new PipelinePackageServiceError(
      404,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} package not found`,
    );
  const share = await prisma.workspaceTemplateShare.findFirst({
    where: { externalId, revokedAt: null, audience: 'PUBLIC' },
    select: { packageLink: { include: { package: true } } },
  });
  const packageRow = share?.packageLink?.package;
  if (!packageRow)
    throw new PipelinePackageServiceError(
      404,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} package not found`,
    );
  if (!expectedDigest || expectedDigest !== packageRow.digest)
    throw new PipelinePackageServiceError(
      409,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} package digest does not match the requested pin`,
      'pipeline_share_changed',
    );
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getBlueprintPackageForUser(
  user: CurrentCanopyApiUser,
  externalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(externalId))
    throw new PipelinePackageServiceError(
      404,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} package not found`,
    );
  const share = await prisma.workspaceTemplateShare.findFirst({
    where: { externalId, revokedAt: null },
    select: {
      audience: true,
      createdByUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
      packageLink: { include: { package: true } },
    },
  });
  const readable =
    share !== null &&
    (share.audience === 'PUBLIC' ||
      canReadSharedResource(user, {
        ownerType: share.audience === 'TEAM' ? 'TEAM' : 'ORGANIZATION',
        createdByUserId: share.createdByUserId,
        ownerOrganizationTeamId: share.ownerOrganizationTeamId,
        ownerOrganizationId: share.ownerOrganizationId,
      }));
  const packageRow = readable ? share.packageLink?.package : null;
  if (!packageRow)
    throw new PipelinePackageServiceError(
      404,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} package not found`,
    );
  if (!expectedDigest || expectedDigest !== packageRow.digest)
    throw new PipelinePackageServiceError(
      409,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} package digest does not match the requested pin`,
      'pipeline_share_changed',
    );
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getBlueprintPackageBlobForUser(
  user: CurrentCanopyApiUser,
  externalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getBlueprintPackageForUser(user, externalId, expectedDigest),
    sha256,
    `${WORKSPACE_TEMPLATE_SHARE_LABEL} package blob not found`,
  );
}

export async function getPublicCollectionPackage(
  externalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(externalId))
    throw new PipelinePackageServiceError(404, 'Collection package not found');
  const collection = await prisma.skillCollection.findFirst({
    where: { externalId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: {
      publicShare: {
        select: { packageLink: { include: { package: true } } },
      },
    },
  });
  const packageRow = collection?.publicShare?.packageLink?.package;
  if (!packageRow)
    throw new PipelinePackageServiceError(404, 'Collection package not found');
  if (!expectedDigest || expectedDigest !== packageRow.digest)
    throw new PipelinePackageServiceError(
      409,
      'Collection package digest does not match the requested pin',
      'pipeline_share_changed',
    );
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getPublicCollectionPackageBlob(
  externalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getPublicCollectionPackage(externalId, expectedDigest),
    sha256,
    'Collection package blob not found',
  );
}

export async function getPublicBlueprintPackageBlob(
  externalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getPublicBlueprintPackage(externalId, expectedDigest),
    sha256,
    `${WORKSPACE_TEMPLATE_SHARE_LABEL} package blob not found`,
  );
}

export async function getCuratedPipelinePackage(
  key: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isCuratedCatalogKey(key))
    throw new PipelinePackageServiceError(
      404,
      'Curated workflow package not found',
    );
  const curated = await prisma.curatedPipeline.findFirst({
    where: {
      key,
      OR: [{ active: true }, { brands: { some: { active: true } } }],
    },
    select: { packageLink: { include: { package: true } } },
  });
  const packageRow = curated?.packageLink?.package;
  if (!packageRow)
    throw new PipelinePackageServiceError(
      404,
      'Curated workflow package not found',
    );
  if (!expectedDigest || expectedDigest !== packageRow.digest)
    throw new PipelinePackageServiceError(
      409,
      'Curated workflow package digest does not match the requested pin',
      'pipeline_share_changed',
    );
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getCuratedPipelinePackageBlob(
  key: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getCuratedPipelinePackage(key, expectedDigest),
    sha256,
    'Curated workflow package blob not found',
  );
}

export async function getCuratedAutomationPackage(
  brand: string,
  key: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isCuratedCatalogKey(key)) {
    throw new PipelinePackageServiceError(
      404,
      'Curated automation package not found',
    );
  }
  const curated = await prisma.curatedAutomation.findFirst({
    where: { key, ...curatedAutomationVisibility(brand) },
    select: { packageLink: { include: { package: true } } },
  });
  const packageRow = curated?.packageLink?.package;
  if (!packageRow) {
    throw new PipelinePackageServiceError(
      404,
      'Curated automation package not found',
    );
  }
  if (!expectedDigest || expectedDigest !== packageRow.digest) {
    throw new PipelinePackageServiceError(
      409,
      'Curated automation package digest does not match the requested pin',
      'automation_share_changed',
    );
  }
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getCuratedAutomationPackageBlob(
  brand: string,
  key: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getCuratedAutomationPackage(brand, key, expectedDigest),
    sha256,
    'Curated automation package blob not found',
  );
}

export async function getPublicBlueprintSkillPackage(
  externalId: string,
  clientKey: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(externalId))
    throw new PipelinePackageServiceError(
      404,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} skill package not found`,
    );
  const link = await prisma.workspaceTemplateShareSkillPackageLink.findFirst({
    where: {
      clientKey,
      share: { externalId, revokedAt: null, audience: 'PUBLIC' },
    },
    include: { package: true },
  });
  if (!link)
    throw new PipelinePackageServiceError(
      404,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} skill package not found`,
    );
  if (!expectedDigest || expectedDigest !== link.package.digest)
    throw new PipelinePackageServiceError(
      409,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} skill package digest does not match the requested pin`,
      'pipeline_share_changed',
    );
  return {
    digest: link.package.digest,
    manifest: asManifest(link.package.manifest),
  };
}

export async function getBlueprintSkillPackageForUser(
  user: CurrentCanopyApiUser,
  externalId: string,
  clientKey: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(externalId))
    throw new PipelinePackageServiceError(
      404,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} skill package not found`,
    );
  const link = await prisma.workspaceTemplateShareSkillPackageLink.findFirst({
    where: { clientKey, share: { externalId, revokedAt: null } },
    include: {
      package: true,
      share: {
        select: {
          audience: true,
          createdByUserId: true,
          ownerOrganizationTeamId: true,
          ownerOrganizationId: true,
        },
      },
    },
  });
  const readable =
    link !== null &&
    (link.share.audience === 'PUBLIC' ||
      canReadSharedResource(user, {
        ownerType: link.share.audience === 'TEAM' ? 'TEAM' : 'ORGANIZATION',
        createdByUserId: link.share.createdByUserId,
        ownerOrganizationTeamId: link.share.ownerOrganizationTeamId,
        ownerOrganizationId: link.share.ownerOrganizationId,
      }));
  if (!link || !readable)
    throw new PipelinePackageServiceError(
      404,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} skill package not found`,
    );
  if (!expectedDigest || expectedDigest !== link.package.digest)
    throw new PipelinePackageServiceError(
      409,
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} skill package digest does not match the requested pin`,
      'pipeline_share_changed',
    );
  return {
    digest: link.package.digest,
    manifest: asManifest(link.package.manifest),
  };
}

export async function getBlueprintSkillPackageBlobForUser(
  user: CurrentCanopyApiUser,
  externalId: string,
  clientKey: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getBlueprintSkillPackageForUser(
      user,
      externalId,
      clientKey,
      expectedDigest,
    ),
    sha256,
    `${WORKSPACE_TEMPLATE_SHARE_LABEL} skill package blob not found`,
  );
}

export async function getPublicBlueprintSkillPackageBlob(
  externalId: string,
  clientKey: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  return readPackageBlob(
    await getPublicBlueprintSkillPackage(externalId, clientKey, expectedDigest),
    sha256,
    `${WORKSPACE_TEMPLATE_SHARE_LABEL} skill package blob not found`,
  );
}

/**
 * Serve one blob, but only if the manifest the caller was authorized for
 * actually references it. Without that check the blob endpoint would be a
 * content-addressed read of any blob in the store for anyone who can reach
 * any package at all.
 */
async function readPackageBlob(
  download: PipelinePackageDownload,
  sha256: string,
  notFoundMessage: string,
): Promise<Uint8Array> {
  if (!collectPipelinePackageBlobRequirements(download.manifest).has(sha256))
    throw new PipelinePackageServiceError(404, notFoundMessage);
  const blob = await prisma.capabilityBlob.findUnique({
    where: { sha256 },
    select: { content: true },
  });
  if (!blob) throw new PipelinePackageServiceError(404, notFoundMessage);
  return blob.content;
}

export async function getPublicPipelinePackage(
  pipelineExternalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(pipelineExternalId))
    throw new PipelinePackageServiceError(404, 'Workflow package not found');
  const pipeline = await prisma.pipeline.findFirst({
    where: {
      externalId: pipelineExternalId,
      ...LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: {
      publicShare: {
        select: { packageLink: { include: { package: true } } },
      },
    },
  });
  const packageRow = pipeline?.publicShare?.packageLink?.package;
  if (!packageRow)
    throw new PipelinePackageServiceError(404, 'Workflow package not found');
  if (!expectedDigest || expectedDigest !== packageRow.digest)
    throw new PipelinePackageServiceError(
      409,
      'This shared workflow changed. Refresh the share page to review the updated contents.',
      'pipeline_share_changed',
    );
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getPublicAutomationPackage(
  publicShareExternalId: string,
  expectedDigest: string | null,
): Promise<PipelinePackageDownload> {
  if (!isUuid(publicShareExternalId))
    throw new PipelinePackageServiceError(404, 'Automation package not found');
  const publicShare = await prisma.automationPublicShare.findFirst({
    where: {
      externalId: publicShareExternalId,
      automation: LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: { packageLink: { include: { package: true } } },
  });
  const packageRow = publicShare?.packageLink?.package;
  if (!packageRow)
    throw new PipelinePackageServiceError(404, 'Automation package not found');
  if (!expectedDigest || expectedDigest !== packageRow.digest)
    throw new PipelinePackageServiceError(
      409,
      'This shared automation changed. Refresh the share page to review the updated contents.',
      'automation_share_changed',
    );
  return {
    digest: packageRow.digest,
    manifest: asManifest(packageRow.manifest),
  };
}

export async function getPipelinePackageBlobForUser(
  user: CurrentCanopyApiUser,
  pipelineExternalId: string,
  sha256: string,
): Promise<Uint8Array> {
  const download = await getPipelinePackageForUser(user, pipelineExternalId);
  if (!collectPipelinePackageBlobRequirements(download.manifest).has(sha256))
    throw new PipelinePackageServiceError(
      404,
      'Workflow package blob not found',
    );
  const blob = await prisma.capabilityBlob.findUnique({
    where: { sha256 },
    select: { content: true },
  });
  if (!blob)
    throw new PipelinePackageServiceError(
      404,
      'Workflow package blob not found',
    );
  return blob.content;
}

export async function getAutomationPackageBlobForUser(
  user: CurrentCanopyApiUser,
  automationExternalId: string,
  sha256: string,
): Promise<Uint8Array> {
  const download = await getAutomationPackageForUser(
    user,
    automationExternalId,
  );
  if (!collectPipelinePackageBlobRequirements(download.manifest).has(sha256))
    throw new PipelinePackageServiceError(
      404,
      'Automation package blob not found',
    );
  const blob = await prisma.capabilityBlob.findUnique({
    where: { sha256 },
    select: { content: true },
  });
  if (!blob)
    throw new PipelinePackageServiceError(
      404,
      'Automation package blob not found',
    );
  return blob.content;
}

export async function getPublicPipelinePackageBlob(
  pipelineExternalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  const download = await getPublicPipelinePackage(
    pipelineExternalId,
    expectedDigest,
  );
  if (!collectPipelinePackageBlobRequirements(download.manifest).has(sha256))
    throw new PipelinePackageServiceError(
      404,
      'Workflow package blob not found',
    );
  const blob = await prisma.capabilityBlob.findUnique({
    where: { sha256 },
    select: { content: true },
  });
  if (!blob)
    throw new PipelinePackageServiceError(
      404,
      'Workflow package blob not found',
    );
  return blob.content;
}

export async function getPublicAutomationPackageBlob(
  publicShareExternalId: string,
  expectedDigest: string | null,
  sha256: string,
): Promise<Uint8Array> {
  const download = await getPublicAutomationPackage(
    publicShareExternalId,
    expectedDigest,
  );
  if (!collectPipelinePackageBlobRequirements(download.manifest).has(sha256))
    throw new PipelinePackageServiceError(
      404,
      'Automation package blob not found',
    );
  const blob = await prisma.capabilityBlob.findUnique({
    where: { sha256 },
    select: { content: true },
  });
  if (!blob)
    throw new PipelinePackageServiceError(
      404,
      'Automation package blob not found',
    );
  return blob.content;
}

export async function collectPipelinePackageGarbage(
  now = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - PACKAGE_GRACE_MS);
  return prisma.$transaction(async (tx) => {
    await tx.sharedContainerStagingSession.updateMany({
      where: {
        packageId: { not: null },
        OR: [
          { status: 'COMMITTED' },
          {
            status: 'OPEN',
            createdAt: {
              lte: new Date(
                now.getTime() - SHARED_CONTAINER_STAGING_SESSION_TTL_MS,
              ),
            },
          },
        ],
      },
      data: { packageId: null },
    });
    const expiredUploads = await tx.pipelinePackageUpload.findMany({
      where: { expiresAt: { lte: now } },
      select: { manifest: true },
    });
    await tx.pipelinePackageUpload.updateMany({
      where: { state: 'PREPARED', expiresAt: { lte: now } },
      data: { state: 'EXPIRED' },
    });
    // Once an upload token has expired it can no longer authorize attachment;
    // retaining it would keep its committed package live forever through the
    // foreign key and defeat the package grace-period collector.
    await tx.pipelinePackageUpload.deleteMany({
      where: { expiresAt: { lte: now } },
    });
    // Every link relation on PipelinePackage must appear here: a package
    // reachable from any subject is live. Every link's `package_id` FK is
    // ON DELETE RESTRICT, so omitting one does not delete bytes out from under
    // a share — the `deleteMany` below aborts this whole transaction on the FK
    // violation, and the collector silently stops reclaiming anything. The
    // package-service test derives the relation list from schema.prisma and
    // fails if one is missing here.
    const packageWhere = {
      createdAt: { lt: cutoff },
      pipelineLinks: { none: {} },
      publicShareLinks: { none: {} },
      automationLinks: { none: {} },
      automationPublicShareLinks: { none: {} },
      skillLinks: { none: {} },
      skillPublicShareLinks: { none: {} },
      agentLinks: { none: {} },
      agentPublicShareLinks: { none: {} },
      collectionLinks: { none: {} },
      collectionPublicShareLinks: { none: {} },
      workspaceTemplateShareLinks: { none: {} },
      workspaceTemplateShareSkillLinks: { none: {} },
      curatedPipelineLinks: { none: {} },
      curatedAutomationLinks: { none: {} },
      committedUploads: { none: {} },
      sharedContainerRevisionLinks: { none: {} },
      sharedContainerStagingSessions: { none: {} },
    } satisfies Prisma.PipelinePackageWhereInput;
    const retiredPackages = await tx.pipelinePackage.findMany({
      where: packageWhere,
      select: { manifest: true },
    });
    const deleted = await tx.pipelinePackage.deleteMany({
      where: packageWhere,
    });
    const candidateHashes = capabilityBlobHashesFromManifests(
      [...expiredUploads, ...retiredPackages].flatMap(({ manifest }) =>
        asManifest(manifest).resources.flatMap((resource) =>
          resource.trees.map((tree) => tree.entries),
        ),
      ),
    );
    await deleteOrphanedCapabilityBlobs(tx, candidateHashes);
    return deleted.count;
  });
}
