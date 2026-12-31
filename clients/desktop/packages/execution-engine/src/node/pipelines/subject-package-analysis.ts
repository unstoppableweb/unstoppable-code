import { join, isAbsolute, relative, resolve } from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { PackageAnalysisSubjectAnalyzer } from '@canopy/core-runtime/node/catalog/package-analysis/handlers';
import {
  packageAnalysisDirectoryEntriesDigest,
  type PackageAnalysisRegistry,
} from '@canopy/core-runtime/node/catalog/package-analysis/registry';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-storage';
import { getSkillSourceDirectoryName } from '@canopy/core-runtime/node/catalog/skill-source-directory';
import { pipelinePackageDismissalScopeKey } from '@canopy/core-runtime/node/pipeline/package-dismissals/scope-key';
import {
  readPipelinePackageDismissals,
  writePipelinePackageDismissals,
} from '@canopy/core-runtime/node/pipeline/package-dismissals/store';
import {
  analyzeCapabilityPackage,
  subjectCapabilityRequests,
  type CapabilityPackageAnalysisInternal,
  type PipelinePackageSourceDescriptor,
} from './package-analyzer';
import type {
  InvocableInventoryCache,
  InvocableInventoryEntry,
} from '@canopy/execution-engine/types/invocable-inventory';
import {
  CatalogInvocableInventoryLoadResultSchema,
  CatalogPackageAnalysisRegisterParamsSchema,
  type CatalogInvocableInventoryLoadParams,
  type CatalogInvocableInventoryLoadResult,
  type CatalogInvocableInventoryRefreshParams,
  type CatalogPackageAnalysisAnalyzeSubjectParams,
  type CatalogPackageAnalysisAnalyzeSubjectResult,
  type CatalogPackageAnalysisSummary,
  type CatalogPluginsCache,
} from '@canopy/protocol/canopy-core';
import { validateSharedWorkspaceTemplateDocument } from '@canopy/protocol/workspace-templates';
import { BUILT_IN_SKILL_SOURCE_ID } from '@canopy/protocol/skills';

/*
 * CAN-9911: `core.catalog.packageAnalysis.analyzeSubject`, the package
 * analysis of a Collection (`collections:package-analyze`,
 * `core.catalog.entry.import` analyze) or a shared plugin reference
 * (`plugins:shared-reference-analyze`), composed by core-daemon.
 *
 * The daemon loads its own invocable inventory, resolves each entry's source
 * folder from its own data root (skills) and plugins cache (plugin facets),
 * keeps the subject's dismissals in its own store, runs the analyzer and
 * registers the result in its own registry. Electron main sends only what it
 * alone decides today (installed-item policy, account connectors, the skill
 * resource context) as data, and never a path: an inventory skill outside
 * `allowedSkillKeys` is dropped before anything is read.
 */

/** The host's own invocable inventory operations, as its module serves them. */
export interface SubjectPackageAnalysisInventoryPort {
  load(
    params: CatalogInvocableInventoryLoadParams,
    context: CanopyHandlerContext,
  ): Promise<unknown>;
  refresh(
    params: CatalogInvocableInventoryRefreshParams,
    context: CanopyHandlerContext,
  ): Promise<unknown>;
}

export interface SubjectPackageAnalysisOptions {
  /** The host's own data root, read on every call. */
  readonly dataRoot: () => string;
  readonly platform: NodeJS.Platform | null;
  readonly inventory: SubjectPackageAnalysisInventoryPort;
  readonly warn?: (message: string) => void;
  /** Test seam: the analyzer the host runs. */
  readonly analyze?: typeof analyzeCapabilityPackage;
}

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message,
    // The request may already have saved dismissals: never replayed.
    retry: { kind: 'never' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asInventoryReply(value: unknown): CatalogInvocableInventoryLoadResult {
  const parsed = CatalogInvocableInventoryLoadResultSchema.safeParse(value);
  if (!parsed.success) {
    throw unavailable('The invocable inventory is unavailable.');
  }
  return parsed.data;
}

function isBuiltinSkillSourceId(sourceId: string): boolean {
  return (
    sourceId === BUILT_IN_SKILL_SOURCE_ID ||
    sourceId === 'builtin' ||
    sourceId.startsWith('builtin:') ||
    sourceId.startsWith('builtin/')
  );
}

interface FacetLike {
  readonly name?: unknown;
  readonly cachePath?: unknown;
  readonly installLocation?: unknown;
  readonly sourcePath?: unknown;
  readonly details?: unknown;
}

function stringField(record: FacetLike, key: keyof FacetLike): string {
  const value = record[key];
  return typeof value === 'string' ? value : '';
}

/** Electron main's `facetRoot`, over a cached facet. */
function facetRoot(facet: FacetLike): string | null {
  const installedRoot =
    stringField(facet, 'cachePath') || stringField(facet, 'installLocation');
  if (installedRoot) return resolve(installedRoot);
  const sourcePath = stringField(facet, 'sourcePath');
  return sourcePath && isAbsolute(sourcePath) ? resolve(sourcePath) : null;
}

function namedPath(
  rows: unknown,
  name: string,
  pathKey: 'path' | 'filePath',
): string | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!isRecord(row) || row.name !== name) continue;
    const value = row[pathKey];
    return typeof value === 'string' && value ? value : null;
  }
  return null;
}

/** Electron main's `memberPathForEntry`, over a cached facet. */
function memberPathForEntry(
  entry: InvocableInventoryEntry,
  facet: FacetLike,
): string | null {
  const details = facet.details;
  if (!isRecord(details)) return null;
  if (entry.kind === 'plugin_skill') {
    return namedPath(details.skills, entry.name, 'path');
  }
  return namedPath(
    details.commands,
    entry.sourceName ?? entry.name,
    'filePath',
  );
}

function pluginFacet(
  plugin: Record<string, unknown>,
  provider: InvocableInventoryEntry['provider'],
): FacetLike | null {
  const facets = plugin.facets;
  if (!isRecord(facets)) return null;
  const facet =
    provider === 'codex'
      ? (facets.codex ?? facets.codexCompatibility)
      : facets.claude;
  return isRecord(facet) ? facet : null;
}

/**
 * Each inventory entry's source folder, as Electron main's
 * `loadPipelinePackageInventorySources` resolves it.
 */
export function resolveSubjectInventorySources(input: {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform | null;
  readonly entries: readonly InvocableInventoryEntry[];
  readonly marketplaces: CatalogPluginsCache['marketplaces'];
}): Record<string, PipelinePackageSourceDescriptor> {
  const sources: Record<string, PipelinePackageSourceDescriptor> = {};
  const skillsRoot = join(input.dataRoot, 'skills');
  for (const entry of input.entries) {
    const enableRef = entry.enableRef;
    if (enableRef.kind === 'skill') {
      sources[entry.id] = {
        sourceRoot: join(
          skillsRoot,
          getSkillSourceDirectoryName(enableRef.sourceId, input.platform),
          enableRef.skillName,
        ),
        memberPath: '.',
        sourceVisibility: isBuiltinSkillSourceId(enableRef.sourceId)
          ? 'builtin'
          : 'local',
        runtimeKind: 'standalone_skill',
        rootName: enableRef.skillName,
      };
      continue;
    }
    if (enableRef.kind === 'none') continue;
    const marketplace = input.marketplaces.find(
      (item) => item.id === enableRef.marketplaceId,
    );
    const plugin = marketplace?.plugins.find(
      (item) => item.name.toLowerCase() === enableRef.pluginName.toLowerCase(),
    );
    if (!marketplace || !plugin) continue;
    const facet = pluginFacet(plugin, entry.provider);
    if (!facet) continue;
    const sourceRoot = facetRoot(facet);
    const memberPath = memberPathForEntry(entry, facet);
    if (!sourceRoot || !memberPath) continue;
    sources[entry.id] = {
      sourceRoot,
      memberPath: isAbsolute(memberPath)
        ? relative(sourceRoot, memberPath)
        : memberPath,
      sourceVisibility:
        plugin.builtIn === true
          ? 'builtin'
          : plugin.curated === true
            ? 'public'
            : 'private',
      runtimeKind: 'plugin_fragment',
      rootName: stringField(facet, 'name') || plugin.name,
    };
  }
  return sources;
}

/** The analysis in reference mode: requirements only, never packaged files. */
export function projectReferenceSummary(
  summary: CatalogPackageAnalysisSummary,
): CatalogPackageAnalysisSummary {
  return {
    ...summary,
    state: 'ready',
    blockers: [],
    ...(summary.manifest
      ? {
          manifest: {
            ...summary.manifest,
            resources: [],
            bindings: [],
            totalFiles: 0,
            totalBytes: 0,
          },
        }
      : {}),
    ...(summary.package
      ? {
          package: {
            ...summary.package,
            resources: [],
            totalFiles: 0,
            totalBytes: 0,
          },
        }
      : {}),
  };
}

export function createSubjectPackageAnalyzer(
  options: SubjectPackageAnalysisOptions,
  registry: PackageAnalysisRegistry,
): PackageAnalysisSubjectAnalyzer {
  const analyze = options.analyze ?? analyzeCapabilityPackage;
  // The latest request for a subject wins its dismissal writes, as it did in
  // Electron main: an older one still answers but never overwrites. "Latest"
  // is the caller's own order, fixed before the caller did any work, so a
  // request that reaches this host late cannot overwrite a newer one. Within
  // an epoch (one caller process) the highest sequence seen holds the
  // subject; a new epoch starts a new order. Entries stay after a request
  // ends, so an older one arriving afterwards is still refused.
  const latestOrder = new Map<
    string,
    {
      readonly epoch: string;
      readonly sequence: number;
      readonly token: symbol;
    }
  >();
  const writeQueues = new Map<string, Promise<unknown>>();

  const loadInventory = async (
    params: CatalogPackageAnalysisAnalyzeSubjectParams['inventory'],
    context: CanopyHandlerContext,
  ): Promise<InvocableInventoryCache> => {
    const extra =
      params.extraDisabledPluginRefs.length > 0
        ? { extraDisabledPluginRefs: params.extraDisabledPluginRefs }
        : {};
    const load = (
      loadParams: CatalogInvocableInventoryLoadParams,
      context: CanopyHandlerContext,
    ): Promise<unknown> => options.inventory.load(loadParams, context);
    let reply = asInventoryReply(
      await load(
        {
          providerType: null,
          allowBackgroundRebuild: false,
          includeDisabled: params.includeDisabled,
          ...extra,
        },
        context,
      ),
    );
    if (!reply.builtAt || reply.stale) {
      const refreshed = asInventoryReply(
        await options.inventory.refresh(
          { reason: 'pipeline-package-analysis', force: true, ...extra },
          context,
        ),
      );
      reply = params.includeDisabled
        ? asInventoryReply(
            await load(
              {
                providerType: null,
                allowBackgroundRebuild: false,
                includeDisabled: true,
              },
              context,
            ),
          )
        : refreshed;
    }
    const allowed = new Set(params.allowedSkillKeys);
    const entries = reply.entries.filter(
      (entry) =>
        entry.enableRef.kind !== 'skill' ||
        allowed.has(`${entry.enableRef.sourceId}/${entry.enableRef.skillName}`),
    );
    return {
      version: 6,
      builtAt: reply.builtAt ?? new Date().toISOString(),
      entries,
      ...(reply.inheritedFingerprint
        ? { inheritedFingerprint: reply.inheritedFingerprint }
        : {}),
    };
  };

  const readMarketplaces = async (
    dataRoot: string,
  ): Promise<CatalogPluginsCache['marketplaces']> => {
    try {
      const read = await readDaemonPluginsCache(dataRoot);
      return read.state === 'valid' ? read.cache.marketplaces : [];
    } catch {
      // As main's cache-only read: an unreadable catalog resolves no plugin
      // folders, so their members are reported missing, never guessed.
      return [];
    }
  };

  const writeIfCurrent = (
    dataRoot: string,
    scopeKey: string,
    storeKey: string,
    token: symbol,
    degraded: { value: boolean },
    records: CatalogPackageAnalysisAnalyzeSubjectParams['dismissedInvocations'],
  ): Promise<'replaced' | 'refused' | 'superseded'> => {
    const previous = writeQueues.get(scopeKey) ?? Promise.resolve();
    const write = previous.then(async () => {
      if (latestOrder.get(scopeKey)?.token !== token)
        return 'superseded' as const;
      if (degraded.value) return 'refused' as const;
      return await writePipelinePackageDismissals(
        dataRoot,
        storeKey,
        records ?? [],
        { ...(options.warn ? { warn: options.warn } : {}) },
      );
    });
    const settled = write.catch(() => undefined);
    writeQueues.set(scopeKey, settled);
    void settled.then(() => {
      if (writeQueues.get(scopeKey) === settled) writeQueues.delete(scopeKey);
    });
    return write;
  };

  return async (params, context) => {
    // Derive prompts from the very bytes being packaged. Reject malformed
    // documents before taking the dismissal order or writing any choices.
    let promptTexts: string[] = [];
    if (params.subject.kind === 'blueprint') {
      let raw: unknown;
      try {
        raw = JSON.parse(params.rawContent);
      } catch {
        raw = null;
      }
      const parsed = validateSharedWorkspaceTemplateDocument(raw);
      if (!parsed.ok) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: parsed.error,
          retry: { kind: 'never' },
        });
      }
      promptTexts = [
        parsed.document.instructions,
        ...parsed.document.starterPrompts.map((prompt) => prompt.text),
      ];
    }
    const scopeKey = `${params.subject.kind}:${params.subject.id}`;
    const storeKey = pipelinePackageDismissalScopeKey({
      subject: { kind: params.subject.kind, id: params.subject.id },
    });
    const token = Symbol(scopeKey);
    const dataRoot = options.dataRoot();
    const degraded = { value: false };
    const seen = latestOrder.get(scopeKey);
    if (
      seen === undefined ||
      seen.epoch !== params.order.epoch ||
      params.order.sequence > seen.sequence
    ) {
      latestOrder.set(scopeKey, {
        epoch: params.order.epoch,
        sequence: params.order.sequence,
        token,
      });
    }
    // Electron main's `resolveDismissedInvocations`: a request's own
    // dismissals are saved first; the saved set (which a newer request may
    // have replaced) is what the analysis applies, unless the store cannot
    // take or answer them, when the request's own apply to it alone.
    let dismissedInvocations: Array<{
      provider: 'claude' | 'codex';
      token: string;
    }>;
    const requested = params.dismissedInvocations?.map(
      ({ provider, token: value }) => ({ provider, token: value }),
    );
    if (
      requested !== undefined &&
      (await writeIfCurrent(
        dataRoot,
        scopeKey,
        storeKey,
        token,
        degraded,
        requested,
      )) === 'refused'
    ) {
      degraded.value = true;
      dismissedInvocations = requested;
    } else {
      const saved = await readPipelinePackageDismissals(dataRoot, storeKey);
      if (saved.status === 'newer' || saved.status === 'unreadable') {
        degraded.value = true;
        dismissedInvocations = requested ?? [];
      } else {
        dismissedInvocations = saved.dismissals.map(
          ({ provider, token: value }) => ({ provider, token: value }),
        );
      }
    }

    const inventory = await loadInventory(params.inventory, context);
    const sources = resolveSubjectInventorySources({
      dataRoot,
      platform: options.platform,
      entries: inventory.entries,
      marketplaces: await readMarketplaces(dataRoot),
    });
    const entryIdsByKey: Record<string, string[]> = {};
    const requestedKeys: string[] = [];
    for (const skill of params.selections.skillRefs) {
      const key = `skill:${skill.sourceId}:${skill.skillName}`;
      requestedKeys.push(key);
      entryIdsByKey[key] = inventory.entries
        .filter(
          (entry) =>
            entry.enableRef.kind === 'skill' &&
            entry.enableRef.sourceId === skill.sourceId &&
            entry.enableRef.skillName === skill.skillName,
        )
        .map((entry) => entry.id);
    }
    for (const plugin of params.selections.pluginRefs) {
      const key = `plugin:${plugin.marketplaceId}:${plugin.pluginName}`;
      requestedKeys.push(key);
      entryIdsByKey[key] = inventory.entries
        .filter(
          (entry) =>
            entry.enableRef.kind === 'plugin' &&
            entry.enableRef.marketplaceId === plugin.marketplaceId &&
            entry.enableRef.pluginName === plugin.pluginName,
        )
        .map((entry) => entry.id);
    }

    const analysis: CapabilityPackageAnalysisInternal = await analyze({
      rawContent: params.rawContent,
      invocableInventory: inventory,
      capabilityInventoryEntryIdsByKey: entryIdsByKey,
      sourceByInventoryEntryId: sources,
      requests: subjectCapabilityRequests(
        Array.from(new Set(requestedKeys)),
        inventory,
        entryIdsByKey,
      ),
      promptSources: promptTexts
        .filter((text) => text.trim().length > 0)
        .map((text) => ({
          target: 'subject' as const,
          provider: 'claude' as const,
          text,
        })),
      environmentRequirements: params.environmentRequirements.map(
        (requirement) => ({
          ...requirement,
          affectedSteps: requirement.affectedSteps.map((step) => ({
            ...step,
          })),
        }),
      ),
      dismissedInvocations,
    });
    await writeIfCurrent(
      dataRoot,
      scopeKey,
      storeKey,
      token,
      degraded,
      analysis.summary.dismissedInvocations ?? [],
    );

    const ready = analysis.summary.state === 'ready';
    const summary: CatalogPackageAnalysisSummary = {
      ...analysis.summary,
      ...(params.unpackageableSelectionLabels.length > 0
        ? {
            unpackageableSelectionLabels: params.unpackageableSelectionLabels,
          }
        : {}),
    };
    // The same bounds a registration sent over the wire must meet.
    const registration = CatalogPackageAnalysisRegisterParamsSchema.safeParse({
      summary: analysis.summary,
      optionalBindings: analysis.optionalBindings,
      ...(analysis.publisherNoteSources !== undefined
        ? { publisherNoteSources: analysis.publisherNoteSources }
        : {}),
      blobs: Array.from(analysis.blobs.entries()).map(([sha256, bytes]) => ({
        sha256,
        dataBase64: Buffer.from(bytes).toString('base64'),
      })),
      sourceStats: ready ? analysis.sourceStats : [],
      sourceDirectories: ready
        ? analysis.sourceDirectories.map((directory) => ({
            path: directory.path,
            ...packageAnalysisDirectoryEntriesDigest(directory.entries),
            ...(directory.missing === true ? { missing: true as const } : {}),
          }))
        : [],
      ...(analysis.secretRefusal !== undefined
        ? { secretRefusal: analysis.secretRefusal }
        : {}),
    });
    if (!registration.success) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.catalog.packageAnalysis.sizeLimitExceeded',
        message: 'This package is too large to review.',
        retry: { kind: 'never' },
      });
    }
    registry.register(registration.data);
    return params.mode === 'reference'
      ? projectReferenceSummary(summary)
      : summary;
  };
}

export type { CatalogPackageAnalysisAnalyzeSubjectResult };
