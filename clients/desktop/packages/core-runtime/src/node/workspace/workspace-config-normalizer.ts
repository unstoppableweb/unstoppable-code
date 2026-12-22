import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import { ownedMcpScopeFills } from '@canopy/protocol/canopy-core';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  CloudProjectBindingSchema,
  type CloudProjectBinding,
} from '@canopy/protocol/memory-sync';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import { normalizeWorkspacePlanDetection } from '@canopy/protocol/plan-detection';
import { validateWorkspaceTemplateStarterPrompts } from '@canopy/protocol/workspace-templates';
import { personalCatalogIdSchema } from '@canopy/protocol/personal-catalog-id';
import {
  w5NamedUnreadable,
  type PersistedFileAuthority,
  type W5NamedUnreadableError,
} from '../w5/file-store';
import type { WorkspaceManifestRead } from '../w5/workspace-manifest-repository';
import type {
  WorkspaceManifestKey,
  WorkspaceManifestRepositoryKey,
} from '../w5/workspace-metadata/manifest-keys';
import { normalizeLegacyScriptFields } from '../script/legacy-script-fields';
import { normalizeSuppressedRepoIds } from './source-overlay';
import {
  normalizeWorkspaceOwner,
  normalizeWorkspaceOwnershipTransfer,
} from './workspace-owner-normalization';
import { normalizeWorkspaceDetachedOwner } from './workspace-detached-owner';
import { normalizePluginSelectionTombstones } from './plugin-selection-tombstones';
import { recordedWorktreeCheckoutRoot } from './worktree-checkout-location';
import type {
  ChatHookAction,
  CommandHookAction,
  CoworkWorkspaceSettings,
  HookAction,
  HookInputMap,
  HookOverrides,
  PipelineHookAction,
  StandaloneProjectPreset,
  WorkspaceConfigFile,
  WorkspaceRepoData,
} from './workspace-config-types';

/*
 * CAN-8809: a workspace manifest normalized as Electron main reads it, for
 * main and the core daemon alike. Moved here from apps/desktop-app main
 * lib/workspace-persistence.ts. What core-runtime can't import, the hook map
 * and plugin selection normalizers, comes through the required port.
 */

type RawWorkspaceRepoData = Partial<
  Record<WorkspaceManifestRepositoryKey, unknown>
>;

type RawWorkspaceConfigFile = Partial<Record<WorkspaceManifestKey, unknown>>;

const DEFAULT_WORKSPACE_CONFIG: WorkspaceConfigFile = {
  version: 1,
  type: 'multi-repo',
  repos: [],
  alwaysShow: true,
};

/**
 * The `core.workspace.update` manifest fields as stored, before the read
 * replaces a missing or malformed value with its default.
 */
export type StoredWorkspaceManifestFields = Readonly<
  Partial<Record<'itemSortMode' | 'alwaysShow' | 'startPage', unknown>>
>;

interface WorkspaceConfigDetail {
  config: WorkspaceConfigFile;
  authority: PersistedFileAuthority;
  ownerMalformed: boolean;
  memoryMalformed: boolean;
  /** Present only when `authority` is `ok`. */
  storedFields?: StoredWorkspaceManifestFields;
  /** The named reason an unreadable manifest could not be read (CAN-5531, CAN-5542). */
  unserved?: W5NamedUnreadableError;
}

/**
 * `cloudBinding` (CAN-5190) is deliberately not a known manifest key: every
 * config writer, of this version or any other, keeps it exactly as stored, and
 * only {@link updateWorkspaceCloudBinding} changes it. A value this version
 * cannot parse reads as unbound and is still kept.
 */
function readCloudBinding(
  document: Readonly<Record<string, unknown>>,
): CloudProjectBinding | undefined {
  const parsed = CloudProjectBindingSchema.safeParse(document.cloudBinding);
  return parsed.success ? parsed.data : undefined;
}

function normalizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const entries: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      continue;
    }
    const normalized = entry.trim();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    entries.push(normalized);
  }

  return entries.length > 0 ? entries : undefined;
}

export function normalizeWorkspaceType(
  config: RawWorkspaceConfigFile,
): WorkspaceConfigFile['type'] {
  if (
    config.type === 'single-repo' ||
    config.type === 'multi-repo' ||
    config.type === 'cowork'
  ) {
    return config.type;
  }

  if (typeof config.repoPath === 'string') {
    return 'single-repo';
  }

  return 'multi-repo';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalizes an untrusted `unknown` value into a {@link CoworkWorkspaceSettings}
 * object, keeping only recognized/well-typed fields. Exported so callers
 * outside this module (e.g. the standalone-chat export/import-project bundle
 * reshape) can validate a portable `cowork-workspace.json` manifest's
 * `cowork` block the same way `readWorkspaceConfig` validates the persisted
 * `workspace.json` field.
 */
export function normalizeCoworkSettings(
  value: unknown,
): CoworkWorkspaceSettings | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const settings: CoworkWorkspaceSettings = {};
  if (typeof value.createdAt === 'string') {
    settings.createdAt = value.createdAt;
  }
  if (typeof value.description === 'string') {
    settings.description = value.description;
  }
  if (typeof value.defaultModel === 'string') {
    settings.defaultModel = value.defaultModel;
  }
  if (typeof value.defaultPresetId === 'string') {
    settings.defaultPresetId = value.defaultPresetId;
  }
  if (Array.isArray(value.presets)) {
    settings.presets = value.presets.filter(isStandaloneProjectPreset);
  }
  // Absent stays absent (the composer falls back to the generic pool) while an
  // explicit `[]` is preserved as a deliberate "show no starters"; the two are
  // not collapsed. Dropping the key here silently reverted every seeded and
  // hand-edited starter set on the next read-modify-write.
  if (value.starterPrompts !== undefined) {
    const parsed = validateWorkspaceTemplateStarterPrompts(
      value.starterPrompts,
    );
    if (parsed.ok) {
      settings.starterPrompts = parsed.starterPrompts;
    }
  }
  if (isProjectStartPage(value.startPage)) {
    settings.startPage = value.startPage;
  }
  // Legacy keys (`projectPinnedContext`, `ui`, `searchIndexingEnabled`) may
  // still exist in persisted files; they are intentionally ignored here.
  if (value.archiveRetentionDays === null) {
    settings.archiveRetentionDays = null;
  } else if (
    typeof value.archiveRetentionDays === 'number' &&
    Number.isInteger(value.archiveRetentionDays) &&
    value.archiveRetentionDays >= 0 &&
    value.archiveRetentionDays <= MAX_ARCHIVE_RETENTION_DAYS
  ) {
    settings.archiveRetentionDays = value.archiveRetentionDays;
  }
  if (value.autoArchiveDays === null) {
    settings.autoArchiveDays = null;
  } else if (
    typeof value.autoArchiveDays === 'number' &&
    Number.isInteger(value.autoArchiveDays) &&
    value.autoArchiveDays >= 1 &&
    value.autoArchiveDays <= MAX_ARCHIVE_RETENTION_DAYS
  ) {
    settings.autoArchiveDays = value.autoArchiveDays;
  }
  return settings;
}

/** The "All projects" scope a workspace is in, from its owner (CAN-7661). */
export function mcpScopeKeyForOwner(
  owner: WorkspaceConfigFile['owner'],
): string {
  return serializeWorkspaceContext(
    owner
      ? { kind: 'organization', organizationId: owner.organizationId }
      : { kind: 'personal' },
  );
}

/**
 * A config's default selections and "All projects" fills as `scopeKey` allows
 * them ({@link ownedMcpScopeFills}). The manifest read applies it, and the
 * write to what it saves, so an owner change counts as a defaults change.
 */
export function ownedPluginDefaults(
  defaultPluginSelections: ChatTabPluginSelections | undefined,
  storedFills: unknown,
  scopeKey: string | null,
): Pick<WorkspaceConfigFile, 'defaultPluginSelections' | 'mcpScopeFills'> {
  const current = defaultPluginSelections?.mcpServerRefs ?? [];
  const { refs, fills } = ownedMcpScopeFills(current, storedFills, scopeKey);
  return {
    defaultPluginSelections:
      defaultPluginSelections === undefined || refs === current
        ? defaultPluginSelections
        : { ...defaultPluginSelections, mcpServerRefs: [...refs] },
    mcpScopeFills: fills,
  };
}

function isStandaloneProjectPreset(
  value: unknown,
): value is StandaloneProjectPreset {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    isRecord(value.pluginSelections)
  );
}

function isCommandHookAction(value: unknown): value is CommandHookAction {
  return (
    isRecord(value) &&
    value.type === 'command' &&
    typeof value.command === 'string'
  );
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([key, entry]) => key.trim().length > 0 && typeof entry === 'string',
    )
  );
}

function isPipelineHookAction(value: unknown): value is PipelineHookAction {
  return (
    isRecord(value) &&
    value.type === 'pipeline' &&
    (value.source === 'bundled' ||
      value.source === 'local' ||
      value.source === 'project' ||
      value.source === 'curated') &&
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    (value.inputs === undefined || isStringRecord(value.inputs)) &&
    (value.allowPipelineConcurrency === undefined ||
      typeof value.allowPipelineConcurrency === 'boolean')
  );
}

/** The hook and plugin selection normalizers each host fills from its own imports. */
export interface WorkspaceConfigNormalizerPort {
  readonly normalizeHookInputMap: (
    hooks: HookInputMap | HookOverrides | undefined,
  ) => HookOverrides | undefined;
  readonly normalizePluginSelections: (
    input: unknown,
  ) => ChatTabPluginSelections;
  readonly isChatTabPluginSelections: (input: unknown) => boolean;
}

export interface WorkspaceConfigNormalizer {
  readonly normalizeWorkspaceConfig: (
    manifest: WorkspaceManifestRead,
  ) => WorkspaceConfigDetail;
  readonly isStoredHookAction: (action: unknown) => action is HookAction;
  /** A stored hook map as this read takes it, each unstorable action dropped. */
  readonly readStoredHooks: (value: unknown) => HookOverrides | undefined;
}

export function createWorkspaceConfigNormalizer(
  port: WorkspaceConfigNormalizerPort,
): WorkspaceConfigNormalizer {
  const {
    normalizeHookInputMap,
    normalizePluginSelections,
    isChatTabPluginSelections,
  } = port;

  function normalizeWorkspaceConfig(
    manifest: WorkspaceManifestRead,
  ): WorkspaceConfigDetail {
    if (manifest.authority !== 'ok') {
      const unserved =
        manifest.authority === 'unreadable'
          ? w5NamedUnreadable(manifest.error)
          : undefined;
      return {
        config: { ...DEFAULT_WORKSPACE_CONFIG, repos: [] },
        authority: manifest.authority,
        ownerMalformed: false,
        memoryMalformed: false,
        ...(unserved ? { unserved } : {}),
      };
    }
    try {
      const parsed: RawWorkspaceConfigFile = manifest.document;
      {
        const type = normalizeWorkspaceType(parsed);
        const owner = normalizeWorkspaceOwner(parsed.owner);
        const ownerMalformed = parsed.owner !== undefined && !owner;
        const config: WorkspaceConfigFile = {
          ...(typeof parsed.privateMemory === 'boolean'
            ? { privateMemory: parsed.privateMemory }
            : {}),
          privateMemoryManagedBy:
            parsed.privateMemoryManagedBy === 'organization'
              ? 'organization'
              : undefined,
          version: 1,
          personalCatalogId:
            typeof parsed.personalCatalogId === 'string' &&
            personalCatalogIdSchema.safeParse(parsed.personalCatalogId).success
              ? parsed.personalCatalogId
              : undefined,
          cloudBinding: readCloudBinding(manifest.document),
          type,
          repoPath:
            typeof parsed.repoPath === 'string' ? parsed.repoPath : undefined,
          repos: Array.isArray(parsed.repos)
            ? parsed.repos
                .map((repo) => normalizeWorkspaceRepo(repo))
                .filter((repo): repo is WorkspaceRepoData => repo !== null)
            : [],
          // Manual order is the default; only an explicit opt-in to recency is
          // persisted, so a missing value (including every workspace written
          // while recency was the default) reads as manual.
          itemSortMode:
            parsed.itemSortMode === 'last-updated' ? 'last-updated' : 'manual',
          externalPath:
            typeof parsed.externalPath === 'string'
              ? parsed.externalPath
              : typeof parsed.folderPath === 'string'
                ? parsed.folderPath
                : undefined,
          worktreeCheckoutRoot:
            type === 'cowork'
              ? undefined
              : recordedWorktreeCheckoutRoot(manifest.document),
          cowork:
            type === 'cowork'
              ? normalizeCoworkSettings(parsed.cowork)
              : undefined,
          ...ownedPluginDefaults(
            parsed.defaultPluginSelections === undefined
              ? undefined
              : normalizePluginSelections(parsed.defaultPluginSelections),
            parsed.mcpScopeFills,
            ownerMalformed ? null : mcpScopeKeyForOwner(owner),
          ),
          sharedTemplatePublicationKey:
            typeof parsed.sharedTemplatePublicationKey === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              parsed.sharedTemplatePublicationKey,
            )
              ? parsed.sharedTemplatePublicationKey
              : undefined,
          sharedTemplateExternalId:
            typeof parsed.sharedTemplateExternalId === 'string' &&
            parsed.sharedTemplateExternalId.trim().length > 0
              ? parsed.sharedTemplateExternalId
              : undefined,
          sharedTemplateContentHash:
            typeof parsed.sharedTemplateContentHash === 'string' &&
            /^[a-f0-9]{64}$/.test(parsed.sharedTemplateContentHash)
              ? parsed.sharedTemplateContentHash
              : undefined,
          installedFromTemplateExternalId:
            typeof parsed.installedFromTemplateExternalId === 'string' &&
            parsed.installedFromTemplateExternalId.trim().length > 0
              ? parsed.installedFromTemplateExternalId
              : undefined,
          installedFromTemplateContentHash:
            typeof parsed.installedFromTemplateContentHash === 'string' &&
            /^[a-f0-9]{64}$/.test(parsed.installedFromTemplateContentHash)
              ? parsed.installedFromTemplateContentHash
              : undefined,
          // Curated Blueprint seed provenance. Unlike an install it carries no
          // content hash: a seed is a one-time copy, not a tracked lineage.
          seededFromBlueprintExternalId:
            typeof parsed.seededFromBlueprintExternalId === 'string' &&
            parsed.seededFromBlueprintExternalId.trim().length > 0
              ? parsed.seededFromBlueprintExternalId
              : undefined,
          disabledGlobalPluginSelections: normalizePluginSelectionTombstones(
            parsed.disabledGlobalPluginSelections,
          ),
          sourceRepoPath:
            typeof parsed.sourceRepoPath === 'string'
              ? parsed.sourceRepoPath
              : undefined,
          scripts: normalizeLegacyScriptFields(parsed),
          hooks: normalizeUnknownHookMap(parsed.hooks),
          suppressedRepoIds: normalizeSuppressedRepoIds(
            parsed.suppressedRepoIds,
          ),
          // Retirement requires explicit true to keep an empty temporary
          // combination. Preserve absence here instead of reviving it on read.
          alwaysShow:
            typeof parsed.alwaysShow === 'boolean'
              ? parsed.alwaysShow
              : type === 'multi-repo' && parsed.temporary === true
                ? undefined
                : true,
          owner,
          detachedOwner: normalizeWorkspaceDetachedOwner(parsed.detachedOwner),
          ownershipTransfer: normalizeWorkspaceOwnershipTransfer(
            parsed.ownershipTransfer,
          ),
          recommendedPluginOptOutKeys: normalizeStringList(
            parsed.recommendedPluginOptOutKeys,
          ),
          temporary:
            type === 'multi-repo' && typeof parsed.temporary === 'boolean'
              ? parsed.temporary
              : undefined,
          planDetection: normalizeWorkspacePlanDetection(parsed.planDetection),
          archiveRetentionDays:
            parsed.archiveRetentionDays === null ||
            (typeof parsed.archiveRetentionDays === 'number' &&
              Number.isInteger(parsed.archiveRetentionDays) &&
              parsed.archiveRetentionDays >= 0 &&
              parsed.archiveRetentionDays <= MAX_ARCHIVE_RETENTION_DAYS)
              ? parsed.archiveRetentionDays
              : undefined,
          autoArchiveDays:
            parsed.autoArchiveDays === null ||
            (typeof parsed.autoArchiveDays === 'number' &&
              Number.isInteger(parsed.autoArchiveDays) &&
              parsed.autoArchiveDays >= 1 &&
              parsed.autoArchiveDays <= MAX_ARCHIVE_RETENTION_DAYS)
              ? parsed.autoArchiveDays
              : undefined,
          autoArchiveDeleteBranch:
            typeof parsed.autoArchiveDeleteBranch === 'boolean'
              ? parsed.autoArchiveDeleteBranch
              : undefined,
          ...(parsed.startPage === null || isProjectStartPage(parsed.startPage)
            ? { startPage: parsed.startPage }
            : {}),
          ...(type === 'multi-repo'
            ? {
                temporarySourceWorkspaceIds: normalizeStringList(
                  parsed.temporarySourceWorkspaceIds,
                ),
                temporaryRepoIdentityKeys: normalizeStringList(
                  parsed.temporaryRepoIdentityKeys,
                ),
              }
            : {}),
        };
        return {
          config,
          authority: 'ok',
          ownerMalformed,
          memoryMalformed:
            (parsed.privateMemory !== undefined &&
              typeof parsed.privateMemory !== 'boolean') ||
            (parsed.privateMemoryManagedBy !== undefined &&
              parsed.privateMemoryManagedBy !== 'organization') ||
            (parsed.privateMemoryManagedBy === 'organization' &&
              typeof parsed.privateMemory !== 'boolean'),
          storedFields: {
            itemSortMode: parsed.itemSortMode,
            alwaysShow: parsed.alwaysShow,
            startPage: parsed.startPage,
          },
        };
      }
    } catch {
      // A shape the normalizers reject: the default, reported as unreadable.
    }
    return {
      config: { ...DEFAULT_WORKSPACE_CONFIG, repos: [] },
      authority: 'unreadable',
      ownerMalformed: false,
      memoryMalformed: false,
    };
  }

  function isChatHookAction(value: unknown): value is ChatHookAction {
    return (
      isRecord(value) &&
      value.type === 'chat' &&
      typeof value.prompt === 'string' &&
      value.prompt.trim().length > 0 &&
      (value.model === undefined || typeof value.model === 'string') &&
      (value.thinking === undefined ||
        (typeof value.thinking === 'string' &&
          isThinkingLevel(value.thinking))) &&
      (value.pluginSelections === undefined ||
        isChatTabPluginSelections(value.pluginSelections)) &&
      (value.allowChatConcurrency === undefined ||
        typeof value.allowChatConcurrency === 'boolean')
    );
  }

  /** A hook action the stored read keeps. */
  function isStoredHookAction(action: unknown): action is HookAction {
    return (
      isCommandHookAction(action) ||
      isChatHookAction(action) ||
      isPipelineHookAction(action)
    );
  }

  function normalizeUnknownHookMap(value: unknown): HookOverrides | undefined {
    if (!isRecord(value)) {
      return undefined;
    }

    const hooks: Record<string, HookAction[] | null | undefined> = {};
    for (const [triggerName, rawActions] of Object.entries(value)) {
      if (rawActions === null || rawActions === undefined) {
        hooks[triggerName] = rawActions;
        continue;
      }
      if (!Array.isArray(rawActions)) {
        continue;
      }

      hooks[triggerName] = rawActions.filter(isStoredHookAction);
    }

    return normalizeHookInputMap(hooks);
  }

  function normalizeWorkspaceRepo(repo: unknown): WorkspaceRepoData | null {
    if (!isRecord(repo)) {
      return null;
    }

    const rawRepo: RawWorkspaceRepoData = repo;
    if (
      typeof rawRepo.id !== 'string' ||
      typeof rawRepo.name !== 'string' ||
      typeof rawRepo.repoPath !== 'string'
    ) {
      return null;
    }

    const source =
      rawRepo.source === 'local' || rawRepo.source === 'manifest'
        ? rawRepo.source
        : undefined;

    return {
      id: rawRepo.id,
      name: rawRepo.name,
      repoPath: rawRepo.repoPath,
      source,
      manifestUrl:
        typeof rawRepo.manifestUrl === 'string'
          ? rawRepo.manifestUrl
          : undefined,
      scripts: normalizeLegacyScriptFields(rawRepo),
      hooks: normalizeUnknownHookMap(rawRepo.hooks),
    };
  }

  return {
    normalizeWorkspaceConfig,
    isStoredHookAction,
    readStoredHooks: normalizeUnknownHookMap,
  };
}

export {
  DEFAULT_WORKSPACE_CONFIG,
  normalizeStringList,
  type WorkspaceConfigDetail,
};
