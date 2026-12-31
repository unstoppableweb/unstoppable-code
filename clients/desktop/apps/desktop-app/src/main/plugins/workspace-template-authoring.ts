import {
  equivalentShareablePluginRefKeys,
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  serializeSharedWorkspaceTemplateForHash,
  SHARED_WORKSPACE_TEMPLATE_READER_VERSION,
  validateSharedWorkspaceTemplateDocument,
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
  withReviewedRevision,
  type PinnedShareablePluginRef,
  type PublicPluginShareSnapshot,
  type PublicWorkspaceTemplateShareSnapshot,
  type ShareablePluginRef,
  type SharedPluginPublicShareInfo,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { computePluginShareableRef } from '@canopy/execution-engine/plugin-refs';
import type { CoreTemplateShareDocumentBuildSelections } from '@canopy/protocol/canopy-core';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';
import type {
  ChatProjectData,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import type { CollectionConfig } from '@canopy/desktop-shared/types/collections';
import { readCollectionConfig } from '../collections/collection-store';
import {
  loadShareablePluginCatalog,
  portablePluginRef,
  portableSkillRef,
  type ShareablePluginCatalog,
} from './shareable-plugin-resolution';
import {
  mcpSelectionToPortableIdentity,
  portableMcpMetadataLookupOnce,
} from '../mcp/share-requirement';
import {
  buildWorkspaceTemplateDocumentInDaemon,
  resolveReviewedTemplatePinsInDaemon,
} from '../lib/daemon-cowork-chat-project-route';

export interface WorkspaceTemplateAuthoringDependencies {
  loadCatalog(): Promise<ShareablePluginCatalog>;
  loadCollection(id: string): Promise<CollectionConfig | null>;
}

export interface BuiltDesktopWorkspaceTemplateDocument {
  document: SharedWorkspaceTemplateDocument;
  omitted: { mcpServers: boolean; unresolvedRefs: string[] };
}

export interface PortablePluginSelections {
  refs: ShareablePluginRef[];
  mcpServers: Array<{ name: string; catalogId?: string }>;
  unresolved: string[];
}

export function workspaceTemplateModelRequirements(
  defaultModel: string | undefined,
): PipelinePackageEnvironmentRequirement[] {
  const model = defaultModel?.trim();
  if (!model) return [];
  return [
    {
      id: `model:${model}`,
      kind: 'model',
      displayName: model,
      required: true,
      affectedSteps: [],
      setupHint: `Configure access to ${model} before using this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}.`,
    },
  ];
}

export async function mapPluginSelectionsToPortable(
  selections: ChatTabPluginSelections,
  dependencies: Pick<
    WorkspaceTemplateAuthoringDependencies,
    'loadCatalog' | 'loadCollection'
  > = defaultDependencies,
  options: {
    readonly includeMcpServers?: boolean;
  } = {},
): Promise<PortablePluginSelections> {
  const includeMcpServers = options.includeMcpServers !== false;
  const mcpLookup = portableMcpMetadataLookupOnce();
  const collections = await Promise.all(
    selections.collectionIds.map(async (id) => ({
      id,
      collection: await dependencies.loadCollection(id),
    })),
  );
  const skills = new Map(
    selections.skillRefs.map((ref) => [
      `${ref.sourceId}/${ref.skillName}`,
      ref,
    ]),
  );
  const plugins = new Map(
    selections.pluginRefs.map((ref) => [
      `${ref.marketplaceId}/${ref.pluginName}`,
      ref,
    ]),
  );
  const mcpServers = new Map<string, { name: string; catalogId?: string }>();
  for (const ref of includeMcpServers ? (selections.mcpServerRefs ?? []) : []) {
    mcpServers.set(
      ref.serverId,
      await mcpSelectionToPortableIdentity(ref, mcpLookup),
    );
  }
  const unresolved = new Set<string>();
  for (const { id, collection } of collections) {
    if (!collection) {
      unresolved.add(`collection:${id}`);
      continue;
    }
    for (const ref of collection.skills) {
      skills.set(`${ref.sourceId}/${ref.skillName}`, ref);
    }
    for (const ref of collection.plugins) {
      plugins.set(`${ref.marketplaceId}/${ref.pluginName}`, ref);
    }
    for (const ref of includeMcpServers ? collection.mcpServers : []) {
      mcpServers.set(
        ref.serverId,
        await mcpSelectionToPortableIdentity(ref, mcpLookup),
      );
    }
  }
  const catalog = await dependencies.loadCatalog();
  const refs = new Map<string, ShareablePluginRef>();
  for (const ref of Array.from(skills.values())) {
    const portable = portableSkillRef(ref, catalog);
    if (!portable) {
      unresolved.add(`skill:${ref.sourceId}/${ref.skillName}`);
      continue;
    }
    refs.set(getShareablePluginRefKey(portable), portable);
  }
  for (const ref of Array.from(plugins.values())) {
    const portable = portablePluginRef(ref, catalog);
    if (!portable) {
      unresolved.add(`plugin:${ref.marketplaceId}/${ref.pluginName}`);
      continue;
    }
    refs.set(getShareablePluginRefKey(portable), portable);
  }
  return {
    refs: Array.from(refs.values()),
    mcpServers: Array.from(mcpServers.values()),
    unresolved: Array.from(unresolved),
  };
}

function projectTemplateBuildSelections(
  selections: ChatTabPluginSelections,
): CoreTemplateShareDocumentBuildSelections {
  const normalized = normalizePluginSelections(selections);
  return {
    collectionIds: normalized.collectionIds,
    skillRefs: normalized.skillRefs.map(({ sourceId, skillName }) => ({
      sourceId,
      skillName,
    })),
    pluginRefs: normalized.pluginRefs.map(({ marketplaceId, pluginName }) => ({
      marketplaceId,
      pluginName,
    })),
    ...(normalized.mcpServerRefs !== undefined && {
      mcpServerRefs: normalized.mcpServerRefs.map(({ serverId, configId }) => ({
        serverId,
        configId,
      })),
    }),
  };
}

export async function buildDesktopWorkspaceTemplateDocument(
  project: ChatProjectData,
  instructions: string,
): Promise<BuiltDesktopWorkspaceTemplateDocument> {
  return buildWorkspaceTemplateDocumentInDaemon({
    name: project.name,
    ...(project.description !== undefined && {
      description: project.description,
    }),
    ...(project.color !== undefined && { color: project.color }),
    ...(project.startPage !== undefined && {
      startPage: project.startPage,
    }),
    instructions,
    ...(project.defaultPluginSelections !== undefined && {
      defaultPluginSelections: projectTemplateBuildSelections(
        project.defaultPluginSelections,
      ),
    }),
  });
}

function isGitHubPluginRef(
  ref: PinnedShareablePluginRef,
): ref is Extract<
  PinnedShareablePluginRef,
  { type: 'plugin' | 'claude_plugin' }
> {
  return (
    (ref.type === 'plugin' || ref.type === 'claude_plugin') &&
    ref.marketplace.type === 'github'
  );
}

export async function withReviewedTemplatePins(
  document: SharedWorkspaceTemplateDocument,
  dependencies?: Pick<WorkspaceTemplateAuthoringDependencies, 'loadCatalog'>,
): Promise<SharedWorkspaceTemplateDocument> {
  return {
    ...document,
    plugins: await withReviewedPluginPins(
      document.plugins,
      dependencies?.loadCatalog,
    ),
  };
}

export async function withReviewedPluginPins(
  refs: readonly PinnedShareablePluginRef[],
  loadCatalog?: () => Promise<ShareablePluginCatalog>,
): Promise<PinnedShareablePluginRef[]> {
  if (!refs.some(isGitHubPluginRef)) return [...refs];
  if (loadCatalog === undefined) {
    return resolveReviewedTemplatePinsInDaemon(refs);
  }
  const catalog = await loadCatalog();
  const revisions = new Map<string, string | undefined>();
  for (const marketplace of catalog.marketplaces) {
    for (const plugin of marketplace.plugins) {
      const ref = computePluginShareableRef(plugin, marketplace);
      if (ref === undefined) continue;
      const pinned = withReviewedRevision(ref, plugin);
      const revision = 'revision' in pinned ? pinned.revision : undefined;
      for (const key of equivalentShareablePluginRefKeys(ref))
        revisions.set(
          key,
          revisions.has(key) && revisions.get(key) !== revision
            ? undefined
            : revision,
        );
    }
  }
  return refs.map((ref) => {
    if (ref.type !== 'plugin' && ref.type !== 'claude_plugin') return ref;
    const unpinned = { ...ref };
    delete unpinned.revision;
    if (!isGitHubPluginRef(unpinned)) return unpinned;
    const revision = revisions.get(getShareablePluginRefKey(unpinned));
    return revision === undefined ? unpinned : { ...unpinned, revision };
  });
}

function templatePluginPins(
  document: SharedWorkspaceTemplateDocument,
): Map<string, string> {
  const pins = new Map<string, string>();
  for (const ref of document.plugins)
    if (isGitHubPluginRef(ref) && ref.revision !== undefined)
      pins.set(getShareablePluginRefKey(ref), ref.revision);
  return pins;
}

export async function workspaceTemplateShareUpToDate(
  snapshot: Pick<
    PublicWorkspaceTemplateShareSnapshot,
    'template' | 'contentHash' | 'readerVersion'
  >,
  pinnedContentHash: string,
  document: SharedWorkspaceTemplateDocument,
  dependencies?: Pick<WorkspaceTemplateAuthoringDependencies, 'loadCatalog'>,
): Promise<boolean> {
  if (snapshot.contentHash !== pinnedContentHash) return false;
  const served = validateSharedWorkspaceTemplateDocument(snapshot.template, {
    keepPluginPins: true,
  });
  const readable = served.ok
    ? served
    : validateSharedWorkspaceTemplateDocument(snapshot.template);
  if (
    !readable.ok ||
    serializeSharedWorkspaceTemplateForHash(readable.document) !==
      serializeSharedWorkspaceTemplateForHash(document)
  )
    return false;
  if (
    !served.ok ||
    snapshot.readerVersion !== SHARED_WORKSPACE_TEMPLATE_READER_VERSION
  )
    return true;
  let current: SharedWorkspaceTemplateDocument;
  try {
    current = await withReviewedTemplatePins(document, dependencies);
  } catch {
    return true;
  }
  const servedPins = templatePluginPins(served.document);
  for (const [key, revision] of templatePluginPins(current))
    if (servedPins.get(key) !== revision) return false;
  return true;
}

export async function reviewedSharedPluginRef(
  ref: PinnedShareablePluginRef,
  loadCatalog?: () => Promise<ShareablePluginCatalog>,
): Promise<PinnedShareablePluginRef> {
  let unpinned: ShareablePluginRef;
  try {
    unpinned = normalizeShareablePluginRef(ref);
  } catch {
    if (ref.type !== 'plugin' && ref.type !== 'claude_plugin') return ref;
    const copy = { ...ref };
    delete copy.revision;
    return copy;
  }
  const [pinned] = await withReviewedPluginPins([unpinned], loadCatalog).catch(
    () => [unpinned],
  );
  return pinned ?? unpinned;
}

function pluginRefPin(ref: PinnedShareablePluginRef): string | undefined {
  return ref.type === 'plugin' || ref.type === 'claude_plugin'
    ? ref.revision
    : undefined;
}

export async function pluginShareLinkUpToDate(
  link: Pick<SharedPluginPublicShareInfo, 'upToDate' | 'pinnedRefKey'>,
  readSnapshot: () => Promise<
    Pick<PublicPluginShareSnapshot, 'ref' | 'refKey'>
  >,
  loadCatalog?: () => Promise<ShareablePluginCatalog>,
): Promise<boolean> {
  if (!link.upToDate) return false;
  let served: PinnedShareablePluginRef;
  try {
    const snapshot = await readSnapshot();
    if (snapshot.refKey !== link.pinnedRefKey) return true;
    served = normalizePinnedShareablePluginRef(snapshot.ref);
  } catch {
    return true;
  }
  const servedPin = pluginRefPin(served);
  if (servedPin === undefined) return true;
  const pinNow = pluginRefPin(
    await reviewedSharedPluginRef(served, loadCatalog),
  );
  return pinNow === undefined || pinNow === servedPin;
}

const MAX_COLLECTION_PLUGIN_PINS = 256;

export async function reviewedCollectionPluginPins(
  rawCollection: string,
  loadCatalog?: () => Promise<ShareablePluginCatalog>,
): Promise<PinnedShareablePluginRef[] | undefined> {
  let document: unknown;
  try {
    document = JSON.parse(rawCollection);
  } catch {
    return undefined;
  }
  const items: unknown =
    typeof document === 'object' && document !== null
      ? Reflect.get(document, 'items')
      : undefined;
  if (!Array.isArray(items)) return undefined;
  const members: ShareablePluginRef[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    if (Reflect.get(item, 'type') !== 'claude_plugin') continue;
    const marketplace: unknown = Reflect.get(item, 'marketplace');
    const pluginName: unknown = Reflect.get(item, 'plugin_name');
    try {
      members.push(
        normalizeShareablePluginRef({
          type: 'claude_plugin',
          marketplace,
          plugin_name: pluginName,
        }),
      );
    } catch {}
  }
  const pinned = await withReviewedPluginPins(members, loadCatalog).catch(
    () => [],
  );
  const pins = pinned.filter(
    (ref) =>
      ref.type === 'claude_plugin' && 'revision' in ref && !!ref.revision,
  );
  return pins.length > 0 && pins.length <= MAX_COLLECTION_PLUGIN_PINS
    ? pins
    : undefined;
}

const defaultDependencies: WorkspaceTemplateAuthoringDependencies = {
  loadCatalog: loadShareablePluginCatalog,
  async loadCollection(id) {
    return (await readCollectionConfig(id))?.collection ?? null;
  },
};
