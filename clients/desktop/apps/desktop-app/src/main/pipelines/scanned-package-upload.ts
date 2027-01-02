import { createHash } from 'node:crypto';
import type { PipelinePackageSummary } from '@canopy/execution-engine/types/pipeline';
import { computePipelinePackageDigestSync } from '@canopy/desktop-shared/node';
import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import {
  CUSTOM_SKILL_SOURCE_ID,
  packagedSkillSecretMessage,
  scanSharedSkillForSecrets,
} from '@canopy/protocol/skills';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  requestCanopyCloudNoContent,
} from '../canopy-cloud/client';
import { SkillSecretDetectedError } from '../sharing/share-operation-result';
import {
  packageUploadInit,
  withPackageVersionNegotiation,
  type PackageUploadRequestOptions,
} from './canopy-server-client';

const UPLOADS_PATH = '/api/v1/pipeline-packages/uploads';

type ReadBlob = (sha256: string) => Uint8Array | Promise<Uint8Array>;

const SCANNED: unique symbol = Symbol('scanned capability package');

export interface ScannedPackage {
  readonly [SCANNED]: true;
}

interface ScannedContent {
  readonly manifest: PipelinePackageManifestV1;
  readonly digest: string;
  readonly blobDigests: ReadonlySet<string>;
  readonly readBlob: ReadBlob;
}

const scannedContents = new WeakMap<ScannedPackage, ScannedContent>();

function assertMatchesDigest(bytes: Uint8Array, sha256: string): void {
  if (createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw new Error(`Package file ${sha256} failed digest verification.`);
}

function assertSkillHoldsNoSecret(skillName: string, rawSkill: string): void {
  const finding = scanSharedSkillForSecrets({
    skillName,
    files: [{ path: 'SKILL.md', text: rawSkill }],
  });
  if (finding !== null)
    throw new SkillSecretDetectedError(
      packagedSkillSecretMessage(finding),
      'prepare',
    );
}

async function assertCustomSkillsHoldNoSecret(
  manifest: PipelinePackageManifestV1,
  readBlob: ReadBlob,
): Promise<void> {
  const checked = new Set<string>();
  for (const resource of manifest.resources) {
    const ref = resource.installedItemRef;
    if (
      resource.kind !== 'standalone_skill' ||
      ref?.kind !== 'skill' ||
      ref.sourceId !== CUSTOM_SKILL_SOURCE_ID
    )
      continue;
    let carriesSkillFile = false;
    for (const tree of resource.trees)
      for (const entry of tree.entries) {
        if (entry.path.toLowerCase() !== 'skill.md') continue;
        carriesSkillFile = true;
        const key = `${ref.skillName}\u0000${entry.sha256}`;
        if (checked.has(key)) continue;
        checked.add(key);
        const bytes = await readBlob(entry.sha256);
        assertSkillHoldsNoSecret(
          ref.skillName,
          new TextDecoder().decode(bytes),
        );
        assertMatchesDigest(bytes, entry.sha256);
      }
    if (!carriesSkillFile) assertSkillHoldsNoSecret(ref.skillName, '');
  }
}

export async function scanCapabilityPackage(
  givenManifest: PipelinePackageManifestV1,
  readBlob: ReadBlob,
): Promise<ScannedPackage> {
  const manifest = structuredClone(givenManifest);
  await assertCustomSkillsHoldNoSecret(manifest, readBlob);
  const scanned: ScannedPackage = Object.freeze({ [SCANNED]: true as const });
  scannedContents.set(scanned, {
    manifest,
    digest: computePipelinePackageDigestSync(manifest),
    blobDigests: new Set(
      manifest.resources.flatMap((resource) =>
        resource.trees.flatMap((tree) =>
          tree.entries.map((entry) => entry.sha256),
        ),
      ),
    ),
    readBlob,
  });
  return scanned;
}

type SendRequest<T> = (options?: PackageUploadRequestOptions) => Promise<T>;

interface ScannedPackageUpload {
  readonly missingBlobs: readonly string[];
  readonly readBlob: (sha256: string) => Promise<SendRequest<void>>;
  readonly commit: SendRequest<{ uploadId: string; digest: string }>;
}

export async function startScannedPackageUpload(
  scanned: ScannedPackage,
  options?: PackageUploadRequestOptions,
): Promise<ScannedPackageUpload> {
  const content = scannedContents.get(scanned);
  if (content === undefined)
    throw new Error('Only a scanned package can be uploaded.');
  const { manifest, digest, blobDigests } = content;
  const prepared = await withPackageVersionNegotiation(
    (headers) =>
      requestCanopyCloudJson<{
        uploadId: string;
        expiresAt: string;
        missingBlobs: string[];
      }>(UPLOADS_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify({ manifest, expectedDigest: digest }),
        ...packageUploadInit(options),
      }),
    !Object.prototype.hasOwnProperty.call(manifest, 'publisherNotes'),
  );
  const uploadPath = `${UPLOADS_PATH}/${encodeURIComponent(prepared.uploadId)}`;
  return {
    missingBlobs: prepared.missingBlobs,
    readBlob: async (sha256) => {
      if (!blobDigests.has(sha256))
        throw new CanopyCloudClientError(
          'invalid-response',
          'Cloud requested an unknown package blob digest.',
        );
      const bytes = Buffer.from(await content.readBlob(sha256));
      assertMatchesDigest(bytes, sha256);
      return (blobOptions) =>
        withPackageVersionNegotiation((headers) =>
          requestCanopyCloudNoContent(
            `${uploadPath}/blobs/${encodeURIComponent(sha256)}`,
            {
              method: 'PUT',
              headers: {
                ...headers,
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(bytes.byteLength),
              },
              body: bytes,
              ...packageUploadInit(blobOptions),
            },
          ),
        );
    },
    commit: (commitOptions) =>
      withPackageVersionNegotiation((headers) =>
        requestCanopyCloudJson<{
          uploadId: string;
          digest: string;
          package: PipelinePackageSummary;
        }>(`${uploadPath}/commit`, {
          method: 'POST',
          headers,
          ...packageUploadInit(commitOptions),
        }),
      ),
  };
}
