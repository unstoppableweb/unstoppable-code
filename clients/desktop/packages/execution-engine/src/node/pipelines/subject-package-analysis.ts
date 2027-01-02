import { join, isAbsolute, relative, resolve } from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { InvocableInventoryDisabledPolicy } from '@canopy/core-runtime/node/catalog/invocable-inventory-handlers';
import type {
  PackageAnalysisReferenceAnalyzer,
  PackageAnalysisSubjectAnalyzer,
} from '@canopy/core-runtime/node/catalog/package-analysis/handlers';
import {
  packageAnalysisDirectoryEntriesDigest,
  type PackageAnalysisRegistry,
} from '@canopy/core-runtime/node/catalog/package-analysis/registry';
import {
  matchPortableRef,
  readDaemonInstalledSkills,
  readDaemonPluginsCache,
} from '@canopy/core-runtime/node/catalog/plugin-read-storage';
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
  type CatalogSkillExpectedContext,
  type PipelinePackageDismissalScope,
} from '@canopy/protocol/canopy-core';
import {
  getShareablePluginRefKey,
  normalizeShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import { validateSharedWorkspaceTemplateDocument } from '@canopy/protocol/workspace-templates';
import { BUILT_IN_SKILL_SOURCE_ID } from '@canopy/protocol/skills';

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

export interface ReferenceSkillAccess {
  readonly contextEnforced: boolean;
  readonly filter: (localIds: readonly string[]) => Promise<readonly boolean[]>;
}

export interface ReferencePackageAnalysisPorts {
  readonly withSkillAccess: <T>(
    expectedContext: CatalogSkillExpectedContext | undefined,
    signal: AbortSignal,
    read: (access: ReferenceSkillAccess) => Promise<T>,
  ) => Promise<T>;
  readonly readDisabledPolicy: (
    extraDisabledPluginRefs: readonly {
      readonly marketplaceId: string;
      readonly pluginName: string;
    }[],
  ) => Promise<InvocableInventoryDisabledPolicy>;
  readonly isOrganizationSkill: (localId: string) => boolean;
  readonly bundledSkillsDir: () => string | undefined;
}

export interface SubjectPackageAnalysisOptions {
  readonly dataRoot: () => string;
  readonly platform: NodeJS.Platform | null;
  readonly inventory: SubjectPackageAnalysisInventoryPort;
  readonly reference?: ReferencePackageAnalysisPorts;
  readonly warn?: (message: string) => void;
  readonly analyze?: typeof analyzeCapabilityPackage;
}

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message,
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

type SubjectParams = CatalogPackageAnalysisAnalyzeSubjectParams;

interface AnalysisInputs {
  readonly inventory: InvocableInventoryCache;
  readonly selections: SubjectParams['selections'];
}

interface AnalysisRequest extends Pick<
  SubjectParams,
  | 'dismissedInvocations'
  | 'environmentRequirements'
  | 'order'
  | 'rawContent'
  | 'unpackageableSelectionLabels'
> {
  readonly subject: Extract<
    PipelinePackageDismissalScope,
    { subject: unknown }
  >['subject'];
  readonly promptTexts: readonly string[];
  readonly loadInputs: () => Promise<AnalysisInputs>;
}

const skillLocalId = (ref: {
  readonly sourceId: string;
  readonly skillName: string;
}): string => `${ref.sourceId}/${ref.skillName}`;

function blueprintPromptTexts(rawContent: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(rawContent);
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
  return [
    parsed.document.instructions,
    ...parsed.document.starterPrompts.map((prompt) => prompt.text),
  ];
}

function readReference(ref: unknown): {
  readonly id: string;
  readonly normalized: ShareablePluginRef;
} {
  try {
    const normalized = normalizeShareablePluginRef(ref);
    return { id: getShareablePluginRefKey(normalized), normalized };
  } catch {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Portable plugin reference is invalid.',
      retry: { kind: 'never' },
    });
  }
}

export interface PackageAnalyzers {
  readonly analyzeSubject: PackageAnalysisSubjectAnalyzer;
  readonly analyzeReference: PackageAnalysisReferenceAnalyzer | undefined;
}

export function createPackageAnalyzers(
  options: SubjectPackageAnalysisOptions,
  registry: PackageAnalysisRegistry,
): PackageAnalyzers {
  const analyze = options.analyze ?? analyzeCapabilityPackage;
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
    params: Pick<
      SubjectParams['inventory'],
      'extraDisabledPluginRefs' | 'includeDisabled'
    >,
    context: CanopyHandlerContext,
    allowSkills: (localIds: readonly string[]) => Promise<ReadonlySet<string>>,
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
    const allowed = await allowSkills(
      Array.from(
        new Set(
          reply.entries.flatMap((entry) =>
            entry.enableRef.kind === 'skill'
              ? [skillLocalId(entry.enableRef)]
              : [],
          ),
        ),
      ),
    );
    const entries = reply.entries.filter(
      (entry) =>
        entry.enableRef.kind !== 'skill' ||
        allowed.has(skillLocalId(entry.enableRef)),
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
      return [];
    }
  };

  const writeIfCurrent = (
    dataRoot: string,
    scopeKey: string,
    storeKey: string,
    token: symbol,
    degraded: { value: boolean },
    records: SubjectParams['dismissedInvocations'],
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

  const run = async (
    params: AnalysisRequest,
  ): Promise<CatalogPackageAnalysisSummary> => {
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

    const { inventory, selections } = await params.loadInputs();
    const sources = resolveSubjectInventorySources({
      dataRoot,
      platform: options.platform,
      entries: inventory.entries,
      marketplaces: await readMarketplaces(dataRoot),
    });
    const entryIdsByKey: Record<string, string[]> = {};
    const requestedKeys: string[] = [];
    for (const skill of selections.skillRefs) {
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
    for (const plugin of selections.pluginRefs) {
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
      promptSources: params.promptTexts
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
    return summary;
  };

  const matchReference = async (
    ref: ShareablePluginRef,
    allowSkills: (localIds: readonly string[]) => Promise<ReadonlySet<string>>,
    policy: InvocableInventoryDisabledPolicy,
    bundledSkillsDir: string | undefined,
  ): Promise<SubjectParams['selections']> => {
    const dataRoot = options.dataRoot();
    if (ref.type !== 'skill') {
      const match = await matchPortableRef(ref, {
        skills: [],
        marketplaces: await readMarketplaces(dataRoot),
      });
      if (match.matchState !== 'matched' || match.selection.kind !== 'plugin')
        return { skillRefs: [], pluginRefs: [] };
      const { marketplaceId, pluginName } = match.selection;
      return {
        skillRefs: [],
        pluginRefs: policy.isDisabled(match.selection)
          ? []
          : [{ marketplaceId, pluginName }],
      };
    }
    const skills = await readDaemonInstalledSkills(dataRoot, {
      platform: options.platform === 'win32' ? 'win32' : null,
      ...(bundledSkillsDir !== undefined ? { bundledSkillsDir } : {}),
    }).catch(() => {
      throw unavailable('Installed skills cannot be read right now.');
    });
    for (const skill of skills) {
      const match = await matchPortableRef(ref, {
        skills: [skill],
        marketplaces: [],
      });
      if (match.matchState !== 'matched' || match.selection.kind !== 'skill')
        continue;
      const { sourceId, skillName } = match.selection;
      const localId = skillLocalId(match.selection);
      if (!(await allowSkills([localId])).has(localId)) continue;
      return {
        skillRefs: policy.isDisabled(match.selection)
          ? []
          : [{ sourceId, skillName }],
        pluginRefs: [],
      };
    }
    return { skillRefs: [], pluginRefs: [] };
  };

  const { reference } = options;
  return {
    analyzeSubject: async (params, context) =>
      await run({
        ...params,
        promptTexts:
          params.subject.kind === 'blueprint'
            ? blueprintPromptTexts(params.rawContent)
            : [],
        loadInputs: async () => ({
          inventory: await loadInventory(params.inventory, context, () =>
            Promise.resolve(new Set(params.inventory.allowedSkillKeys)),
          ),
          selections: params.selections,
        }),
      }),
    analyzeReference:
      reference &&
      (async (params, context): Promise<CatalogPackageAnalysisSummary> => {
        const { id, normalized } = readReference(params.ref);
        return projectReferenceSummary(
          await run({
            subject: { kind: 'plugin-reference', id },
            order: params.order,
            rawContent: JSON.stringify(params.ref),
            environmentRequirements: [],
            unpackageableSelectionLabels: [],
            promptTexts: [],
            loadInputs: () =>
              reference.withSkillAccess(
                params.expectedContext,
                context.signal,
                async (access) => {
                  const allowSkills = async (
                    localIds: readonly string[],
                  ): Promise<ReadonlySet<string>> => {
                    const checked = localIds.filter(
                      (localId) => !reference.isOrganizationSkill(localId),
                    );
                    const allowed = await access.filter(checked);
                    return new Set(
                      checked.filter((_localId, index) => allowed[index]),
                    );
                  };
                  const selections = await matchReference(
                    normalized,
                    allowSkills,
                    await reference.readDisabledPolicy(
                      params.extraDisabledPluginRefs,
                    ),
                    reference.bundledSkillsDir(),
                  );
                  return {
                    selections,
                    inventory: await loadInventory(
                      {
                        includeDisabled: !access.contextEnforced,
                        extraDisabledPluginRefs: access.contextEnforced
                          ? params.extraDisabledPluginRefs
                          : [],
                      },
                      context,
                      allowSkills,
                    ),
                  };
                },
              ),
          }),
        );
      }),
  };
}

export type { CatalogPackageAnalysisAnalyzeSubjectResult };
