import { createHash } from 'node:crypto';
import { isPortableCapabilityBundlePathSegment } from '@canopy/protocol/capability-bundle';
import { CANOPY_COMPATIBILITY_VERSION } from '@canopy/plugin-interop';
import { parseHarnessCompatibility } from '@canopy/protocol/plugins';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { capabilityBlobHashesFromManifests } from '@/lib/capabilities/capability-blob-gc';
import { prisma } from '@/lib/prisma';
import {
  DESKTOP_MARKETPLACE_SOURCE_TYPE,
  type DesktopMarketplaceSourceSpec,
} from './desktop-source';
import { buildMarketplacePluginArtifacts } from './plugin-tree';
import {
  MARKETPLACE_MAX_MATERIALIZED_BYTES,
  MARKETPLACE_MAX_MATERIALIZED_FILES,
  MARKETPLACE_MAX_PLUGINS,
  type MarketplaceSnapshot,
  type StagedMarketplacePlugin,
} from './snapshot-loader';
import {
  MARKETPLACE_MAX_STORED_BLOB_BYTES,
  MARKETPLACE_MAX_STORED_BLOB_OBJECTS,
  MarketplaceBlobQuotaError,
  PluginMarketplaceSyncError,
  prismaPluginMarketplaceSyncStore,
  syncPluginMarketplace,
} from './sync-service';
import {
  findSharedMemberFileCredentialRule,
  packageFileNameSecretMessage,
  packageFileUncheckedMessage,
  pluginSecretMessage,
  SHARED_SKILL_SECRET_DETECTED_CODE,
  type PackageFileOwner,
} from '@canopy/protocol/skills';
import { sharedTextLabelCheck } from '@canopy/protocol/shared-containers';
import { labelSecretRule } from '@canopy/protocol/capability-files';
import { loggerFor } from '@/lib/logger';

export class DesktopPluginError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413 | 422,
    message: string,
    readonly missing?: readonly string[],
    readonly code?:
      | 'plugin_name_taken'
      | typeof SHARED_SKILL_SECRET_DETECTED_CODE,
  ) {
    super(message);
    this.name = 'DesktopPluginError';
  }
}

const SHA256 = /^[a-f0-9]{64}$/;

export interface DesktopPluginFile {
  readonly path: string;
  readonly sha256: string;
  readonly content?: string;
}

export interface DesktopPluginSource {
  readonly id: string;
  readonly label: string;
}

export interface DesktopPluginUpload {
  readonly pluginKey: string;
  readonly source: DesktopPluginSource;
  readonly files: readonly DesktopPluginFile[];
}

function isPortablePath(path: string): boolean {
  const segments = path.split('/');
  return (
    path.length > 0 &&
    path.length <= 1024 &&
    segments.every(
      (segment) =>
        segment !== '' &&
        segment !== '.' &&
        segment !== '..' &&
        isPortableCapabilityBundlePathSegment(segment),
    )
  );
}

export function parseDesktopPluginUpload(body: unknown): DesktopPluginUpload {
  if (!isRecord(body))
    throw new DesktopPluginError(400, 'Send the plugin and its files.');
  const { pluginKey, source, files } = body;
  if (
    typeof pluginKey !== 'string' ||
    pluginKey.length > 128 ||
    !isPortableCapabilityBundlePathSegment(pluginKey)
  )
    throw new DesktopPluginError(400, 'The plugin key is invalid.');
  const sourceId = isRecord(source) ? bounded(source.id, 256) : null;
  const sourceLabel = isRecord(source) ? bounded(source.label, 128) : null;
  if (sourceId === null || sourceLabel === null)
    throw new DesktopPluginError(400, "Name the plugin's local marketplace.");
  if (
    !Array.isArray(files) ||
    files.length === 0 ||
    files.length > MARKETPLACE_MAX_MATERIALIZED_FILES
  )
    throw new DesktopPluginError(400, 'The plugin has no files, or too many.');
  const seen = new Set<string>();
  const parsed = files.map((file: unknown): DesktopPluginFile => {
    if (!isRecord(file))
      throw new DesktopPluginError(400, 'A file entry is invalid.');
    const { path, sha256, content } = file;
    if (typeof path !== 'string' || !isPortablePath(path) || seen.has(path))
      throw new DesktopPluginError(400, 'A file path is invalid or repeated.');
    seen.add(path);
    if (typeof sha256 !== 'string' || !SHA256.test(sha256))
      throw new DesktopPluginError(400, 'A file hash is invalid.');
    if (content !== undefined && typeof content !== 'string')
      throw new DesktopPluginError(400, 'A file content is invalid.');
    return { path, sha256, ...(content === undefined ? {} : { content }) };
  });
  return {
    pluginKey,
    source: { id: sourceId, label: sourceLabel },
    files: parsed,
  };
}

const sha256Of = (content: Buffer): string =>
  createHash('sha256').update(content).digest('hex');

export interface HeldDesktopBlobs {
  sizes(hashes: readonly string[]): Promise<Map<string, number>>;
  read(hashes: readonly string[]): Promise<Map<string, Buffer>>;
}

function heldDesktopBlobs(marketplaceId: number | null): HeldDesktopBlobs {
  let referenced: Promise<Set<string>> | undefined;
  const usable = async (hashes: readonly string[]): Promise<string[]> => {
    referenced ??=
      marketplaceId === null
        ? Promise.resolve(new Set<string>())
        : prisma.marketplacePlugin
            .findMany({
              where: { marketplaceId },
              select: {
                claudeTreeManifest: true,
                codexProjectionManifest: true,
              },
            })
            .then(
              (rows) =>
                new Set(
                  capabilityBlobHashesFromManifests(
                    rows.flatMap((row) => [
                      row.claudeTreeManifest,
                      row.codexProjectionManifest,
                    ]),
                  ),
                ),
            );
    const held = await referenced;
    return [...new Set(hashes)].filter((hash) => held.has(hash));
  };
  return {
    sizes: async (hashes) => {
      const rows = await prisma.capabilityBlob.findMany({
        where: { sha256: { in: await usable(hashes) } },
        select: { sha256: true, size: true },
      });
      return new Map(rows.map((row) => [row.sha256, row.size]));
    },
    read: async (hashes) => {
      const rows = await prisma.capabilityBlob.findMany({
        where: { sha256: { in: await usable(hashes) } },
        select: { sha256: true, content: true },
      });
      return new Map(rows.map((row) => [row.sha256, Buffer.from(row.content)]));
    },
  };
}

export const desktopMarketplaceSourceKey = (apiKeyId: number): string =>
  `desktop:${String(apiKeyId)}`;

const desktopSourceKey = (user: CurrentCanopyApiUser): string =>
  desktopMarketplaceSourceKey(user.apiKeyId);

export async function missingDesktopPluginBlobs(
  user: CurrentCanopyApiUser,
  hashes: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(hashes)].filter((hash) => SHA256.test(hash));
  if (unique.length === 0) return [];
  const marketplace = await prisma.pluginMarketplace.findUnique({
    where: {
      ownerUserId_sourceKey: {
        ownerUserId: user.id,
        sourceKey: desktopSourceKey(user),
      },
    },
    select: { id: true },
  });
  const held = await heldDesktopBlobs(marketplace?.id ?? null).sizes(unique);
  return unique.filter((hash) => !held.has(hash));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bounded(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() !== ''
    ? value.trim().slice(0, max)
    : null;
}

const pluginSecretLog = loggerFor(
  'plugin-marketplaces/desktop-plugin-secret-scan',
);

function assertDesktopPluginHoldsNoSecret(
  pluginKey: string,
  files: ReadonlyMap<string, Buffer>,
): void {
  const refuse = (message: string, path: string, rule: string): never => {
    pluginSecretLog.warn('Desktop plugin upload refused: secret-looking file', {
      path,
      rule,
    });
    throw new DesktopPluginError(
      422,
      message,
      undefined,
      SHARED_SKILL_SECRET_DETECTED_CODE,
    );
  };
  const nameRule = labelSecretRule(pluginKey, sharedTextLabelCheck);
  if (nameRule !== null)
    refuse(
      pluginSecretMessage({
        skillName: '[redacted name]',
        file: '',
        rule: nameRule,
        nameRule,
      }),
      '[redacted name]',
      nameRule,
    );
  const owner: PackageFileOwner = { kind: 'plugin', name: pluginKey };
  for (const path of files.keys()) {
    const rule = labelSecretRule(path, sharedTextLabelCheck);
    if (rule !== null)
      refuse(
        packageFileNameSecretMessage(owner, rule),
        '[redacted path]',
        rule,
      );
  }
  for (const [path, content] of files) {
    const rule = findSharedMemberFileCredentialRule(content);
    if (rule === null) continue;
    refuse(
      rule === 'unreadable'
        ? packageFileUncheckedMessage(owner, path)
        : pluginSecretMessage({ skillName: pluginKey, file: path, rule }),
      path,
      rule,
    );
  }
}

export async function stageDesktopPlugin(
  upload: DesktopPluginUpload,
  held: HeldDesktopBlobs,
): Promise<{
  row: StagedMarketplacePlugin;
  blobs: MarketplaceSnapshot['blobs'];
}> {
  const files = new Map<string, Buffer>();
  const absent: string[] = [];
  for (const file of upload.files) {
    if (file.content === undefined) {
      absent.push(file.sha256);
      continue;
    }
    const content = Buffer.from(file.content, 'base64');
    if (sha256Of(content) !== file.sha256)
      throw new DesktopPluginError(
        400,
        `The content of ${file.path} does not match its hash.`,
      );
    files.set(file.path, content);
  }
  if (absent.length > 0) {
    const sizes = await held.sizes(absent);
    const unsized = [...new Set(absent)].filter((hash) => !sizes.has(hash));
    if (unsized.length > 0)
      throw new DesktopPluginError(
        409,
        'Some files must be sent again.',
        unsized,
      );
    let size = 0;
    for (const content of files.values()) size += content.byteLength;
    for (const file of upload.files)
      if (file.content === undefined) size += sizes.get(file.sha256) ?? 0;
    if (size > MARKETPLACE_MAX_MATERIALIZED_BYTES)
      throw new DesktopPluginError(413, 'The plugin is too large to upload.');
    const stored = await held.read(absent);
    const missing = [...new Set(absent)].filter((hash) => !stored.has(hash));
    if (missing.length > 0)
      throw new DesktopPluginError(
        409,
        'Some files must be sent again.',
        missing,
      );
    for (const file of upload.files)
      if (file.content === undefined)
        files.set(file.path, stored.get(file.sha256) ?? Buffer.alloc(0));
  }
  const total = [...files.values()].reduce(
    (sum, content) => sum + content.byteLength,
    0,
  );
  if (total > MARKETPLACE_MAX_MATERIALIZED_BYTES)
    throw new DesktopPluginError(413, 'The plugin is too large to upload.');
  assertDesktopPluginHoldsNoSecret(upload.pluginKey, files);

  let resolvedManifest: Record<string, unknown> | undefined;
  const manifestFile = files.get('.claude-plugin/plugin.json');
  if (manifestFile !== undefined) {
    try {
      const parsed: unknown = JSON.parse(manifestFile.toString('utf8'));
      if (isRecord(parsed)) resolvedManifest = parsed;
    } catch {
      throw new DesktopPluginError(400, "The plugin's manifest is not JSON.");
    }
  }
  let built: ReturnType<typeof buildMarketplacePluginArtifacts>;
  try {
    built = buildMarketplacePluginArtifacts({
      pluginKey: upload.pluginKey,
      categories: [],
      fallbackDescription: '',
      fallbackVersion: null,
      fallbackAuthor: null,
      files,
      ...(resolvedManifest === undefined ? {} : { resolvedManifest }),
      format: 'claude',
    });
  } catch (error) {
    throw new DesktopPluginError(
      400,
      error instanceof Error ? error.message : 'The plugin is invalid.',
    );
  }
  return {
    row: {
      ...built.listing,
      pluginKey: upload.pluginKey,
      name: bounded(resolvedManifest?.name, 128) ?? upload.pluginKey,
      description: bounded(resolvedManifest?.description, 4096) ?? '',
      version: bounded(resolvedManifest?.version, 64),
      author: isRecord(resolvedManifest?.author)
        ? resolvedManifest.author
        : null,
      categories: [],
      contentHash: built.contentHash,
      harnessCompatibility: undefined,
      capabilityMaterializerVersion: CANOPY_COMPATIBILITY_VERSION,
      memberInventory: built.artifacts.memberInventory,
      claudeTreeManifest: built.artifacts.claudeTree.entries,
      codexProjectionManifest: built.artifacts.codexTree.entries,
      skillAudit: {},
      ...built.flags,
      hooksStripped: built.hooksStripped,
      syncError: null,
      sourceUrl: null,
      desktopSource: { id: upload.source.id, label: upload.source.label },
      license: bounded(resolvedManifest?.license, 128),
    },
    blobs: built.artifacts.blobs,
  };
}

async function desktopMarketplace(
  user: CurrentCanopyApiUser,
): Promise<{ id: number; externalId: string }> {
  if (user.apiKeySource !== 'OAUTH_DESKTOP')
    throw new DesktopPluginError(
      403,
      'Only a signed-in desktop can upload its plugins.',
    );
  const key = await prisma.userApiKey.findUnique({
    where: { id: user.apiKeyId },
    select: { name: true, userId: true },
  });
  if (key === null || key.userId !== user.id)
    throw new DesktopPluginError(403, 'This desktop key is not yours.');
  const sourceKey = desktopSourceKey(user);
  const deviceLabel = key.name.slice(0, 96) || 'This desktop';
  const source: DesktopMarketplaceSourceSpec = {
    type: DESKTOP_MARKETPLACE_SOURCE_TYPE,
    deviceLabel,
  };
  return prisma.pluginMarketplace.upsert({
    where: { ownerUserId_sourceKey: { ownerUserId: user.id, sourceKey } },
    update: {},
    create: {
      displayName: deviceLabel,
      sourceSpec: { ...source },
      sourceKey,
      ownerType: 'USER',
      ownerUserId: user.id,
      createdByUserId: user.id,
      hostApiKeyId: user.apiKeyId,
    },
    select: { id: true, externalId: true },
  });
}

async function currentPlugins(
  marketplaceId: number,
): Promise<StagedMarketplacePlugin[]> {
  const rows = await prisma.marketplacePlugin.findMany({
    where: { marketplaceId },
    orderBy: { pluginKey: 'asc' },
  });
  return rows.map((row) => ({
    pluginKey: row.pluginKey,
    name: row.name,
    description: row.description,
    tryNowPrompt: row.tryNowPrompt,
    version: row.version,
    author: isRecord(row.author) ? row.author : null,
    categories: row.categories,
    homepage: row.homepage,
    logoUrl: row.logoUrl,
    logoPath: row.logoPath,
    authorName: row.authorName,
    readme: row.readme,
    readmeTruncated: row.readmeTruncated,
    contentHash: row.contentHash,
    harnessCompatibility: parseHarnessCompatibility(row.harnessCompatibility),
    retainedHarnessCompatibility: row.harnessCompatibility,
    capabilityMaterializerVersion: row.capabilityMaterializerVersion,
    memberInventory: row.memberInventory,
    claudeTreeManifest: row.claudeTreeManifest,
    codexProjectionManifest: row.codexProjectionManifest,
    skillAudit: row.skillAudit,
    hasSkills: row.hasSkills,
    hasCommands: row.hasCommands,
    hasAgents: row.hasAgents,
    mcpOnly: row.mcpOnly,
    hooksStripped: row.hooksStripped,
    syncError: row.syncError,
    sourceUrl: row.sourceUrl,
    license: row.license,
    desktopSource:
      row.desktopSourceId === null
        ? null
        : { id: row.desktopSourceId, label: row.desktopSourceLabel ?? '' },
  }));
}

const pluginListing = (plugins: readonly StagedMarketplacePlugin[]): string =>
  plugins
    .map((plugin) => `${plugin.pluginKey}:${plugin.contentHash ?? ''}`)
    .join('\n');

const setListing = (plugins: readonly StagedMarketplacePlugin[]): string =>
  plugins
    .map(
      (plugin) =>
        `${plugin.pluginKey}:${plugin.contentHash ?? ''}:${plugin.desktopSource?.id ?? ''}`,
    )
    .join('\n');

const superseded = (): DesktopPluginError =>
  new DesktopPluginError(409, 'Another change landed first. Try again.');

async function promoteDesktopSnapshot(
  marketplaceId: number,
  displayName: string,
  pluginKey: string,
  current: StagedMarketplacePlugin[],
  added: StagedMarketplacePlugin | null,
  blobs: MarketplaceSnapshot['blobs'],
): Promise<void> {
  const kept = current.filter((plugin) => plugin.pluginKey !== pluginKey);
  const plugins = (added === null ? kept : [...kept, added]).sort((a, b) =>
    a.pluginKey.localeCompare(b.pluginKey),
  );
  const revision = createHash('sha256')
    .update(pluginListing(plugins))
    .digest('hex');
  try {
    const result = await syncPluginMarketplace(
      prismaPluginMarketplaceSyncStore(),
      marketplaceId,
      { confirm: true, expectedRevision: revision },
      {
        uploadedSnapshot: async () => {
          if (
            setListing(await currentPlugins(marketplaceId)) !==
            setListing(current)
          )
            throw superseded();
          return { revision, displayName, plugins, blobs };
        },
      },
    );
    if (!result.applied) throw superseded();
  } catch (error) {
    if (error instanceof PluginMarketplaceSyncError && error.status === 409)
      throw superseded();
    if (error instanceof MarketplaceBlobQuotaError)
      throw new DesktopPluginError(
        413,
        "This desktop's uploaded plugins are too large together.",
      );
    throw error;
  }
}

async function assertDesktopBlobQuota(
  plugins: readonly StagedMarketplacePlugin[],
  blobs: MarketplaceSnapshot['blobs'],
): Promise<void> {
  const hashes = new Set(
    capabilityBlobHashesFromManifests(
      plugins.flatMap((plugin) => [
        plugin.claudeTreeManifest,
        plugin.codexProjectionManifest,
      ]),
    ),
  );
  for (const blob of blobs) hashes.add(blob.sha256);
  const sizes = new Map(blobs.map((blob) => [blob.sha256, blob.size]));
  const tooLarge = (): DesktopPluginError =>
    new DesktopPluginError(
      413,
      "This desktop's uploaded plugins are too large together.",
    );
  if (hashes.size > MARKETPLACE_MAX_STORED_BLOB_OBJECTS) throw tooLarge();
  const unsized = [...hashes].filter((hash) => !sizes.has(hash));
  if (unsized.length > 0)
    for (const row of await prisma.capabilityBlob.findMany({
      where: { sha256: { in: unsized } },
      select: { sha256: true, size: true },
    }))
      sizes.set(row.sha256, row.size);
  if (unsized.some((hash) => !sizes.has(hash))) throw superseded();
  let bytes = 0;
  for (const hash of hashes) bytes += sizes.get(hash) ?? 0;
  if (bytes > MARKETPLACE_MAX_STORED_BLOB_BYTES) throw tooLarge();
}

export async function publishDesktopPlugin(
  user: CurrentCanopyApiUser,
  upload: DesktopPluginUpload,
): Promise<{
  marketplaceId: string;
  pluginKey: string;
  contentHash: string | null;
  hooksStripped: boolean;
}> {
  const marketplace = await desktopMarketplace(user);
  const staged = await stageDesktopPlugin(
    upload,
    heldDesktopBlobs(marketplace.id),
  );
  const current = await currentPlugins(marketplace.id);
  const existing = current.find(
    (plugin) => plugin.pluginKey === upload.pluginKey,
  );
  if (existing !== undefined && existing.desktopSource?.id !== upload.source.id)
    throw new DesktopPluginError(
      409,
      `A plugin named ${upload.pluginKey} from ${existing.desktopSource?.label || 'another marketplace'} is already in your cloud marketplace. Remove it first or rename this one.`,
      undefined,
      'plugin_name_taken',
    );
  if (existing === undefined && current.length + 1 > MARKETPLACE_MAX_PLUGINS)
    throw new DesktopPluginError(
      413,
      'This desktop has uploaded too many plugins.',
    );
  await assertDesktopBlobQuota(
    [
      ...current.filter((plugin) => plugin.pluginKey !== upload.pluginKey),
      staged.row,
    ],
    staged.blobs,
  );
  const key = await prisma.userApiKey.findUnique({
    where: { id: user.apiKeyId },
    select: { name: true },
  });
  await promoteDesktopSnapshot(
    marketplace.id,
    key?.name.slice(0, 96) || 'This desktop',
    upload.pluginKey,
    current,
    staged.row,
    staged.blobs,
  );
  return {
    marketplaceId: marketplace.externalId,
    pluginKey: upload.pluginKey,
    contentHash: staged.row.contentHash,
    hooksStripped: staged.row.hooksStripped,
  };
}

export async function removeDesktopPlugin(
  user: CurrentCanopyApiUser,
  pluginKey: string,
): Promise<void> {
  const marketplace = await desktopMarketplace(user);
  const current = await currentPlugins(marketplace.id);
  if (!current.some((plugin) => plugin.pluginKey === pluginKey))
    throw new DesktopPluginError(404, 'Plugin not found.');
  const key = await prisma.userApiKey.findUnique({
    where: { id: user.apiKeyId },
    select: { name: true },
  });
  await promoteDesktopSnapshot(
    marketplace.id,
    key?.name.slice(0, 96) || 'This desktop',
    pluginKey,
    current,
    null,
    [],
  );
}
