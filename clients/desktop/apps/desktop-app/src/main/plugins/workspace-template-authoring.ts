import {
  equivalentShareablePluginRefKeys,
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  MAX_WORKSPACE_TEMPLATE_MCP_SERVER_REFS,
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
  type SharedWorkspaceTemplateCustomSkill,
  type SharedWorkspaceTemplateDocument,
  type WorkspaceTemplateMcpServerRef,
} from '@canopy/protocol';
import type { AccountMcpConnection } from '@canopy/execution-engine/types/mcp-servers';
import { computePluginShareableRef } from '@canopy/execution-engine/plugin-refs';
import { accountMcpConnectionForRef } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { loadAccountMcpRefConnections } from '../mcp/account-catalog';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';
import type {
  ChatProjectData,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import type { CollectionConfig } from '@canopy/desktop-shared/types/collections';
import { readCollectionConfig } from '../collections/collection-store';
import { readRawSkill } from '../skills/skill-service';
import { CUSTOM_SOURCE_ID } from '../skills/paths';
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

export interface WorkspaceTemplateAuthoringDependencies {
  loadCatalog(): Promise<ShareablePluginCatalog>;
  loadCollection(id: string): Promise<CollectionConfig | null>;
  readRawSkill(id: string): Promise<string>;
  loadAccountConnections(): Promise<AccountMcpConnection[] | null>;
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
    /** False for a caller that drops `mcpServers`, so it reads no index. */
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

export async function buildDesktopWorkspaceTemplateDocument(
  project: ChatProjectData,
  instructions: string,
  dependencies: WorkspaceTemplateAuthoringDependencies = defaultDependencies,
): Promise<BuiltDesktopWorkspaceTemplateDocument> {
  const selections = project.defaultPluginSelections ?? {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  const collections = await Promise.all(
    selections.collectionIds.map(async (id) => ({
      id,
      collection: await dependencies.loadCollection(id),
    })),
  );
  const skillSelections = new Map(
    selections.skillRefs.map((ref) => [
      `${ref.sourceId}/${ref.skillName}`,
      ref,
    ]),
  );
  const pluginSelections = new Map(
    selections.pluginRefs.map((ref) => [
      `${ref.marketplaceId}/${ref.pluginName}`,
      ref,
    ]),
  );
  const unresolved = new Set<string>();
  const selectedMcpServers = [...(selections.mcpServerRefs ?? [])];
  for (const { id, collection } of collections) {
    if (!collection) {
      unresolved.add(`collection:${id}`);
      continue;
    }
    for (const ref of collection.skills) {
      skillSelections.set(`${ref.sourceId}/${ref.skillName}`, ref);
    }
    for (const ref of collection.plugins) {
      pluginSelections.set(`${ref.marketplaceId}/${ref.pluginName}`, ref);
    }
    selectedMcpServers.push(...collection.mcpServers);
  }
  // Account servers travel by server key; device servers stay on the device.
  const accountConnections =
    selectedMcpServers.length > 0
      ? ((await dependencies.loadAccountConnections()) ?? [])
      : [];
  const mcpServerRefs = new Map<string, WorkspaceTemplateMcpServerRef>();
  let deviceMcpServers = false;
  for (const ref of selectedMcpServers) {
    const connection = accountMcpConnectionForRef(ref, accountConnections);
    if (
      !connection ||
      (!mcpServerRefs.has(connection.id) &&
        mcpServerRefs.size >= MAX_WORKSPACE_TEMPLATE_MCP_SERVER_REFS)
    ) {
      deviceMcpServers = true;
      continue;
    }
    mcpServerRefs.set(connection.id, {
      serverId: connection.serverKey,
      configId: connection.configId,
    });
  }

  const catalog = await dependencies.loadCatalog();
  const plugins = new Map<string, ShareablePluginRef>();
  const customSkills = new Map<string, SharedWorkspaceTemplateCustomSkill>();
  for (const ref of Array.from(skillSelections.values())) {
    const localKey = `${ref.sourceId}/${ref.skillName}`;
    if (ref.sourceId === CUSTOM_SOURCE_ID) {
      try {
        customSkills.set(localKey, {
          clientKey: localKey,
          name: ref.skillName,
          rawSkill: await dependencies.readRawSkill(localKey),
        });
      } catch {
        unresolved.add(`skill:${localKey}`);
      }
      continue;
    }
    const portable = portableSkillRef(ref, catalog);
    if (!portable) {
      unresolved.add(`skill:${localKey}`);
      continue;
    }
    plugins.set(getShareablePluginRefKey(portable), portable);
  }

  for (const ref of Array.from(pluginSelections.values())) {
    const portable = portablePluginRef(ref, catalog);
    if (!portable || portable.type === 'codex_plugin') {
      unresolved.add(`plugin:${ref.marketplaceId}/${ref.pluginName}`);
      continue;
    }
    plugins.set(getShareablePluginRefKey(portable), portable);
  }

  return {
    document: {
      version: 2,
      name: project.name,
      description: project.description ?? '',
      ...(project.color === undefined ? {} : { color: project.color }),
      instructions,
      plugins: Array.from(plugins.values()),
      customSkills: Array.from(customSkills.values()),
      starterPrompts: [],
      ...(project.startPage === undefined
        ? {}
        : { startPage: project.startPage }),
      ...(mcpServerRefs.size > 0
        ? { mcpServerRefs: Array.from(mcpServerRefs.values()) }
        : {}),
    },
    omitted: {
      mcpServers: deviceMcpServers,
      unresolvedRefs: Array.from(unresolved),
    },
  };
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

/**
 * CAN-10044 rule W3: `document` with each GitHub plugin pinned to the commit
 * this computer reviewed, read from its own catalog and never from the
 * renderer that built the document. A ref is pinned only when every catalog
 * row under its key (or its twin's) gives the same commit; otherwise it stays
 * unpinned.
 */
export async function withReviewedTemplatePins(
  document: SharedWorkspaceTemplateDocument,
  dependencies: Pick<
    WorkspaceTemplateAuthoringDependencies,
    'loadCatalog'
  > = defaultDependencies,
): Promise<SharedWorkspaceTemplateDocument> {
  return {
    ...document,
    plugins: await withReviewedPluginPins(
      document.plugins,
      dependencies.loadCatalog,
    ),
  };
}

/**
 * CAN-10044 rules W3 and A3, in one place: each GitHub ref takes the commit
 * every catalog row with its key (or its twin's) agrees on; a ref whose rows
 * have no reviewed copy or disagree stays unpinned. Pins come only from this
 * computer's catalog, never from the refs' own `revision`.
 */
export async function withReviewedPluginPins(
  refs: readonly PinnedShareablePluginRef[],
  loadCatalog: () => Promise<ShareablePluginCatalog> = () =>
    defaultDependencies.loadCatalog(),
): Promise<PinnedShareablePluginRef[]> {
  if (!refs.some(isGitHubPluginRef)) return [...refs];
  const catalog = await loadCatalog();
  // Each key's agreed commit; `undefined` when a row has none or rows differ.
  const revisions = new Map<string, string | undefined>();
  for (const marketplace of catalog.marketplaces) {
    for (const plugin of marketplace.plugins) {
      const ref = computePluginShareableRef(plugin, marketplace);
      if (ref === undefined) continue;
      const pinned = withReviewedRevision(ref, plugin);
      const revision = 'revision' in pinned ? pinned.revision : undefined;
      // Under its twin's key too: a document may name it either way.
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

/** Each pinned GitHub ref's commit, by its key. */
function templatePluginPins(
  document: SharedWorkspaceTemplateDocument,
): Map<string, string> {
  const pins = new Map<string, string>();
  for (const ref of document.plugins)
    if (isGitHubPluginRef(ref) && ref.revision !== undefined)
      pins.set(getShareablePluginRefKey(ref), ref.revision);
  return pins;
}

/**
 * CAN-10044 rules U2 and U3: whether a template share still matches what
 * this computer would publish. The content hash and the pin-free (reader 1)
 * projection must match `document`, the renderer's unpinned document, as
 * before. Only when the web said it served pins (`readerVersion` 2) must
 * every pin this computer would publish now (`withReviewedTemplatePins`, the
 * same function publish uses) be served with the same commit. A served pin
 * this computer can't give, a catalog that can't be read, or a served
 * template this build can't read with pins leave today's answer.
 */
export async function workspaceTemplateShareUpToDate(
  snapshot: Pick<
    PublicWorkspaceTemplateShareSnapshot,
    'template' | 'contentHash' | 'readerVersion'
  >,
  pinnedContentHash: string,
  document: SharedWorkspaceTemplateDocument,
  dependencies: Pick<
    WorkspaceTemplateAuthoringDependencies,
    'loadCatalog'
  > = defaultDependencies,
): Promise<boolean> {
  if (snapshot.contentHash !== pinnedContentHash) return false;
  const served = validateSharedWorkspaceTemplateDocument(snapshot.template, {
    keepPluginPins: true,
  });
  // A served pin this build can't read: its pin-free copy is compared.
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

/**
 * CAN-10044 rule L1: a plugin link's ref pinned to the commit this computer
 * reviewed (rule W3/A3 above). A pin the renderer's ref carries is dropped
 * first; a ref that won't normalize goes as it is, for the server to refuse,
 * and a catalog that can't be read publishes unpinned.
 */
export async function reviewedSharedPluginRef(
  ref: PinnedShareablePluginRef,
  loadCatalog?: () => Promise<ShareablePluginCatalog>,
): Promise<PinnedShareablePluginRef> {
  let unpinned: ShareablePluginRef;
  try {
    unpinned = normalizeShareablePluginRef(ref);
  } catch {
    // Never the renderer's own pin, even on a ref only a newer server reads.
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

/** A plugin ref's pinned commit; a skill or a Codex plugin has none. */
function pluginRefPin(ref: PinnedShareablePluginRef): string | undefined {
  return ref.type === 'plugin' || ref.type === 'claude_plugin'
    ? ref.revision
    : undefined;
}

/**
 * CAN-10134 rule P1: whether a plugin's public link still pins what this
 * computer would publish. The web's answer stands unless the link serves a
 * pin (a reader 2 snapshot of the same plugin key) and this computer would
 * pin that plugin to a different commit now (`reviewedSharedPluginRef`, the
 * same function publish uses). It only ever turns `true` into `false`: an
 * older web that serves no pins, an unpinned link, a snapshot or catalog that
 * can't be read, or no agreed reviewed commit here leave the web's answer.
 */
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
    // The link changed between the two reads: the next read decides.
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

/**
 * CAN-10044 rule C1: the commits main's catalog reviewed for a shared
 * Collection's GitHub `claude_plugin` members, read from the write's own
 * `rawCollection`. Each member is read unpinned first, so a renderer's
 * `revision` never survives. An unreadable document or catalog gives none:
 * the share publishes unpinned, as before.
 */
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
    } catch {
      // The cloud refuses a member it can't read; it carries no pin here.
    }
  }
  const pinned = await withReviewedPluginPins(members, loadCatalog).catch(
    () => [],
  );
  const pins = pinned.filter(
    (ref) =>
      ref.type === 'claude_plugin' && 'revision' in ref && !!ref.revision,
  );
  // The wire takes at most 256 (rule C2): a larger Collection shares unpinned.
  return pins.length > 0 && pins.length <= MAX_COLLECTION_PLUGIN_PINS
    ? pins
    : undefined;
}

const defaultDependencies: WorkspaceTemplateAuthoringDependencies = {
  loadCatalog: loadShareablePluginCatalog,
  async loadCollection(id) {
    return (await readCollectionConfig(id))?.collection ?? null;
  },
  readRawSkill,
  loadAccountConnections: () => loadAccountMcpRefConnections(),
};
