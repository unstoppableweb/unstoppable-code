import { createHash } from 'node:crypto';
import {
  CANOPY_COMPATIBILITY_VERSION,
  isPluginMemberInventory,
} from '@canopy/plugin-interop';
import {
  isCapabilityBundleFileTreeEntry,
  skillSharePath,
  type CapabilityBundleFileTreeEntry,
} from '@canopy/protocol';
import {
  computePipelinePackageDigest,
  PIPELINE_PACKAGE_MAX_FILES,
  PIPELINE_PACKAGE_MAX_FILE_BYTES,
  PIPELINE_PACKAGE_MAX_TOTAL_BYTES,
  isSafePipelinePackagePath,
  validatePipelinePackageManifest,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import { prisma } from '@/lib/prisma';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import type { PublicShareDirectoryItem } from '@/lib/public-share-directory';
import type { PublicSkillShareView } from '@/lib/skills/skill-service';
import { extractSkillDependencies } from '@/lib/skills/skill-dependency-extractor';
import { summarizePipelinePackage } from '@/lib/pipelines/pipeline-package-summary';
import { PipelinePackageServiceError } from '@/lib/pipelines/pipeline-package-service';

/** Only the two reviewed publisher seeds opt in to public skill distribution. */
const PUBLISHER_SEEDS = ['anthropic-skills', 'openai-plugins'];
const sha256 = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** Stable across resyncs and environments, independent of replaceable DB rows. */
export function marketplaceSkillId(
  systemKey: string,
  pluginKey: string,
  skillPath: string,
): string {
  const bytes = createHash('sha1')
    .update(Buffer.from('c4b21f52724140d781011623bd0306c2', 'hex'))
    .update(JSON.stringify([systemKey, pluginKey, skillPath]))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface PublisherSkill {
  item: PublicShareDirectoryItem;
  path: string;
  sourceLabel: string;
  sourceUrl: string;
  license: string | null;
  pluginName: string;
  contentHash: string;
  wrapped: boolean;
  entries: CapabilityBundleFileTreeEntry[];
}

/** A read-only projection of operator-confirmed snapshots; never selects a skill. */
async function publisherSkills(brandId: string): Promise<PublisherSkill[]> {
  if (!(await isCloudPluginMarketplacesEnabled())) return [];
  const sources = await prisma.pluginMarketplace.findMany({
    where: {
      ownerType: 'SYSTEM',
      systemKey: { in: PUBLISHER_SEEDS },
      pinnedRevision: { not: null },
      syncStatus: 'SYNCED',
      brands: {
        some: {
          brand: { key: brandId },
          OR: [{ active: true }, { active: null }],
        },
      },
    },
    select: {
      systemKey: true,
      displayName: true,
      plugins: {
        where: {
          syncError: null,
          capabilityMaterializerVersion: CANOPY_COMPATIBILITY_VERSION,
        },
        select: {
          pluginKey: true,
          name: true,
          sourceUrl: true,
          license: true,
          contentHash: true,
          updatedAt: true,
          memberInventory: true,
          claudeTreeManifest: true,
        },
      },
    },
  });
  return sources
    .flatMap((source) =>
      source.plugins.flatMap((plugin): PublisherSkill[] => {
        const tree: unknown = plugin.claudeTreeManifest;
        if (
          !source.systemKey ||
          !plugin.contentHash ||
          !plugin.sourceUrl ||
          !/^https:\/\/github\.com\/(anthropics\/skills|openai\/plugins)\/tree\/[a-f0-9]{40}(?:\/|$)/.test(
            plugin.sourceUrl,
          ) ||
          !isPluginMemberInventory(plugin.memberInventory) ||
          !Array.isArray(tree) ||
          !tree.every(isCapabilityBundleFileTreeEntry)
        )
          return [];
        if (tree.some((entry) => !isSafePipelinePackagePath(entry.path)))
          return [];
        return plugin.memberInventory.skills.flatMap(
          (skill): PublisherSkill[] => {
            if (
              !isSafePipelinePackagePath(skill.path) ||
              !tree.some((entry) => entry.path === `${skill.path}/SKILL.md`)
            )
              return [];
            // OpenAI's multi-skill bundles use ../../references and sibling skills.
            // Preserve their reviewed layout beneath a hidden support directory.
            const wrapped = source.systemKey === 'openai-plugins';
            const entries = wrapped
              ? tree
              : tree.filter((entry) => entry.path.startsWith(`${skill.path}/`));
            if (
              entries.length + (wrapped ? 1 : 0) > PIPELINE_PACKAGE_MAX_FILES ||
              entries.some(
                (entry) => entry.size > PIPELINE_PACKAGE_MAX_FILE_BYTES,
              ) ||
              entries.reduce((sum, entry) => sum + entry.size, 0) >
                PIPELINE_PACKAGE_MAX_TOTAL_BYTES - 4096
            )
              return [];
            const externalId = marketplaceSkillId(
              source.systemKey!,
              plugin.pluginKey,
              skill.path,
            );
            return [
              {
                item: {
                  kind: 'skill',
                  name: skill.name,
                  description: skill.description ?? '',
                  externalId,
                  sharePath: skillSharePath(externalId),
                  sharedAt: plugin.updatedAt.toISOString(),
                  authorUsername: null,
                  viewCount: 0,
                  installCount: 0,
                  sourceLabel: source.displayName,
                },
                path: skill.path,
                sourceLabel: source.displayName,
                sourceUrl: plugin.sourceUrl!,
                license: plugin.license,
                pluginName: plugin.name,
                contentHash: plugin.contentHash!,
                wrapped,
                entries,
              },
            ];
          },
        );
      }),
    )
    .sort(
      (a, b) =>
        a.item.name.localeCompare(b.item.name) ||
        a.item.sharePath.localeCompare(b.item.sharePath),
    );
}

export async function listMarketplaceSkills(
  brandId: string,
  query = '',
): Promise<PublicShareDirectoryItem[]> {
  const normalized = query.trim().toLowerCase();
  return (await publisherSkills(brandId))
    .map((skill) => skill.item)
    .filter((item) =>
      `${item.name}\n${item.description}\n${item.sourceLabel}`
        .toLowerCase()
        .includes(normalized),
    );
}

export interface MarketplaceSkillShare extends PublicSkillShareView {
  publisher: {
    name: string;
    sourceUrl: string;
    license: string | null;
    pluginName: string;
    wrapped: boolean;
    rawSkill: string;
  };
}

async function resolvePackage(brandId: string, externalId: string) {
  // User-created shares use v4 UUIDs; do not query the publisher catalog for them.
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
      externalId,
    )
  )
    return null;
  const skill = (await publisherSkills(brandId)).find(
    (candidate) => candidate.item.externalId === externalId.toLowerCase(),
  );
  if (!skill) return null;
  const metadata = await prisma.capabilityBlob.findMany({
    where: {
      sha256: { in: [...new Set(skill.entries.map((entry) => entry.sha256))] },
    },
    select: { sha256: true, size: true },
  });
  const sizes = new Map(metadata.map((blob) => [blob.sha256, blob.size]));
  if (skill.entries.some((entry) => sizes.get(entry.sha256) !== entry.size))
    return null;
  const main = skill.entries.find(
    (entry) => entry.path === `${skill.path}/SKILL.md`,
  )!;
  const mainBlob = await prisma.capabilityBlob.findUnique({
    where: { sha256: main.sha256 },
    select: { content: true },
  });
  if (
    !mainBlob ||
    mainBlob.content.byteLength !== main.size ||
    sha256(mainBlob.content) !== main.sha256
  )
    return null;
  const contents = new Map<string, Uint8Array>();
  let upstream: string;
  try {
    upstream = new TextDecoder('utf-8', { fatal: true }).decode(
      mainBlob.content,
    );
  } catch {
    return null;
  }
  // Keep upstream frontmatter verbatim, including invocation/tool constraints.
  const frontmatter = /^(---\r?\n[\s\S]*?\r?\n---)(?:\r?\n|$)/.exec(
    upstream,
  )?.[1];
  if (!frontmatter) return null;
  const rawSkill = skill.wrapped
    ? `${frontmatter}\n\nRead \`.upstream/${skill.path}/SKILL.md\` relative to this skill's directory and follow its instructions. Resolve links and script paths relative to that upstream file's directory. The plugin root is \`.upstream/\` relative to this skill's directory. Supporting skill documents are reference material; read them only when needed.\n\nSource: ${skill.sourceUrl}\nReviewed bundle: ${skill.contentHash}\n`
    : upstream;
  const hash = sha256(rawSkill);
  contents.set(hash, new TextEncoder().encode(rawSkill));
  const entries = skill.entries.map((entry) => ({
    ...entry,
    path: skill.wrapped
      ? `.upstream/${entry.path}`
      : entry.path.slice(skill.path.length + 1),
    mode: /(?:^|\/)scripts\/|\.(?:py|sh|bash|js|mjs|cjs|ts|ps1|rb)$/i.test(
      entry.path,
    )
      ? ('execute' as const)
      : ('read' as const),
  }));
  if (skill.wrapped)
    entries.push({
      path: 'SKILL.md',
      sha256: hash,
      size: Buffer.byteLength(rawSkill),
      mode: 'read',
    });
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const manifest: PipelinePackageManifestV1 = {
    version: 1,
    pipelineContentHash: hash,
    resources: [
      {
        id: 'skill',
        kind: 'standalone_skill',
        displayName: skill.item.name,
        sourceLabel: skill.sourceLabel,
        sourceVisibility: 'public',
        invocationKeys: [`/${skill.item.name}`],
        dependencyResourceIds: [],
        trees: [
          {
            provider: 'claude',
            runtimeKind: 'standalone_skill',
            rootName: 'skill',
            entries,
          },
        ],
      },
    ],
    bindings: [{ target: 'subject', resourceIds: ['skill'] }],
    environmentRequirements: [],
    totalFiles: entries.length,
    totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
  };
  if (!validatePipelinePackageManifest(manifest).ok) return null;
  const digest = await computePipelinePackageDigest(manifest);
  // Prefer an explicit identifier in this skill's pinned license file over
  // frontmatter such as "Complete terms in LICENSE.txt". Never borrow a
  // sibling's license or infer a license from an unrecognized document.
  let fileLicense: string | null = null;
  if (!skill.license) {
    const licenseEntry = skill.entries.find((entry) =>
      [
        `${skill.path}/LICENSE`,
        `${skill.path}/LICENSE.txt`,
        `${skill.path}/LICENSE.md`,
      ].includes(entry.path),
    );
    if (licenseEntry) {
      const licenseBlob = await prisma.capabilityBlob.findUnique({
        where: { sha256: licenseEntry.sha256 },
        select: { content: true },
      });
      if (
        licenseBlob?.content.byteLength === licenseEntry.size &&
        sha256(licenseBlob.content) === licenseEntry.sha256
      ) {
        const text = new TextDecoder().decode(licenseBlob.content);
        if (/Apache License\s+Version 2\.0, January 2004/.test(text))
          fileLicense = 'Apache-2.0';
        else if (/\bMIT License\b/.test(text)) fileLicense = 'MIT';
      }
    }
  }
  const sourceSuffix = `/${skill.path.split('/').map(encodeURIComponent).join('/')}`;
  // Anthropic's synthesized rows already point to the selected skill folder.
  // Its marketplace bundles and OpenAI plugin roots still need the member path.
  const skillSourceUrl =
    !skill.wrapped && skill.sourceUrl.endsWith(sourceSuffix)
      ? skill.sourceUrl
      : `${skill.sourceUrl}${sourceSuffix}`;
  const share: MarketplaceSkillShare = {
    pinnedName: skill.item.name,
    pinnedDescription: skill.item.description,
    pinnedRawSkill: rawSkill,
    pinnedContentHash: hash,
    updatedAt: skill.item.sharedAt,
    authorUsername: null,
    pinnedDependencies: extractSkillDependencies(upstream),
    distributionMode: 'package',
    packageClientVersion: 3,
    package: summarizePipelinePackage(digest, manifest),
    publisher: {
      name: skill.sourceLabel,
      sourceUrl: skillSourceUrl,
      license:
        skill.license ??
        fileLicense ??
        /^license:\s*(.+)$/m.exec(upstream)?.[1] ??
        null,
      pluginName: skill.pluginName,
      wrapped: skill.wrapped,
      rawSkill: upstream,
    },
  };
  return { share, digest, manifest, contents };
}

export async function getMarketplaceSkillShare(
  brandId: string,
  externalId: string,
): Promise<MarketplaceSkillShare | null> {
  return (await resolvePackage(brandId, externalId))?.share ?? null;
}

export async function getMarketplaceSkillPackage(
  brandId: string,
  externalId: string,
  expectedDigest: string | null,
) {
  const result = await resolvePackage(brandId, externalId);
  if (!result) return null;
  if (!expectedDigest || expectedDigest !== result.digest)
    throw new PipelinePackageServiceError(
      409,
      'Skill package digest does not match the requested pin',
      'pipeline_share_changed',
    );
  return result;
}

/** Membership and the current pin are checked before touching the shared blob store. */
export async function getMarketplaceSkillBlob(
  brandId: string,
  externalId: string,
  expectedDigest: string | null,
  hash: string,
): Promise<Uint8Array | null> {
  const result = await getMarketplaceSkillPackage(
    brandId,
    externalId,
    expectedDigest,
  );
  if (!result) return null;
  const entry = result.manifest.resources[0]!.trees[0]!.entries.find(
    (file) => file.sha256 === hash,
  );
  if (!entry)
    throw new PipelinePackageServiceError(404, 'Skill package blob not found');
  const generated = result.contents.get(hash);
  if (generated) return generated;
  const blob = await prisma.capabilityBlob.findUnique({
    where: { sha256: hash },
    select: { content: true },
  });
  if (
    !blob ||
    blob.content.byteLength !== entry.size ||
    sha256(blob.content) !== hash
  )
    throw new PipelinePackageServiceError(404, 'Skill package blob not found');
  return new Uint8Array(blob.content);
}
