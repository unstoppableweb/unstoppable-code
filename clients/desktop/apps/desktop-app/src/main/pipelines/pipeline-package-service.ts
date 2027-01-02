import {
  packageProbeAvailability,
  type PackageProbe,
} from '@canopy/core-runtime/node/pipeline/package-readiness/read';
import type { PipelinePackageProbeFact } from '@canopy/protocol/canopy-core';
import type { CommittedMarkerClear } from '@canopy/core-runtime/node/pipeline/store';
import { workflowInstallEvent } from './workflow-install-provenance';
import { nativeGrantContentHash } from '../automations/chat-automation-native-grant';
import {
  authorizeProjectPipelineRequest,
  assertStoredPipelineContext,
  assertPipelineShareSourceContext,
  readPipelineShareSource,
  recordSharedPipelineInstall,
} from './pipeline-install-context';
import {
  beginPipelineInstallIntent,
  PipelineInstallCleanupPendingError,
  isPipelineDefinitionClaimed,
  type PipelineInstallIntent,
} from './pipeline-install-intents';
import {
  assertPipelineContext,
  assertPipelineContextSnapshot,
  pipelineContextSnapshot,
  pipelineResourceContextEnabled,
} from './resource-lanes';
import type { BrowserWindow } from 'electron';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED as daemonSharing } from '@canopy/core-runtime/node/cloud-account/activation';
import { sharedPipelineDaemon } from './daemon-shared-route';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { packageAnalysisDirectoryEntriesDigest } from '@canopy/core-runtime/node/catalog/package-analysis/registry';
import {
  bindCloudCopyAnalysisInDaemon,
  cancelPackageAnalysisInDaemon,
  inspectPackageAnalysisInDaemon,
  prepareCommitPackageAnalysisInDaemon,
  readPackageAnalysisBlobInDaemon,
  registerPackageAnalysisInDaemon,
} from '../lib/daemon-package-analysis-route';
import {
  PipelineDefinitionSourceError,
  type PipelineDefinitionInstall,
} from '@canopy/core-runtime/node/pipeline';
import {
  recordSharedItemInstall,
  type SharedItemInstallRecord,
} from '../canopy-cloud/shared-item-subscriptions';
import { createHash, randomUUID } from 'node:crypto';
import * as os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { access, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
  analyzeCapabilityPackage,
  analyzePipelinePackage,
  buildPipelineCapabilityPackageSources,
  loadPipelinePluginCollectionPreferences,
  pluginCollectionSelectionRequests,
  subjectCapabilityRequests,
  type PipelinePackageAnalysisInternal,
  type PipelinePackageProvider,
  type PipelinePackageStepProviders,
  type PipelinePackageStepVariant,
  type CapabilityPackagePortableResourceInput,
  type CapabilityPackageRequest,
  type CapabilityPackagePromptSource,
  type AutomationPipelinePortableInput,
  type FileAssetPortableInput,
  type PipelinePackageSourceDescriptor,
} from '@canopy/desktop-shared/node';
import {
  AUTOMATION_ACTION_PIPELINE_KEY,
  resolveAutomationPipelineReferences,
  type AutomationPipelineSource,
} from '@canopy/desktop-shared/node/pipelines/automation-pipeline-references';
import { canonicalizeSharedAutomationPrompt } from '@canopy/protocol/automations';
import {
  buildPipelinePackageOverlay,
  filterPackageOverlayForBindingKey,
  hashPipelinePackageYaml,
  installPipelinePackageAtomically,
  leasePipelinePackage,
  type PipelinePackageLease,
  pipelinePackageCarriesPipeline,
  removePipelinePackageUnlessRetained,
  verifyCachedPipelinePackage,
} from '@canopy/desktop-shared/node';
import type {
  Pipeline,
  PipelineInputDef,
  PipelineInputValue,
  PipelinePackageAnalysisSummary,
  PipelinePackageCapabilityOverlay,
  PipelinePackageAnalyzeRequest,
  PipelineShareSource,
  PipelinePackageCreateSharedRequest,
  PipelinePackageInstallRecordV1,
  PipelinePackageInstallRequest,
  PipelinePackageInstallResult,
  PipelinePackageAnalysisBlocker,
  PipelinePackageInvocationDismissal,
  PipelinePackageProgressEvent,
  PipelinePackageReadiness,
  PipelinePackageReferenceDismissal,
  PipelinePackageReadinessRequest,
  PipelineInfo,
  SharedPipelineDetail,
} from '@canopy/execution-engine/types/pipeline';
import type {
  AutomationPipelineDependency,
  ChatTabPluginSelections,
  CommitAutomationCapabilityPackageRequest,
  CloudCopyAudience,
} from '@canopy/desktop-shared/types';
import type { InvocableInventoryEnableRef } from '@canopy/execution-engine/types/invocable-inventory';
import type {
  PipelinePackageBinding,
  PipelinePackageEnvironmentRequirement,
  PipelinePackageManifestV1,
  PipelinePackageRef,
  PipelinePackageResource,
  PipelineShareInstallPin,
} from '@canopy/protocol/pipelines';
import {
  buildPublicPipelineShareId,
  parsePublicPipelineShareId,
  parsePublicPipelineShareVersion,
  publicPipelineShareVersion,
  CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
  capabilityPackageBindingFromKey,
  capabilityPackageBindingKey,
  capabilityPackageStepBindingKey,
  groupCapabilityPackageProviderTwins,
  isPipelinePackageDigest,
  listCapabilityPackageExecutablePaths,
} from '@canopy/protocol/pipelines';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import { isSafeCapabilityRelativePath } from '@canopy/protocol/capability-files';
import {
  extractSkillDependencies,
  skillDependenciesToEnvironmentRequirements,
} from '@canopy/protocol/skills';
import { BRAND } from '@canopy/brand/current';
import { parseFrontmatterAndBody } from '../lib/frontmatter';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import {
  assignStepIds,
  resolvePipelineModelAliasLenient,
} from '@canopy/execution-engine/pipelines/normalize-pipeline';
import {
  interpolateExpression,
  templateInputReferences,
} from '@canopy/execution-engine/node/pipelines/executor/expression-evaluator';
import {
  buildExpressionContext,
  cascadeEnv,
} from '@canopy/execution-engine/node/pipelines/executor/execution-context';
import {
  resolveChildPipelineRef,
  type ChildPipelineRefResolution,
} from '@canopy/desktop-shared/node/pipelines/child-pipeline-ref';
import {
  getStoredPipelinePathWithSource,
  readStoredPipelinePresence,
  type StoredPipelineInfo,
} from '@canopy/execution-engine/pipelines/store-read';
import {
  collectPipelineCapabilityRefs,
  getPipelinePluginDefaultRef,
} from '@canopy/execution-engine/pipelines/plugin-collections';
import { getShareablePluginRefKey } from '@canopy/execution-engine/plugin-refs';
import {
  DEFAULT_CLAUDE_MODEL,
  getProviderForModel,
  ModelHarnessPolicyError,
  resolveKnownModel,
} from '@canopy/desktop-shared/types';
import {
  getTriggerInputDefs,
  getTriggerTypes,
} from '@canopy/execution-engine/types/pipeline';
import { findExecutableOnPath } from '@canopy/execution-engine/node/lib/path-lookup';
import type { ExecutionOptions } from '@canopy/execution-engine/node/pipelines/executor/types';
import { loadPipelinePackageInventorySources } from '../plugins/invocable-inventory-service';
import {
  loadShareablePluginCatalog,
  matchShareablePluginRef,
} from '../plugins/shareable-plugin-resolution';
import {
  resolveEffectivePluginSelectionRefs,
  type EffectivePluginSelectionRefs,
} from '../plugins/plugin-resolver';
import { getDataDir, getPipelinePackagesDir } from '../lib/paths';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { discoverProjectInvocableSources } from '@canopy/desktop-shared/node/agent/project-slash-command-discovery';
import * as localPipelineService from './pipeline-service';
import {
  buildAutomationPipelineInventory,
  packagedPipelineFileAssets,
  pipelineFileDir,
  publicAudienceAssetsBlockers,
  type PackagedAutomationPipeline,
} from './automation-pipeline-sources';
import {
  WORKFLOW_STATE_UNAVAILABLE,
  markUserPipelineInstalledCopy,
  recordUserPipelineOwner,
  setUserPipelinePersonApproval,
  readUserPipelineMetadata,
} from './pipeline-local-metadata-store';
import {
  getUserPipelineOwnerAndMetadata,
  selectedOwnerContext,
} from './pipeline-owner-policy';
import {
  createSharedPipeline,
  authorizeSharedPipelineCreate,
  getPublicPipelinePackage,
  getPublicPipelinePackageBlob,
  getPipelinePackage,
  getPipelinePackageBlob,
  getAutomationPackage,
  getAutomationPackageBlob,
  getCuratedAutomationPackage,
  getCuratedAutomationPackageBlob,
  getPublicAutomationPackage,
  getPublicAutomationPackageBlob,
  getSharedPipeline,
  PACKAGE_REQUEST_TIMEOUT_MS,
  updateSharedPipeline,
} from './canopy-server-client';
import {
  scanCapabilityPackage,
  startScannedPackageUpload,
} from './scanned-package-upload';
import { getPublicPipelineShareSnapshot } from '../canopy-cloud/public-share-client';
import { cloudAccountCredentialDigest } from '../canopy-cloud/daemon-account-route';
import {
  CanopyCloudClientError,
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import {
  PackageAnalysisBlockedError,
  PackageAnalysisMissingError,
  ShareOperationError,
  SkillSecretDetectedError,
  ShareStageError,
  shareFailureFromError,
  withShareStage,
} from '../sharing/share-operation-result';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import type { ShareFailureStage } from '@canopy/protocol/sharing';
import { resolveGitHubTokenWithSource } from '../lib/github-auth';
import {
  getMcpServerStatusByCatalogId,
  getMcpServerStatusByName,
} from '../mcp/connection-status';
import {
  deviceIndexOnce,
  type McpDeviceIndex,
} from '../lib/daemon-mcp-server-route';
import {
  mcpSelectionToEnvironmentRequirement,
  portableMcpMetadataLookupOnce,
} from '../mcp/share-requirement';
import type { McpServerStatusEntry } from '@canopy/execution-engine/types/mcp-servers';
import { getOllamaService } from '../ollama/service';
import { isCursorRuntimeAvailable } from '../cursor/runtime-availability';
import {
  getCachedClaudeAuthStatusObserved,
  getCachedCodexAuthStatusObserved,
} from '../auth/provider-auth-state';
import { getAiCreditsRoutingContextWithStatus } from '../agents/ai-credits-routing';
import { resolveNavigationWorkOwner } from '../agents/work-owner';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import { AUTOMATION_SHARE_BLOCK_MESSAGES } from '@canopy/desktop-shared/lib/automation-sharing';
import { rebindChatAutomationPackage } from '@canopy/desktop-shared/lib/chat-automation-package-rebind';
import {
  getEnhancedEnv,
  getProjectActionsDirCandidates,
  getProjectPipelinesDirCandidates,
} from './config-paths';
import {
  clearPendingPipelineDetach,
  findPipelinePackageInstall,
  findCapabilityPackageInstallByOwner,
  listCapabilityPackageInstalls,
  listPendingPipelineDetaches,
  listPipelinePackageInstalls,
  observePipelineDetach,
  pipelineInstallAsCapabilityRecord,
  readBoundPipelineRetirement,
  recordPendingPipelineDetach,
  type PipelinePackageRetirementReplay,
} from './pipeline-package-install-store';
import { writeInstalledDefinition } from './installed-definition-writes';
import {
  PIPELINE_PACKAGE_RELEASE_MAX_ROWS,
  type PipelinePackageDismissalScope,
} from '@canopy/protocol/canopy-core';
import type { CapabilityPackageInstallRecordV1 } from '@canopy/execution-engine/types/pipeline';
import {
  getPipelinePackageReadinessInDaemon,
  listPipelinePackageDismissalsInDaemon,
  releasePackageInstallsInDaemon,
  removePackageInstallInDaemon,
  repinPackageInstallLocalContentInDaemon,
  restorePackageInstallInDaemon,
  setPipelinePackageDismissalsInDaemon,
  upsertPackageInstallInDaemon,
} from '../lib/daemon-pipeline-package-route';
import { sendToWebContents } from '../lib/web-contents-send';
import type { GitIgnoredAnswer } from './cloud-copy-git-ignored';

const RETRY_ATTEMPTS = 3;
const PREPARE_ATTEMPTS = 2;
const COMMIT_ATTEMPTS = 2;
const UPLOAD_CONCURRENCY = 4;
const RETRY_AFTER_CAP_MS = 5_000;
const PACKAGE_DEADLINE_BASE_MS = 120_000;
const PACKAGE_DEADLINE_PER_BLOB_MS = 10_000;
const PACKAGE_DEADLINE_MAX_MS = 10 * 60_000;
const PACKAGE_DEADLINE_MESSAGE =
  "Couldn't upload the included files in time. Check your connection and try again.";
const AUTOMATION_ACTION_BINDING_JOB_ID = 'automation';
const AUTOMATION_ACTION_BINDING_STEP_ID = 'action';
const AUTOMATION_ACTION_BINDING_KEY = `${AUTOMATION_ACTION_BINDING_JOB_ID}\0${AUTOMATION_ACTION_BINDING_STEP_ID}`;
const AUTOMATION_INSTALLED_RESOURCE_KINDS: ReadonlySet<
  PipelinePackageResource['kind']
> = new Set<PipelinePackageResource['kind']>([
  'automation_pipeline',
  'file_asset',
]);
export interface CloudCopySubject {
  kind: 'plugin';
  marketplaceId: string;
  pluginName: string;
}

interface PackageAnalysisRegistrationExtras {
  shareSource?: PipelineShareSource;
  shareBytes?: string;
  cloudCopy?: CloudCopySubject;
  skill?: {
    sourceId: string;
    skillName: string;
    rawSkill: string;
    cloudCopy?: true;
  };
}

async function registerAnalysisInDaemon(
  analysis: PipelinePackageAnalysisInternal,
  extras: PackageAnalysisRegistrationExtras = {},
): Promise<void> {
  const blobs = Array.from(analysis.blobs.entries()).map(([sha256, bytes]) => ({
    sha256,
    dataBase64: Buffer.from(bytes).toString('base64'),
  }));
  const ready = analysis.summary.state === 'ready';
  await registerPackageAnalysisInDaemon({
    summary: analysis.summary,
    optionalBindings: analysis.optionalBindings,
    ...(analysis.publisherNoteSources !== undefined
      ? { publisherNoteSources: analysis.publisherNoteSources }
      : {}),
    blobs,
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
    ...(extras.shareSource !== undefined
      ? { shareSource: extras.shareSource }
      : {}),
    ...(extras.shareBytes !== undefined
      ? { shareBytes: extras.shareBytes }
      : {}),
    ...(extras.cloudCopy !== undefined ? { cloudCopy: extras.cloudCopy } : {}),
    ...(extras.skill !== undefined ? { skill: extras.skill } : {}),
  });
}

const activeAnalysisRequests = new Map<string, symbol>();
const dismissalWriteQueues = new Map<string, Promise<void>>();
const degradedDismissalReads = new Set<symbol>();
const publicPackageInstalls = new Map<
  string,
  Promise<PipelinePackageInstallResult>
>();
let publicPackageInstallQueue: Promise<void> = Promise.resolve();

interface PackageWorktreeContext {
  projectId: string;
  worktreeId: string;
  repoId?: string;
}

type RepoLocalInvocables = {
  index: NonNullable<
    Parameters<typeof analyzePipelinePackage>[0]['repoLocalInvocables']
  >;
  sources: NonNullable<
    Parameters<typeof analyzePipelinePackage>[0]['sourceByRepoLocalEntryId']
  >;
};

function inventoryEnableRefsEqual(
  left: InvocableInventoryEnableRef,
  right:
    | { kind: 'skill'; sourceId: string; skillName: string }
    | { kind: 'plugin'; marketplaceId: string; pluginName: string },
): boolean {
  if (left.kind === 'skill' && right.kind === 'skill') {
    return (
      left.sourceId === right.sourceId && left.skillName === right.skillName
    );
  }
  return (
    left.kind === 'plugin' &&
    right.kind === 'plugin' &&
    left.marketplaceId === right.marketplaceId &&
    left.pluginName === right.pluginName
  );
}

function emitProgress(
  getWindow: (() => BrowserWindow | null) | undefined,
  event: PipelinePackageProgressEvent,
): void {
  const window = getWindow?.();
  if (window && !window.isDestroyed()) {
    sendToWebContents(window.webContents, 'pipelines:package-progress', event);
  }
}

const MAX_MODEL_EXPRESSION_VARIANTS = 32;

function providerForConfiguredModel(
  pipeline: Pipeline,
  configuredModel: string,
): PipelinePackageProvider | undefined {
  const alias = pipeline.model_aliases?.find(
    (candidate) => candidate.id === configuredModel,
  );
  if (alias && !alias.defaults) return undefined;
  const concreteModel =
    alias?.defaults &&
    'base' in alias.defaults &&
    alias.defaults.base !== undefined
      ? alias.defaults.base
      : alias?.defaults && 'agent_id' in alias.defaults
        ? alias.defaults.agent_id
        : configuredModel;
  try {
    return getProviderForModel(
      resolvePipelineModelAliasLenient(concreteModel),
    ) === 'codex'
      ? 'codex'
      : 'claude';
  } catch (error) {
    if (error instanceof ModelHarnessPolicyError) return undefined;
    throw error;
  }
}

interface InputDomain {
  values: readonly PipelineInputValue[];
  closed: boolean;
  absent: boolean;
}

function inputDomain(definition: PipelineInputDef): InputDomain | undefined {
  const absent = definition.default === undefined && !definition.required;
  if (definition.type === 'choice' && definition.options?.length) {
    return { values: definition.options, closed: true, absent };
  }
  if (definition.type === 'boolean') {
    return { values: [true, false], closed: true, absent };
  }
  return definition.default !== undefined
    ? { values: [definition.default], closed: false, absent: false }
    : undefined;
}

function mergeInputDomains(
  known: InputDomain,
  domain: InputDomain,
): InputDomain {
  return {
    values: [
      ...known.values,
      ...domain.values.filter(
        (value) =>
          !known.values.some((existing) => isDeepStrictEqual(existing, value)),
      ),
    ],
    closed: known.closed && domain.closed,
    absent: known.absent || domain.absent,
  };
}

function declareInputDomain(
  domains: Map<string, InputDomain | undefined>,
  name: string,
  definition: PipelineInputDef,
): void {
  const domain = inputDomain(definition);
  const known = domains.has(name)
    ? domains.get(name)
    : { values: [], closed: true, absent: false };
  domains.set(
    name,
    known && domain ? mergeInputDomains(known, domain) : undefined,
  );
}

function pipelineInputDomains(
  pipeline: Pipeline,
): Map<string, InputDomain | undefined> {
  const triggerTypes = getTriggerTypes(pipeline.on);
  const domains = new Map<string, InputDomain | undefined>();
  const declarations = new Map<string, number>();
  for (const type of triggerTypes) {
    const definitions = getTriggerInputDefs(pipeline.on, type) ?? {};
    for (const [name, definition] of Object.entries(definitions)) {
      declarations.set(name, (declarations.get(name) ?? 0) + 1);
      declareInputDomain(domains, name, definition);
    }
  }
  for (const [name, domain] of Array.from(domains)) {
    if (domain && (declarations.get(name) ?? 0) < triggerTypes.length) {
      domains.set(name, { ...domain, absent: true });
    }
  }
  return domains;
}

function inputCombinations(
  names: readonly string[],
  domains: ReadonlyMap<string, InputDomain | undefined>,
): Array<Record<string, PipelineInputValue>> | undefined {
  let combinations: Array<Record<string, PipelineInputValue>> = [{}];
  for (const name of names) {
    const domain = domains.get(name);
    if (!domain?.values.length) return undefined;
    const choices = domain.values.length + (domain.absent ? 1 : 0);
    if (combinations.length * choices > MAX_MODEL_EXPRESSION_VARIANTS) {
      return undefined;
    }
    combinations = combinations.flatMap((combination) => [
      ...domain.values.map((value) => ({ ...combination, [name]: value })),
      ...(domain.absent ? [combination] : []),
    ]);
  }
  return combinations;
}

type InputSelection = Pick<
  PipelinePackageStepVariant,
  'inputs' | 'absentInputs'
>;

function stepVariant(
  provider: PipelinePackageProvider,
  selection: InputSelection = {},
  unconfirmed = false,
): PipelinePackageStepVariant {
  return {
    provider,
    ...(selection.inputs ? { inputs: selection.inputs } : {}),
    ...(selection.absentInputs ? { absentInputs: selection.absentInputs } : {}),
    ...(unconfirmed ? { unconfirmed } : {}),
  };
}

function unresolvedModelVariants(
  selection?: InputSelection,
): PipelinePackageStepVariant[] {
  return [
    stepVariant('claude', selection),
    stepVariant('codex', selection, true),
  ];
}

function resolveModelExpressionVariants(
  pipeline: Pipeline,
  model: string,
  domains: ReadonlyMap<string, InputDomain | undefined>,
): PipelinePackageStepVariant[] {
  const references = templateInputReferences(model);
  const names = references ? Array.from(references) : [];
  const combinations = references
    ? inputCombinations(names, domains)
    : undefined;
  if (!combinations) return unresolvedModelVariants();
  const closedNames = names.filter((name) => domains.get(name)?.closed);
  const variants = combinations.flatMap((combination) => {
    const present = closedNames.filter((name) =>
      Object.prototype.hasOwnProperty.call(combination, name),
    );
    const absent = closedNames.filter((name) => !present.includes(name));
    const selection: InputSelection = {
      ...(present.length > 0
        ? {
            inputs: Object.fromEntries(
              present.map((name) => [name, combination[name] ?? null]),
            ),
          }
        : {}),
      ...(absent.length > 0 ? { absentInputs: absent } : {}),
    };
    let value: string;
    try {
      value = interpolateExpression(
        model,
        buildExpressionContext({ inputs: combination }),
      ).trim();
    } catch {
      return unresolvedModelVariants(selection);
    }
    const provider = providerForConfiguredModel(
      pipeline,
      value || DEFAULT_CLAUDE_MODEL,
    );
    return provider
      ? [stepVariant(provider, selection)]
      : unresolvedModelVariants(selection);
  });
  if (closedNames.length === names.length) return variants;
  const covered = new Set(variants.map((variant) => variant.provider));
  return [
    ...variants,
    ...(['claude', 'codex'] as const)
      .filter((provider) => !covered.has(provider))
      .map((provider) => stepVariant(provider, {}, true)),
  ];
}

export function resolvePipelinePackageProviderByStep(
  pipeline: Pipeline,
): Record<string, PipelinePackageStepProviders> {
  const result: Record<string, PipelinePackageStepProviders> = {};
  let domains: Map<string, InputDomain | undefined> | undefined;
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const stepIds = assignStepIds(job.steps, jobId).map((step) => step.id);
    job.steps.forEach((step, index) => {
      const stepId = stepIds[index];
      if (!stepId) return;
      const configuredModel =
        typeof step.with?.model === 'string'
          ? step.with.model
          : DEFAULT_CLAUDE_MODEL;
      if (configuredModel.includes('${{')) {
        domains ??= pipelineInputDomains(pipeline);
        result[`${jobId}.${stepId}`] = resolveModelExpressionVariants(
          pipeline,
          configuredModel,
          domains,
        );
        return;
      }
      result[`${jobId}.${stepId}`] =
        providerForConfiguredModel(pipeline, configuredModel) ??
        unresolvedModelVariants();
    });
  }
  return result;
}

export async function capabilityInventoryEntryIdsByKey(
  pipeline: Pipeline,
  inventory: Awaited<
    ReturnType<typeof loadPipelinePackageInventorySources>
  >['inventory'],
): Promise<Record<string, string[]>> {
  const refs = [
    ...(pipeline.dependencies ?? []).flatMap((dependency) =>
      dependency.kind === 'skill' || dependency.kind === 'plugin'
        ? [dependency.ref]
        : [],
    ),
    ...collectPipelineCapabilityRefs(pipeline).map((capability) =>
      getPipelinePluginDefaultRef(capability.defaultRef),
    ),
  ];
  if (refs.length === 0) return {};
  const catalog = await loadShareablePluginCatalog();
  const result: Record<string, string[]> = {};
  for (const ref of refs) {
    const key = getShareablePluginRefKey(ref);
    const ids = new Set(result[key] ?? []);
    for (const providerType of ['claude', 'codex'] as const) {
      const match = matchShareablePluginRef(ref, catalog, { providerType });
      if (match.matchState !== 'matched') continue;
      for (const entry of inventory.entries) {
        if (
          entry.provider === providerType &&
          inventoryEnableRefsEqual(entry.enableRef, match.selection)
        ) {
          ids.add(entry.id);
        }
      }
    }
    result[key] = Array.from(ids);
  }
  return result;
}

function portableRepoRuntimeName(cwd: string): string {
  const sourceName = path.basename(cwd);
  const sanitized = sourceName
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[. ]+$/, '');
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(
    sanitized,
  );
  if (sanitized === sourceName && !reserved && sanitized.length <= 255) {
    return sanitized;
  }
  const suffix = createHash('sha256')
    .update(sourceName)
    .digest('hex')
    .slice(0, 8);
  return `${sanitized.slice(0, 246) || 'repo'}-${suffix}`;
}

const DISMISSAL_SUBJECT_KINDS = ['collection', 'agent', 'blueprint'] as const;

function projectDismissalWorktree(worktree: PackageWorktreeContext): {
  projectId: string;
  worktreeId: string;
  repoId?: string;
} {
  return {
    projectId: worktree.projectId,
    worktreeId: worktree.worktreeId,
    ...(worktree.repoId !== undefined ? { repoId: worktree.repoId } : {}),
  };
}

function parseSubjectDismissalScope(
  scopeKey: string,
): PipelinePackageDismissalScope {
  for (const kind of DISMISSAL_SUBJECT_KINDS) {
    const prefix = `${kind}:`;
    if (scopeKey.startsWith(prefix) && scopeKey.length > prefix.length) {
      return { subject: { kind, id: scopeKey.slice(prefix.length) } };
    }
  }
  throw new Error(`Invalid package dismissal subject scope: ${scopeKey}`);
}

async function replaceDismissalsIfCurrent(
  scope: PipelinePackageDismissalScope,
  scopeKey: string,
  requestToken: symbol,
  records: PipelinePackageInvocationDismissal[],
): Promise<'replaced' | 'refused' | 'superseded'> {
  const previous = dismissalWriteQueues.get(scopeKey) ?? Promise.resolve();
  const write = previous.then(async () => {
    if (activeAnalysisRequests.get(scopeKey) !== requestToken)
      return 'superseded' as const;
    if (degradedDismissalReads.has(requestToken)) return 'refused' as const;
    try {
      return (await setPipelinePackageDismissalsInDaemon(scope, records))
        .outcome;
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        (error.payload.kind === 'unavailable' ||
          error.payload.kind === 'capability_unavailable')
      ) {
        logMainProcessWarn(
          '[pipelines] Package dismissals could not be saved; applying this request only',
          { kind: error.payload.kind },
        );
        return 'refused' as const;
      }
      throw error;
    }
  });
  const tail = write.then(
    () => undefined,
    () => undefined,
  );
  dismissalWriteQueues.set(scopeKey, tail);
  try {
    return await write;
  } finally {
    if (dismissalWriteQueues.get(scopeKey) === tail) {
      dismissalWriteQueues.delete(scopeKey);
    }
  }
}

async function resolveDismissedInvocations(
  scope: PipelinePackageDismissalScope,
  scopeKey: string,
  requestToken: symbol,
  requested: PipelinePackageInvocationDismissal[] | undefined,
): Promise<PipelinePackageInvocationDismissal[]> {
  if (
    requested !== undefined &&
    (await replaceDismissalsIfCurrent(
      scope,
      scopeKey,
      requestToken,
      requested,
    )) === 'refused'
  ) {
    degradedDismissalReads.add(requestToken);
    return requested;
  }
  try {
    const saved = await listPipelinePackageDismissalsInDaemon(scope);
    if (saved.status === 'newer' || saved.status === 'unreadable') {
      degradedDismissalReads.add(requestToken);
      return requested ?? [];
    }
    return saved.dismissals.map(({ provider, token }) => ({ provider, token }));
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      (error.payload.kind === 'unavailable' ||
        error.payload.kind === 'capability_unavailable')
    ) {
      degradedDismissalReads.add(requestToken);
      logMainProcessWarn(
        '[pipelines] Saved package dismissals are unavailable; applying this request only',
        { kind: error.payload.kind },
      );
      return requested ?? [];
    }
    throw error;
  }
}

async function buildRepoLocalInvocables(
  worktree: PackageWorktreeContext,
): Promise<RepoLocalInvocables> {
  const cwd = resolveWorktreeCwd(
    worktree.projectId,
    worktree.worktreeId,
    worktree.repoId,
  );
  await guardBotEntry(worktree.projectId, [cwd]);
  const discovered = await discoverProjectInvocableSources(cwd);
  const sourceLabel = path.basename(cwd);
  const rootName = portableRepoRuntimeName(cwd);
  const entries = discovered.entries.map((source) => {
    const kind =
      source.kind === 'command'
        ? ('plugin_command' as const)
        : ('standalone_skill' as const);
    const invocationKey = `/${source.name}`;
    return {
      id: `repo:claude:${kind}:${source.name}`,
      provider: 'claude' as const,
      kind,
      invocationKey,
      displayName: invocationKey,
      sourceLabel,
    };
  });
  return {
    index: { entries, scannedDirectories: discovered.scannedDirectories },
    sources: Object.fromEntries(
      entries.map((entry, index) => {
        const source = discovered.entries[index];
        if (!source) throw new Error('Missing repo-local invocable source');
        return [
          entry.id,
          source.kind === 'command'
            ? {
                sourceRoot: path.join(cwd, '.claude'),
                memberPath: path.relative(
                  path.join(cwd, '.claude'),
                  source.absolutePath,
                ),
                exportRoot: path.join(cwd, '.claude', 'commands'),
                sourceVisibility: 'local' as const,
                runtimeKind: 'plugin_fragment' as const,
                rootName,
                syntheticManifestName: rootName,
              }
            : {
                sourceRoot: source.absolutePath,
                memberPath: '.',
                sourceVisibility: 'local' as const,
                runtimeKind: 'standalone_skill' as const,
                rootName: source.name,
              },
        ];
      }),
    ),
  };
}

async function firstExistingPath(
  candidates: string[],
): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  return undefined;
}

export interface PortablePipelineDiscovery {
  resources: CapabilityPackagePortableResourceInput[];
  requests: CapabilityPackageRequest[];
  promptSources: CapabilityPackagePromptSource[];
  environmentRequirements: PipelinePackageEnvironmentRequirement[];
  capabilityInventoryEntryIdsByKey: Record<string, string[]>;
  blockers: PipelinePackageAnalysisBlocker[];
  dismissedReferences: PipelinePackageReferenceDismissal[];
  childrenWithAssets: string[];
}

function emptyPortablePipelineDiscovery(): PortablePipelineDiscovery {
  return {
    resources: [],
    requests: [],
    promptSources: [],
    environmentRequirements: [],
    capabilityInventoryEntryIdsByKey: {},
    blockers: [],
    dismissedReferences: [],
    childrenWithAssets: [],
  };
}

function childAssetsBlockers(
  childRefs: readonly string[],
): PipelinePackageAnalysisBlocker[] {
  return Array.from(new Set(childRefs)).map((ref) => ({
    code: 'ASSETS_ON_PACKAGED_CHILD',
    subject: ref,
    message: `Child pipeline ${ref} declares assets. Declare them on the pipeline the share starts from instead.`,
    occurrences: [],
  }));
}

function declaresAssets(pipeline: Pipeline): boolean {
  return Array.isArray(pipeline.assets) && pipeline.assets.length > 0;
}

type PipelineEnv = Pipeline['env'];

function childPipelineRefResolution(
  step: { env?: PipelineEnv; with?: Record<string, unknown> },
  pipelineEnv: PipelineEnv,
  jobEnv: PipelineEnv,
): ChildPipelineRefResolution | undefined {
  const childRefValue = step.with?.pipeline;
  if (typeof childRefValue !== 'string' || !childRefValue.trim())
    return undefined;
  return resolveChildPipelineRef({
    ref: childRefValue,
    pipelineEnv,
    jobEnv,
    stepEnv: step.env,
  });
}

function unresolvedChildPipelineRefMessage(
  location: string,
  raw: string,
): string {
  return `Step ${location} picks its child pipeline with ${raw}, which is only known when the pipeline runs, so the child can't be shared with it. Define the pipeline ID as a literal in \`env\` and reference it as \`\${{ env.NAME }}\`, or dismiss this to share without the child.`;
}

function storedUserChildPipelinePath(
  ref: string,
  candidateRefs: readonly string[],
): string | undefined {
  const stored = getStoredPipelinePathWithSource(ref);
  if (!stored.success || !stored.data || stored.data.source !== 'user')
    return undefined;
  return candidateRefs.includes(path.basename(stored.data.filePath))
    ? stored.data.filePath
    : undefined;
}

export async function buildPortablePipelineResources(input: {
  pipeline: Pipeline;
  inventory: Awaited<
    ReturnType<typeof loadPipelinePackageInventorySources>
  >['inventory'];
  pipelineFileDir?: string;
  repoPath?: string;
  bindingKey?: string;
  inheritedEnv?: Record<string, string>;
  dismissedReferences?: readonly PipelinePackageReferenceDismissal[];
  visited?: Set<string>;
}): Promise<PortablePipelineDiscovery> {
  const discovered = emptyPortablePipelineDiscovery();
  const visited = input.visited ?? new Set<string>();
  const pipelineEnv = cascadeEnv(input.inheritedEnv, input.pipeline.env);
  for (const [jobId, job] of Object.entries(input.pipeline.jobs)) {
    const steps = assignStepIds(job.steps, jobId);
    for (const step of steps) {
      const bindingKey =
        input.bindingKey ?? capabilityPackageStepBindingKey(jobId, step.id);
      if (step.uses?.startsWith('project/')) {
        const actionRef = step.uses;
        const relativeAction = actionRef.slice('project/'.length);
        const roots = input.repoPath
          ? getProjectActionsDirCandidates(input.repoPath)
          : [];
        const safeRelativeAction = isSafeCapabilityRelativePath(relativeAction);
        const actionDir = safeRelativeAction
          ? await firstExistingPath(
              roots.map((root) =>
                path.resolve(root, relativeAction, 'action.yml'),
              ),
            )
          : undefined;
        if (!actionDir) continue;
        const sourceRoot = path.dirname(actionDir);
        discovered.resources.push({
          kind: 'pipeline_action',
          displayName: actionRef,
          invocationKeys: [actionRef],
          bindingKey,
          descriptor: {
            sourceRoot,
            memberPath: '.',
            sourceVisibility: 'local',
            runtimeKind: 'standalone_skill',
            rootName: path.basename(sourceRoot),
          },
        });
      }
      if (step.uses !== 'builtin/run-pipeline') continue;
      const resolution = childPipelineRefResolution(step, pipelineEnv, job.env);
      if (!resolution) continue;
      const [parentJobId, parentStepId] = bindingKey.split('\0');
      if (resolution.kind === 'unresolved') {
        const dismissal = input.dismissedReferences?.find(
          (candidate) =>
            candidate.kind === 'child_pipeline_ref' &&
            candidate.token === resolution.raw,
        );
        if (dismissal) {
          discovered.dismissedReferences.push(dismissal);
          continue;
        }
        discovered.blockers.push({
          code: 'UNRESOLVED_CHILD_PIPELINE_REF',
          subject: resolution.raw,
          origin: input.bindingKey ? 'transitive' : 'direct',
          message: unresolvedChildPipelineRefMessage(
            `${jobId}.${step.id}`,
            resolution.raw,
          ),
          ...(parentJobId && parentStepId
            ? { jobId: parentJobId, stepId: parentStepId }
            : {}),
          occurrences: [],
          referenceDismissal: {
            kind: 'child_pipeline_ref',
            token: resolution.raw,
          },
        });
        continue;
      }
      const displayName = resolution.raw;
      const childRef =
        resolution.kind === 'resolved' ? resolution.evaluated : resolution.raw;
      if (path.isAbsolute(childRef) || !isSafeCapabilityRelativePath(childRef))
        continue;
      const candidateRefs = path.extname(childRef)
        ? [childRef]
        : [childRef, `${childRef}.yaml`, `${childRef}.yml`];
      const roots = [
        ...(input.pipelineFileDir ? [input.pipelineFileDir] : []),
        ...(input.repoPath
          ? [
              ...getProjectPipelinesDirCandidates(input.repoPath),
              input.repoPath,
            ]
          : []),
      ];
      const storedChildPath = storedUserChildPipelinePath(
        childRef,
        candidateRefs,
      );
      const childPath =
        storedChildPath ??
        (await firstExistingPath(
          roots.flatMap((root) =>
            candidateRefs.map((candidate) => path.resolve(root, candidate)),
          ),
        ));
      const sourceRoot = storedChildPath
        ? path.dirname(storedChildPath)
        : childPath
          ? roots.find((root) => {
              const relative = path.relative(root, childPath);
              return !relative.startsWith('..') && !path.isAbsolute(relative);
            })
          : roots[0];
      if (!sourceRoot) continue;
      const memberPath = childPath
        ? path.relative(sourceRoot, childPath)
        : childRef;
      discovered.resources.push({
        kind: 'child_pipeline',
        displayName,
        invocationKeys: [displayName, childRef],
        bindingKey,
        descriptor: {
          sourceRoot,
          memberPath,
          exportRoot: sourceRoot,
          sourceVisibility: 'local',
          runtimeKind: 'plugin_fragment',
          rootName: `pipelines-${createHash('sha256')
            .update(sourceRoot)
            .digest('hex')
            .slice(0, 8)}`,
        },
      });
      if (!childPath || visited.has(childPath)) continue;
      visited.add(childPath);
      try {
        const childPipeline = parsePipelineText(
          await readFile(childPath, 'utf8'),
        );
        if (declaresAssets(childPipeline))
          discovered.childrenWithAssets.push(displayName);
        const providerByStep =
          resolvePipelinePackageProviderByStep(childPipeline);
        const sources = buildPipelineCapabilityPackageSources(
          childPipeline,
          providerByStep,
        );
        discovered.requests.push(
          ...sources.requests.map((request) => ({ ...request, bindingKey })),
        );
        if (parentJobId && parentStepId) {
          discovered.promptSources.push(
            ...sources.promptSources.map((source) => ({
              jobId: parentJobId,
              stepId: parentStepId,
              provider: source.provider,
              text: source.text,
              ...(source.unconfirmed ? { unconfirmed: true } : {}),
            })),
          );
          discovered.environmentRequirements.push(
            ...sources.environmentRequirements.map((requirement) => ({
              ...requirement,
              affectedSteps: [{ jobId: parentJobId, stepId: parentStepId }],
            })),
          );
        }
        Object.assign(
          discovered.capabilityInventoryEntryIdsByKey,
          await capabilityInventoryEntryIdsByKey(
            childPipeline,
            input.inventory,
          ),
        );
        const nested = await buildPortablePipelineResources({
          pipeline: childPipeline,
          inventory: input.inventory,
          pipelineFileDir: path.dirname(childPath),
          repoPath: input.repoPath,
          bindingKey,
          inheritedEnv: cascadeEnv(pipelineEnv, job.env, step.env),
          dismissedReferences: input.dismissedReferences,
          visited,
        });
        discovered.resources.push(...nested.resources);
        discovered.requests.push(...nested.requests);
        discovered.promptSources.push(...nested.promptSources);
        discovered.environmentRequirements.push(
          ...nested.environmentRequirements,
        );
        Object.assign(
          discovered.capabilityInventoryEntryIdsByKey,
          nested.capabilityInventoryEntryIdsByKey,
        );
        discovered.blockers.push(...nested.blockers);
        discovered.dismissedReferences.push(...nested.dismissedReferences);
        discovered.childrenWithAssets.push(...nested.childrenWithAssets);
      } catch {}
    }
  }
  return discovered;
}

function uniqueReferenceDismissals(
  dismissals: readonly PipelinePackageReferenceDismissal[],
): PipelinePackageReferenceDismissal[] {
  const seen = new Set<string>();
  return dismissals.filter(({ kind, token }) => {
    const key = `${kind}\0${token}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function analyzePackageRequest(
  input: PipelinePackageAnalyzeRequest,
  options: { persistDismissals?: boolean } = {},
): Promise<PipelinePackageAnalysisSummary> {
  const source: PipelineShareSource | undefined =
    pipelineResourceContextEnabled()
      ? (input.sourcePipeline ??
        (input.pipelineId
          ? { kind: 'stored', id: input.pipelineId }
          : undefined))
      : undefined;
  if (source) {
    await assertPipelineShareSourceContext(source);
    input = { ...input, rawPipeline: await readPipelineShareSource(source) };
  }
  const pipeline = parsePipelineText(input.rawPipeline);
  if (input.worktree) {
    validateId(input.worktree.projectId, 'projectId');
    validateId(input.worktree.worktreeId, 'worktreeId');
    validateOptionalRepoId(input.worktree.repoId, 'repoId');
  }
  const pipelineScope = input.pipelineId
    ? { pipelineId: input.pipelineId }
    : { draftHash: hashPipelinePackageYaml(input.rawPipeline) };
  const dismissalScope: PipelinePackageDismissalScope = input.worktree
    ? {
        worktree: projectDismissalWorktree(input.worktree),
        pipeline: pipelineScope,
      }
    : pipelineScope;
  const scopeKey = JSON.stringify(dismissalScope);
  const requestToken = Symbol(scopeKey);
  if (options.persistDismissals !== false)
    activeAnalysisRequests.set(scopeKey, requestToken);
  try {
    const { inventory, sources } = await loadPipelinePackageInventorySources();
    const repoLocal = input.worktree
      ? await buildRepoLocalInvocables(input.worktree)
      : undefined;
    const repoPath = input.worktree
      ? resolveWorktreeCwd(
          input.worktree.projectId,
          input.worktree.worktreeId,
          input.worktree.repoId,
        )
      : undefined;
    const storedPipelinePath = input.pipelineId
      ? localPipelineService.getPipelinePath(input.pipelineId)
      : undefined;
    const pipelineFileDir =
      storedPipelinePath?.success && storedPipelinePath.data
        ? path.dirname(storedPipelinePath.data)
        : undefined;
    const dismissedInvocations =
      options.persistDismissals === false &&
      input.dismissedInvocations !== undefined
        ? input.dismissedInvocations
        : await resolveDismissedInvocations(
            dismissalScope,
            scopeKey,
            requestToken,
            input.dismissedInvocations,
          );
    const portable = await buildPortablePipelineResources({
      pipeline,
      inventory,
      pipelineFileDir,
      repoPath,
      dismissedReferences: input.dismissedReferences,
    });
    const rootInventoryEntryIds = await capabilityInventoryEntryIdsByKey(
      pipeline,
      inventory,
    );
    const analysis = await analyzePipelinePackage({
      rawPipeline: input.rawPipeline,
      pipeline,
      providerByStep: resolvePipelinePackageProviderByStep(pipeline),
      invocableInventory: inventory,
      capabilityInventoryEntryIdsByKey: {
        ...rootInventoryEntryIds,
        ...portable.capabilityInventoryEntryIdsByKey,
      },
      sourceByInventoryEntryId: sources,
      repoLocalInvocables: repoLocal?.index,
      sourceByRepoLocalEntryId: repoLocal?.sources,
      dismissedInvocations,
      portableResources: portable.resources,
      additionalRequests: portable.requests,
      additionalPromptSources: portable.promptSources,
      additionalEnvironmentRequirements: portable.environmentRequirements,
      hostBlockers: [
        ...portable.blockers,
        ...(declaresAssets(pipeline)
          ? [
              {
                code: 'ASSETS_REQUIRE_AUTOMATION_SHARE' as const,
                subject: pipeline.name,
                message:
                  'This pipeline declares assets, which only travel with a schedule. Share the schedule that runs this pipeline instead.',
                occurrences: [],
              },
            ]
          : []),
        ...childAssetsBlockers(portable.childrenWithAssets),
      ],
      dismissedReferences: uniqueReferenceDismissals(
        portable.dismissedReferences,
      ),
    });
    if (options.persistDismissals !== false)
      await replaceDismissalsIfCurrent(
        dismissalScope,
        scopeKey,
        requestToken,
        analysis.summary.dismissedInvocations ?? [],
      );
    await registerAnalysisInDaemon(
      analysis,
      source ? { shareSource: source, shareBytes: input.rawPipeline } : {},
    );
    return analysis.summary;
  } finally {
    degradedDismissalReads.delete(requestToken);
    if (activeAnalysisRequests.get(scopeKey) === requestToken) {
      activeAnalysisRequests.delete(scopeKey);
    }
  }
}

export interface AnalyzeAutomationCapabilityPackageInput {
  rawContent: string;
  activityId?: string;
  selections: ChatTabPluginSelections;
  promptText?: string;
  worktree?: PackageWorktreeContext;
  pipelineContent?: string;
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
  pipelineDependencies?: AutomationPipelineDependency[];
  pipelineSelections?: string[];
  audience?: 'private' | 'team' | 'organization' | 'public';
  dismissedReferences?: PipelinePackageReferenceDismissal[];
  packagePipelines?: boolean;
}

export interface AnalyzeAutomationCapabilityPackageOptions {
  actionPipeline?: {
    source: AutomationPipelineSource;
    pipelineId: string;
    name?: string;
  };
}

function storedPipelineFilePath(pipelineId: string): string | undefined {
  const stored = localPipelineService.getPipelinePath(pipelineId);
  return stored.success ? stored.data : undefined;
}

interface PackagedPipelineSource extends PackagedAutomationPipeline {
  fileDir?: string;
}

export async function analyzeAutomationCapabilityPackage(
  input: AnalyzeAutomationCapabilityPackageInput,
  options: AnalyzeAutomationCapabilityPackageOptions = {},
): Promise<PipelinePackageAnalysisSummary> {
  if (input.activityId !== undefined)
    validateId(input.activityId, 'activityId');
  if (input.worktree) {
    validateId(input.worktree.projectId, 'projectId');
    validateId(input.worktree.worktreeId, 'worktreeId');
    validateOptionalRepoId(input.worktree.repoId, 'repoId');
  }
  const automationScope = input.activityId
    ? { automationId: input.activityId }
    : { draftHash: hashPipelinePackageYaml(input.rawContent) };
  const dismissalScope: PipelinePackageDismissalScope = input.worktree
    ? {
        worktree: projectDismissalWorktree(input.worktree),
        automation: automationScope,
      }
    : automationScope;
  const scopeKey = JSON.stringify(dismissalScope);
  const requestToken = Symbol(scopeKey);
  activeAnalysisRequests.set(scopeKey, requestToken);
  try {
    const { inventory, sources } = await loadPipelinePackageInventorySources();
    const repoLocal = input.worktree
      ? await buildRepoLocalInvocables(input.worktree)
      : undefined;
    const repoPath = input.worktree
      ? resolveWorktreeCwd(
          input.worktree.projectId,
          input.worktree.worktreeId,
          input.worktree.repoId,
        )
      : undefined;
    const homedir = os.homedir();
    const effectiveSelections = await resolveEffectivePluginSelectionRefs(
      input.selections,
    );
    const inventoryEntryIdsByKey: Record<string, string[]> = {};
    const mergeInventoryEntryIds = (
      entryIds: Record<string, string[]>,
    ): void => {
      for (const [key, ids] of Object.entries(entryIds)) {
        inventoryEntryIdsByKey[key] = Array.from(
          new Set([...(inventoryEntryIdsByKey[key] ?? []), ...ids]),
        );
      }
    };
    const selected = selectionInventoryKeys(effectiveSelections, inventory);
    mergeInventoryEntryIds(selected.entryIdsByKey);
    const requests: CapabilityPackageRequest[] = selected.keys.flatMap((key) =>
      (['claude', 'codex'] as const).map((provider) => ({
        key,
        provider,
        required: true,
        bindingKey: AUTOMATION_ACTION_BINDING_KEY,
      })),
    );
    const promptSources: CapabilityPackagePromptSource[] = [];
    const unpackageableLabels: string[] = [];
    const environmentRequirements: PipelinePackageEnvironmentRequirement[] = [];
    const portableResources: CapabilityPackagePortableResourceInput[] = [];
    const hostBlockers: PipelinePackageAnalysisBlocker[] = [];
    const childReferenceDismissals: PipelinePackageReferenceDismissal[] = [];
    const packagePipelines = input.packagePipelines !== false;
    const promptText =
      input.promptText === undefined
        ? undefined
        : canonicalizeSharedAutomationPrompt(input.promptText);
    if (promptText?.trim()) {
      promptSources.push({
        jobId: AUTOMATION_ACTION_BINDING_JOB_ID,
        stepId: AUTOMATION_ACTION_BINDING_STEP_ID,
        provider: 'claude',
        text: promptText,
        pipelineReferences: packagePipelines,
      });
    }
    const pipelineInventory = await buildAutomationPipelineInventory({
      repoPath,
    });
    const pipelineRequests = packagePipelines
      ? input.pipelineDependencies?.map(({ pipelineId, source }) => ({
          pipelineId,
          source,
        }))
      : undefined;
    const pipelineReferences = resolveAutomationPipelineReferences(
      {
        ...(promptText ? { promptText } : {}),
        inventory: pipelineInventory,
        ...(pipelineRequests ? { requests: pipelineRequests } : {}),
        ...(input.pipelineSelections
          ? { selections: input.pipelineSelections }
          : {}),
        ...(input.dismissedReferences
          ? { dismissedReferences: input.dismissedReferences }
          : {}),
      },
      {
        jobId: AUTOMATION_ACTION_BINDING_JOB_ID,
        stepId: AUTOMATION_ACTION_BINDING_STEP_ID,
      },
    );
    const automationPipelines: AutomationPipelinePortableInput[] = [];
    const packagedPipelines: PackagedPipelineSource[] = [];
    for (const resolved of packagePipelines
      ? pipelineReferences.pipelines
      : []) {
      let rawPipeline: string;
      try {
        rawPipeline = await readFile(resolved.path, 'utf8');
      } catch {
        continue;
      }
      automationPipelines.push({
        pipelineKey: resolved.key,
        name: resolved.name,
        source: resolved.source,
        rawContent: rawPipeline,
        bindingKey: AUTOMATION_ACTION_BINDING_KEY,
        sourcePath: resolved.path,
      });
      if (!resolved.selected) continue;
      try {
        const selected = parsePipelineText(rawPipeline);
        packagedPipelines.push({
          key: resolved.key,
          name: resolved.name,
          pipeline: selected,
          fileDir: pipelineFileDir(resolved.path),
        });
      } catch (error) {
        hostBlockers.push({
          code: 'INVALID_PACKAGE',
          subject: resolved.name,
          message: `"${resolved.name}" could not be read: ${
            error instanceof Error ? error.message : String(error)
          }`,
          occurrences: [],
        });
      }
    }
    if (input.pipelineContent !== undefined) {
      const pipeline = parsePipelineText(input.pipelineContent);
      const actionPipeline = packagePipelines
        ? options.actionPipeline
        : undefined;
      if (actionPipeline) {
        const actionPath =
          actionPipeline.source === 'user'
            ? storedPipelineFilePath(actionPipeline.pipelineId)
            : pipelineInventory.find(
                (entry) =>
                  entry.source === 'project' &&
                  entry.pipelineId === actionPipeline.pipelineId,
              )?.path;
        const name =
          actionPipeline.name?.trim() || pipeline.name.trim() || 'Pipeline';
        automationPipelines.push({
          pipelineKey: AUTOMATION_ACTION_PIPELINE_KEY,
          name,
          source: actionPipeline.source,
          rawContent: input.pipelineContent,
          bindingKey: AUTOMATION_ACTION_BINDING_KEY,
          ...(actionPath ? { sourcePath: actionPath } : {}),
        });
        packagedPipelines.push({
          key: AUTOMATION_ACTION_PIPELINE_KEY,
          name,
          pipeline,
          fileDir: pipelineFileDir(actionPath),
        });
        if (actionPipeline.source === 'user') {
          const local = await localCollectionSelectionRequests(
            pipeline,
            actionPipeline.pipelineId,
            inventory,
          );
          requests.push(...local.requests);
          mergeInventoryEntryIds(local.entryIdsByKey);
          unpackageableLabels.push(...local.unpackageableLabels);
        }
      } else {
        const pipelineSources = buildPipelineCapabilityPackageSources(
          pipeline,
          resolvePipelinePackageProviderByStep(pipeline),
        );
        requests.push(...pipelineSources.requests);
        promptSources.push(...pipelineSources.promptSources);
        environmentRequirements.push(
          ...pipelineSources.environmentRequirements,
        );
        mergeInventoryEntryIds(
          await capabilityInventoryEntryIdsByKey(pipeline, inventory),
        );
      }
    }
    const fileAssets: FileAssetPortableInput[] = [];
    const childrenWithAssets: string[] = [];
    for (const packaged of packagedPipelines) {
      const pipelineSources = buildPipelineCapabilityPackageSources(
        packaged.pipeline,
        resolvePipelinePackageProviderByStep(packaged.pipeline),
      );
      requests.push(...pipelineSources.requests);
      promptSources.push(...pipelineSources.promptSources);
      environmentRequirements.push(...pipelineSources.environmentRequirements);
      mergeInventoryEntryIds(
        await capabilityInventoryEntryIdsByKey(packaged.pipeline, inventory),
      );
      const portable = await buildPortablePipelineResources({
        pipeline: packaged.pipeline,
        inventory,
        pipelineFileDir: packaged.fileDir,
        repoPath,
        dismissedReferences: input.dismissedReferences,
      });
      portableResources.push(
        ...portable.resources.map((resource) => ({
          ...resource,
          idScope: packaged.key,
        })),
      );
      requests.push(...portable.requests);
      promptSources.push(...portable.promptSources);
      environmentRequirements.push(...portable.environmentRequirements);
      mergeInventoryEntryIds(portable.capabilityInventoryEntryIdsByKey);
      hostBlockers.push(...portable.blockers);
      childReferenceDismissals.push(...portable.dismissedReferences);
      childrenWithAssets.push(...portable.childrenWithAssets);
      if (input.audience === 'public') continue;
      const assets = packagedPipelineFileAssets(packaged, homedir);
      if (assets.ok) fileAssets.push(...assets.assets);
      else hostBlockers.push(assets.blocker);
    }
    hostBlockers.push(
      ...childAssetsBlockers(childrenWithAssets),
      ...publicAudienceAssetsBlockers(input.audience, packagedPipelines),
    );
    const dismissedInvocations = await resolveDismissedInvocations(
      dismissalScope,
      scopeKey,
      requestToken,
      input.dismissedInvocations,
    );
    const analysis = await analyzeCapabilityPackage({
      rawContent: input.pipelineContent ?? input.rawContent,
      invocableInventory: inventory,
      capabilityInventoryEntryIdsByKey: inventoryEntryIdsByKey,
      sourceByInventoryEntryId: sources,
      repoLocalInvocables: repoLocal?.index,
      sourceByRepoLocalEntryId: repoLocal?.sources,
      requests,
      promptSources,
      environmentRequirements,
      dismissedInvocations,
      portableResources,
      ...(packagePipelines
        ? {
            pipelineInventory,
            ...(pipelineRequests ? { pipelineRequests } : {}),
            ...(input.pipelineSelections
              ? { pipelineSelections: input.pipelineSelections }
              : {}),
            automationPipelines,
            fileAssets,
          }
        : {}),
      homedir,
      hostBlockers,
      dismissedReferences: uniqueReferenceDismissals([
        ...childReferenceDismissals,
        ...(input.dismissedReferences ?? []).filter(
          (dismissal) => dismissal.kind === 'pipeline_reference',
        ),
      ]),
    });
    await replaceDismissalsIfCurrent(
      dismissalScope,
      scopeKey,
      requestToken,
      analysis.summary.dismissedInvocations ?? [],
    );
    await registerAnalysisInDaemon(analysis);
    const unpackageableSelectionLabels = Array.from(
      new Set([
        ...effectiveSelections.mcpServerRefs.map((server) => server.serverId),
        ...effectiveSelections.warnings,
        ...unpackageableLabels,
      ]),
    );
    return {
      ...analysis.summary,
      ...(unpackageableSelectionLabels.length > 0
        ? { unpackageableSelectionLabels }
        : {}),
    };
  } finally {
    degradedDismissalReads.delete(requestToken);
    if (activeAnalysisRequests.get(scopeKey) === requestToken) {
      activeAnalysisRequests.delete(scopeKey);
    }
  }
}

type PackageInventory = Awaited<
  ReturnType<typeof loadPipelinePackageInventorySources>
>['inventory'];

function selectionInventoryKeys(
  selections: Pick<EffectivePluginSelectionRefs, 'skillRefs' | 'pluginRefs'>,
  inventory: PackageInventory,
): { keys: string[]; entryIdsByKey: Record<string, string[]> } {
  const entryIdsByKey: Record<string, string[]> = {};
  for (const skill of selections.skillRefs) {
    entryIdsByKey[`skill:${skill.sourceId}:${skill.skillName}`] =
      inventory.entries
        .filter(
          (entry) =>
            entry.enableRef.kind === 'skill' &&
            entry.enableRef.sourceId === skill.sourceId &&
            entry.enableRef.skillName === skill.skillName,
        )
        .map((entry) => entry.id);
  }
  for (const plugin of selections.pluginRefs) {
    entryIdsByKey[`plugin:${plugin.marketplaceId}:${plugin.pluginName}`] =
      inventory.entries
        .filter(
          (entry) =>
            entry.enableRef.kind === 'plugin' &&
            entry.enableRef.marketplaceId === plugin.marketplaceId &&
            entry.enableRef.pluginName === plugin.pluginName,
        )
        .map((entry) => entry.id);
  }
  return { keys: Object.keys(entryIdsByKey), entryIdsByKey };
}

function collectionSelectionProviderByStep(
  pipeline: Pipeline,
): Record<string, PipelinePackageStepProviders> {
  const providerByStep = resolvePipelinePackageProviderByStep(pipeline);
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const stepIds = assignStepIds(job.steps, jobId).map((step) => step.id);
    job.steps.forEach((step, index) => {
      const stepId = stepIds[index];
      if (
        stepId === undefined ||
        step.uses !== 'builtin/send-agent-message' ||
        typeof step.with?.model === 'string'
      )
        return;
      providerByStep[`${jobId}.${stepId}`] = [
        { provider: 'claude' },
        { provider: 'codex', unconfirmed: true },
      ];
    });
  }
  return providerByStep;
}

async function localCollectionSelectionRequests(
  pipeline: Pipeline,
  pipelineId: string,
  inventory: PackageInventory,
): Promise<{
  requests: CapabilityPackageRequest[];
  entryIdsByKey: Record<string, string[]>;
  unpackageableLabels: string[];
}> {
  const preferences = loadPipelinePluginCollectionPreferences({
    type: 'stored',
    source: 'user',
    value: pipelineId,
  });
  const collections: Array<{ collectionId: string; keys: string[] }> = [];
  const entryIdsByKey: Record<string, string[]> = {};
  const unpackageableLabels: string[] = [];
  for (const [collectionId, preference] of Object.entries(preferences)) {
    const effective = await resolveEffectivePluginSelectionRefs(
      preference.extraSelections,
    );
    const selected = selectionInventoryKeys(effective, inventory);
    Object.assign(entryIdsByKey, selected.entryIdsByKey);
    if (selected.keys.length > 0)
      collections.push({ collectionId, keys: selected.keys });
    unpackageableLabels.push(
      ...effective.mcpServerRefs.map((server) => server.serverId),
      ...effective.warnings,
    );
  }
  return {
    requests: pluginCollectionSelectionRequests(
      pipeline,
      collectionSelectionProviderByStep(pipeline),
      collections,
    ),
    entryIdsByKey,
    unpackageableLabels,
  };
}

export interface AnalyzeSubjectCapabilityPackageInput {
  rawContent: string;
  scopeKey: string;
  selections: ChatTabPluginSelections;
  promptTexts?: string[];
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
}

export async function analyzeSubjectCapabilityPackage(
  input: AnalyzeSubjectCapabilityPackageInput,
): Promise<PipelinePackageAnalysisSummary> {
  const requestToken = Symbol(input.scopeKey);
  activeAnalysisRequests.set(input.scopeKey, requestToken);
  try {
    const { inventory, sources } = await loadPipelinePackageInventorySources();
    const effectiveSelections = await resolveEffectivePluginSelectionRefs(
      input.selections,
    );
    const capabilityInventoryEntryIdsByKey: Record<string, string[]> = {};
    const requestedKeys: string[] = [];
    for (const skill of effectiveSelections.skillRefs) {
      const key = `skill:${skill.sourceId}:${skill.skillName}`;
      requestedKeys.push(key);
      capabilityInventoryEntryIdsByKey[key] = inventory.entries
        .filter(
          (entry) =>
            entry.enableRef.kind === 'skill' &&
            entry.enableRef.sourceId === skill.sourceId &&
            entry.enableRef.skillName === skill.skillName,
        )
        .map((entry) => entry.id);
    }
    for (const plugin of effectiveSelections.pluginRefs) {
      const key = `plugin:${plugin.marketplaceId}:${plugin.pluginName}`;
      requestedKeys.push(key);
      capabilityInventoryEntryIdsByKey[key] = inventory.entries
        .filter(
          (entry) =>
            entry.enableRef.kind === 'plugin' &&
            entry.enableRef.marketplaceId === plugin.marketplaceId &&
            entry.enableRef.pluginName === plugin.pluginName,
        )
        .map((entry) => entry.id);
    }
    const mcpLookup = portableMcpMetadataLookupOnce();
    const mcpRequirements = await Promise.all(
      effectiveSelections.mcpServerRefs.map((server) =>
        mcpSelectionToEnvironmentRequirement(server, mcpLookup),
      ),
    );
    const subjectDismissalScope = parseSubjectDismissalScope(input.scopeKey);
    const dismissedInvocations = await resolveDismissedInvocations(
      subjectDismissalScope,
      input.scopeKey,
      requestToken,
      input.dismissedInvocations,
    );
    const analysis = await analyzeCapabilityPackage({
      rawContent: input.rawContent,
      invocableInventory: inventory,
      capabilityInventoryEntryIdsByKey,
      sourceByInventoryEntryId: sources,
      requests: subjectCapabilityRequests(
        Array.from(new Set(requestedKeys)),
        inventory,
        capabilityInventoryEntryIdsByKey,
      ),
      promptSources: (input.promptTexts ?? [])
        .filter((text) => text.trim().length > 0)
        .map((text) => ({
          target: 'subject' as const,
          provider: 'claude' as const,
          text,
        })),
      environmentRequirements: mcpRequirements,
      dismissedInvocations,
    });
    await replaceDismissalsIfCurrent(
      subjectDismissalScope,
      input.scopeKey,
      requestToken,
      analysis.summary.dismissedInvocations ?? [],
    );
    await registerAnalysisInDaemon(analysis);
    return {
      ...analysis.summary,
      ...(effectiveSelections.warnings.length > 0
        ? { unpackageableSelectionLabels: effectiveSelections.warnings }
        : {}),
    };
  } finally {
    degradedDismissalReads.delete(requestToken);
    if (activeAnalysisRequests.get(input.scopeKey) === requestToken) {
      activeAnalysisRequests.delete(input.scopeKey);
    }
  }
}

export interface AnalyzeSkillCapabilityPackageInput {
  sourceId: string;
  skillName: string;
  rawSkill: string;
  worktree?: PackageWorktreeContext;
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
  cloudCopy?: true;
  cloudCopyBinding?: {
    accountId: string;
    audience: CloudCopyAudience;
  };
}

export async function analyzeSkillCapabilityPackage(
  input: AnalyzeSkillCapabilityPackageInput,
  options: { persistDismissals?: boolean } = {},
): Promise<PipelinePackageAnalysisSummary> {
  if (input.worktree) {
    validateId(input.worktree.projectId, 'projectId');
    validateId(input.worktree.worktreeId, 'worktreeId');
    validateOptionalRepoId(input.worktree.repoId, 'repoId');
  }
  const skillScopeKey = `skill:${input.sourceId}:${input.skillName}`;
  const skillScope = { sourceId: input.sourceId, skillName: input.skillName };
  const dismissalScope: PipelinePackageDismissalScope = input.worktree
    ? {
        worktree: projectDismissalWorktree(input.worktree),
        skill: skillScope,
      }
    : { skill: skillScope };
  const scopeKey = JSON.stringify(dismissalScope);
  const requestToken = Symbol(scopeKey);
  if (options.persistDismissals !== false)
    activeAnalysisRequests.set(scopeKey, requestToken);
  try {
    const { inventory, sources } = await loadPipelinePackageInventorySources();
    const repoLocal = input.worktree
      ? await buildRepoLocalInvocables(input.worktree)
      : undefined;
    const capabilityInventoryEntryIdsByKey: Record<string, string[]> = {
      [skillScopeKey]: inventory.entries
        .filter(
          (entry) =>
            entry.enableRef.kind === 'skill' &&
            entry.enableRef.sourceId === input.sourceId &&
            entry.enableRef.skillName === input.skillName,
        )
        .map((entry) => entry.id),
    };
    const requests = (['claude', 'codex'] as const).map((provider) => ({
      key: skillScopeKey,
      provider,
      required: true,
      bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    }));
    const dismissedInvocations =
      options.persistDismissals === false &&
      input.dismissedInvocations !== undefined
        ? input.dismissedInvocations
        : await resolveDismissedInvocations(
            dismissalScope,
            scopeKey,
            requestToken,
            input.dismissedInvocations,
          );
    const analysis = await analyzeCapabilityPackage({
      rawContent: input.rawSkill,
      ...(input.cloudCopy === true
        ? {
            cloudCopy: { gitIgnored: memberGitIgnored() },
          }
        : {}),
      invocableInventory: inventory,
      capabilityInventoryEntryIdsByKey,
      sourceByInventoryEntryId: sources,
      ...(repoLocal?.index ? { repoLocalInvocables: repoLocal.index } : {}),
      ...(repoLocal?.sources
        ? { sourceByRepoLocalEntryId: repoLocal.sources }
        : {}),
      requests,
      promptSources: [
        {
          target: 'subject',
          provider: 'claude',
          text: input.rawSkill,
        },
      ],
      environmentRequirements: skillEnvironmentRequirements(input.rawSkill),
      dismissedInvocations,
    });
    if (options.persistDismissals !== false)
      await replaceDismissalsIfCurrent(
        dismissalScope,
        scopeKey,
        requestToken,
        analysis.summary.dismissedInvocations ?? [],
      );
    await registerAnalysisInDaemon(analysis, {
      skill: {
        sourceId: input.sourceId,
        skillName: input.skillName,
        rawSkill: input.rawSkill,
        ...(input.cloudCopy === true ? { cloudCopy: true as const } : {}),
      },
    });
    if (input.cloudCopy === true && input.cloudCopyBinding !== undefined) {
      await bindCloudCopyAnalysis(
        analysis.summary.analysisId,
        input.cloudCopyBinding.accountId,
        input.cloudCopyBinding.audience,
      );
    }
    return analysis.summary;
  } finally {
    degradedDismissalReads.delete(requestToken);
    if (activeAnalysisRequests.get(scopeKey) === requestToken) {
      activeAnalysisRequests.delete(scopeKey);
    }
  }
}

function skillEnvironmentRequirements(
  rawSkill: string,
): PipelinePackageEnvironmentRequirement[] {
  return skillDependenciesToEnvironmentRequirements(
    extractSkillDependencies(rawSkill, {
      builtinToolNamespaces: [BRAND.tools.namespace],
      frontmatter: parseFrontmatterAndBody(rawSkill).frontmatter,
    }),
  );
}

export interface SkillAnalysisSubject {
  sourceId: string;
  skillName: string;
  contentHash: string;
  accountId: string | null;
  audience: CloudCopyAudience | null;
  cloudCopy: boolean;
}

function memberGitIgnored(): (
  descriptor: PipelinePackageSourceDescriptor,
) => Promise<GitIgnoredAnswer> {
  const byRoot = new Map<string, Promise<GitIgnoredAnswer>>();
  return (descriptor) => {
    const root =
      descriptor.runtimeKind === 'plugin_fragment'
        ? path.resolve(descriptor.sourceRoot)
        : path.resolve(descriptor.sourceRoot, descriptor.memberPath);
    let answer = byRoot.get(root);
    if (answer === undefined) {
      answer = import('./cloud-copy-git-ignored').then(
        ({ gitIgnoredPredicate }) => gitIgnoredPredicate(root),
      );
      byRoot.set(root, answer);
    }
    return answer;
  };
}

export async function analyzePluginForCloudCopy(input: {
  marketplaceId: string;
  pluginName: string;
}): Promise<PipelinePackageAnalysisSummary> {
  const { inventory, sources } = await loadPipelinePackageInventorySources();
  const key = `plugin:${input.marketplaceId}:${input.pluginName}`;
  const members = inventory.entries.filter(
    (entry) =>
      entry.enableRef.kind === 'plugin' &&
      entry.enableRef.marketplaceId === input.marketplaceId &&
      entry.enableRef.pluginName === input.pluginName,
  );
  const entryIds = members.map((entry) => entry.id);
  const providers = (['claude', 'codex'] as const).filter((provider) =>
    members.some((entry) => entry.provider === provider),
  );
  const analysis = await analyzeCapabilityPackage({
    rawContent: key,
    cloudCopy: { gitIgnored: memberGitIgnored() },
    invocableInventory: inventory,
    capabilityInventoryEntryIdsByKey: { [key]: entryIds },
    sourceByInventoryEntryId: sources,
    requests: (providers.length > 0
      ? providers
      : (['claude', 'codex'] as const)
    ).map((provider) => ({
      key,
      provider,
      required: true,
      bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    })),
  });
  await registerAnalysisInDaemon(analysis, {
    cloudCopy: {
      kind: 'plugin',
      marketplaceId: input.marketplaceId,
      pluginName: input.pluginName,
    },
  });
  return analysis.summary;
}

export async function skillAnalysisSubject(
  analysisId: string,
): Promise<SkillAnalysisSubject | null> {
  const inspected = await inspectPackageAnalysisInDaemon({ analysisId });
  return inspected.found ? inspected.skillSubject : null;
}

export async function bindCloudCopyAnalysis(
  analysisId: string,
  accountId: string,
  audience: CloudCopyAudience,
): Promise<void> {
  const result = await bindCloudCopyAnalysisInDaemon({
    analysisId,
    accountId,
    audience,
  });
  if (!result.bound) {
    throw new PackageAnalysisMissingError();
  }
}

export interface PackageConsentFacts {
  contentHash: string;
  ready: boolean;
  files: string[];
  withheld: string[];
  secretRefusal?: string;
}

export async function packageAnalysisConsentFacts(
  analysisId: string,
  selectedOptionalResourceIds: readonly string[],
): Promise<PackageConsentFacts | null> {
  const inspected = await inspectPackageAnalysisInDaemon({
    analysisId,
    selectedOptionalResourceIds: [...selectedOptionalResourceIds],
  });
  return inspected.found ? inspected.consentFacts : null;
}

export async function packageAnalysisResources(
  analysisId: string,
): Promise<PipelinePackageManifestV1['resources'] | null> {
  const inspected = await inspectPackageAnalysisInDaemon({ analysisId });
  return inspected.found ? inspected.resources : null;
}

export function cancelPackageAnalysis(analysisId: string): Promise<void> {
  const promise = cancelPackageAnalysisInDaemon({ analysisId }).then(
    () => undefined,
  );
  void promise.catch((error: unknown) => {
    logMainProcessWarn('[pipelines] Package analysis cancellation failed', {
      analysisId,
      code:
        error instanceof CanopyOperationError
          ? (error.payload.code ?? error.payload.kind)
          : 'unknown',
    });
  });
  return promise;
}

async function cancelPackageAnalysisBestEffort(
  analysisId: string,
): Promise<void> {
  try {
    await cancelPackageAnalysisInDaemon({ analysisId });
  } catch (error) {
    logMainProcessWarn(
      '[pipelines] Post-operation package analysis cleanup failed',
      {
        analysisId,
        code:
          error instanceof CanopyOperationError
            ? (error.payload.code ?? error.payload.kind)
            : 'unknown',
      },
    );
  }
}

export function selectPipelinePackageManifest(
  manifest: PipelinePackageManifestV1,
  selectedOptionalResourceIds: readonly string[],
  optionalBindings: readonly PipelinePackageBinding[] = [],
  publisherNoteSources?: PipelinePackageAnalysisInternal['publisherNoteSources'],
): PipelinePackageManifestV1 {
  const selectedOptional = new Set(selectedOptionalResourceIds);
  const included = new Set<string>();
  const pending = [
    ...manifest.bindings.flatMap((binding) => binding.resourceIds),
    ...selectedOptionalResourceIds,
  ];
  const resourcesById = new Map(
    manifest.resources.map((resource) => [resource.id, resource]),
  );
  const addClosure = (ids: readonly string[], target: Set<string>): void => {
    const closurePending = [...ids];
    while (closurePending.length > 0) {
      const id = closurePending.pop();
      if (!id || target.has(id)) continue;
      const resource = resourcesById.get(id);
      if (!resource) continue;
      target.add(id);
      closurePending.push(...resource.dependencyResourceIds);
    }
  };
  addClosure(pending, included);
  const bindings = new Map<string, Set<string>>();
  for (const binding of manifest.bindings) {
    bindings.set(
      capabilityPackageBindingKey(binding),
      new Set(binding.resourceIds.filter((id) => included.has(id))),
    );
  }
  for (const binding of optionalBindings) {
    const selectedRoots = binding.resourceIds.filter((id) =>
      selectedOptional.has(id),
    );
    if (selectedRoots.length === 0) continue;
    const selectedClosure = new Set<string>();
    addClosure(selectedRoots, selectedClosure);
    const key = capabilityPackageBindingKey(binding);
    const resourceIds = bindings.get(key) ?? new Set<string>();
    for (const id of Array.from(selectedClosure)) resourceIds.add(id);
    bindings.set(key, resourceIds);
  }
  const resources = manifest.resources.filter((resource) =>
    included.has(resource.id),
  );
  const publisherNotes = manifest.publisherNotes?.filter((note) => {
    const source = publisherNoteSources?.[note.id];
    return (
      source === undefined ||
      source.direct ||
      source.resourceIds.some((resourceId) => included.has(resourceId))
    );
  });
  const selectedManifest: PipelinePackageManifestV1 = {
    ...manifest,
    resources,
    bindings: Array.from(bindings.entries()).map(([key, resourceIds]) =>
      capabilityPackageBindingFromKey(key, Array.from(resourceIds).sort()),
    ),
    totalFiles: resources.reduce(
      (sum, resource) =>
        sum +
        resource.trees.reduce(
          (treeSum, tree) => treeSum + tree.entries.length,
          0,
        ),
      0,
    ),
    totalBytes: resources.reduce(
      (sum, resource) =>
        sum +
        resource.trees.reduce(
          (treeSum, tree) =>
            treeSum +
            tree.entries.reduce((entrySum, entry) => entrySum + entry.size, 0),
          0,
        ),
      0,
    ),
  };
  if (publisherNotes && publisherNotes.length > 0) {
    selectedManifest.publisherNotes = publisherNotes;
  } else {
    delete selectedManifest.publisherNotes;
  }
  return selectedManifest;
}

function retryable(error: unknown): boolean {
  return (
    error instanceof CanopyCloudClientError &&
    (error.code === 'network-error' ||
      (error.code === 'http-error' &&
        (error.status === 408 ||
          error.status === 429 ||
          (error.status !== undefined && error.status >= 500))))
  );
}

interface PackageAttempt {
  readonly deadline: number;
  readonly stillInTime?: () => void;
  readonly credentialContext?: CanopyCloudCredentialContext;
  readonly getWindow?: () => BrowserWindow | null;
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
    error instanceof CanopyCloudClientError &&
    error.retryAfterMs !== undefined
  ) {
    return Math.min(error.retryAfterMs, RETRY_AFTER_CAP_MS);
  }
  return 100 * 2 ** (attempt - 1) + Math.floor(Math.random() * 75);
}

function logPackageRequestFailure(
  stage: ShareFailureStage,
  attempt: number,
  startedAt: number,
  error: unknown,
  willRetry: boolean,
): void {
  const failure = shareFailureFromError(error, stage, { writeSent: true });
  logMainProcessInfo('[pipelines] Package request failed', {
    stage,
    attempt,
    durationMs: Date.now() - startedAt,
    willRetry,
    kind: failure.kind,
    commitState: failure.commitState,
    ...(failure.httpStatus !== undefined ? { status: failure.httpStatus } : {}),
    ...(failure.serverCode !== undefined ? { code: failure.serverCode } : {}),
    ...(failure.requestId !== undefined
      ? { requestId: failure.requestId }
      : {}),
  });
}

async function withRetry<T>(
  stage: ShareFailureStage,
  attempts: number,
  packageAttempt: PackageAttempt,
  task: (timeoutMs: number) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    packageAttempt.stillInTime?.();
    const remaining = packageAttempt.deadline - Date.now();
    if (remaining <= 0) {
      throw new ShareOperationError(
        'connection',
        PACKAGE_DEADLINE_MESSAGE,
        stage,
      );
    }
    const startedAt = Date.now();
    try {
      return await task(Math.min(PACKAGE_REQUEST_TIMEOUT_MS, remaining));
    } catch (error) {
      const delay = retryDelayMs(error, attempt);
      const willRetry =
        retryable(error) &&
        attempt < attempts &&
        Date.now() + delay < packageAttempt.deadline;
      logPackageRequestFailure(stage, attempt, startedAt, error, willRetry);
      if (!willRetry) {
        throw new ShareStageError(stage, error);
      }
      emitProgress(packageAttempt.getWindow, { stage: 'Retrying upload…' });
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function runBounded<T>(
  values: readonly T[],
  worker: (value: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(UPLOAD_CONCURRENCY, values.length) },
      async () => {
        while (next < values.length) {
          const index = next;
          next += 1;
          const value = values[index];
          if (value !== undefined) await worker(value);
        }
      },
    ),
  );
}

async function prepareAnalyzedCapabilityPackageInDaemon(request: {
  analysisId: string;
  selectedOptionalResourceIds: readonly string[];
  cloudCopyOf?: CloudCopySubject;
  cloudCopyAccountId?: string;
  cloudCopyAudience?: CloudCopyAudience;
  expectedShareSource?: PipelineShareSource;
  checkSkillSecret?: boolean;
}): Promise<{
  manifest: PipelinePackageManifestV1;
  readBlob: (sha256: string) => Promise<Uint8Array>;
  shareBytes?: string;
}> {
  const prepared = await prepareCommitPackageAnalysisInDaemon({
    analysisId: request.analysisId,
    selectedOptionalResourceIds: [...request.selectedOptionalResourceIds],
    ...(request.cloudCopyOf !== undefined
      ? { cloudCopyOf: request.cloudCopyOf }
      : {}),
    ...(request.cloudCopyAccountId !== undefined
      ? { cloudCopyAccountId: request.cloudCopyAccountId }
      : {}),
    ...(request.cloudCopyAudience !== undefined
      ? { cloudCopyAudience: request.cloudCopyAudience }
      : {}),
    ...(request.expectedShareSource !== undefined
      ? { expectedShareSource: request.expectedShareSource }
      : {}),
    ...(request.checkSkillSecret === true ? { checkSkillSecret: true } : {}),
  });
  switch (prepared.status) {
    case 'missing':
      throw new PackageAnalysisMissingError();
    case 'cloud_copy_mismatch':
      throw new ShareOperationError(
        'dependency-review',
        'This review was not made for adding this item to the cloud. Review it again.',
        'prepare',
      );
    case 'share_source_mismatch':
      throw new Error('Workflow unavailable (unknown-provenance)');
    case 'blocked':
      throw new PackageAnalysisBlockedError(prepared.secretRefusal);
    case 'stale':
      throw new ShareOperationError(
        'dependency-review',
        'Dependency files changed since analysis. Review the updated dependency list before sharing.',
        'prepare',
      );
    case 'skill_secret_detected':
      throw new SkillSecretDetectedError(prepared.message, 'prepare');
    case 'ready':
      return {
        manifest: prepared.manifest,
        readBlob: async (sha256) => {
          try {
            return await readPackageAnalysisBlobInDaemon({
              analysisId: request.analysisId,
              sha256,
            });
          } catch (error) {
            if (
              error instanceof CanopyOperationError &&
              (error.payload.code === 'core.catalog.packageAnalysis.notFound' ||
                error.payload.code ===
                  'core.catalog.packageAnalysis.blobNotFound')
            ) {
              throw new PackageAnalysisMissingError();
            }
            throw error;
          }
        },
        ...(prepared.shareBytes !== undefined
          ? { shareBytes: prepared.shareBytes }
          : {}),
      };
  }
}

export async function readAnalyzedCapabilityPackage(request: {
  analysisId: string;
  selectedOptionalResourceIds: readonly string[];
  cloudCopyOf?: CloudCopySubject;
  cloudCopyAccountId?: string;
  cloudCopyAudience?: CloudCopyAudience;
}): Promise<{
  manifest: PipelinePackageManifestV1;
  readBlob: (sha256: string) => Promise<Uint8Array>;
}> {
  return prepareAnalyzedCapabilityPackageInDaemon(request);
}

async function commitAnalyzedCapabilityPackage(
  request: {
    analysisId: string;
    selectedOptionalResourceIds: string[];
    cloudCopyAccountId?: string;
    cloudCopyAudience?: CloudCopyAudience;
  },
  getWindow?: () => BrowserWindow | null,
  beforeCommit?: () => Promise<void>,
  credentialContext?: CanopyCloudCredentialContext,
  stillInTime?: () => void,
): Promise<{ uploadId: string; packageRef: PipelinePackageRef }> {
  const { manifest, readBlob } = await prepareAnalyzedCapabilityPackageInDaemon(
    {
      ...request,
      checkSkillSecret: true,
    },
  );
  return commitCapabilityPackageUpload(
    manifest,
    readBlob,
    getWindow,
    beforeCommit,
    credentialContext,
    stillInTime,
  );
}

export async function commitCapabilityPackageUpload(
  manifest: PipelinePackageManifestV1,
  readBlob: (sha256: string) => Uint8Array | Promise<Uint8Array>,
  getWindow?: () => BrowserWindow | null,
  beforeCommit?: () => Promise<void>,
  givenCredentialContext?: CanopyCloudCredentialContext,
  stillInTime?: () => void,
): Promise<{ uploadId: string; packageRef: PipelinePackageRef }> {
  const scanned = await scanCapabilityPackage(manifest, readBlob);
  stillInTime?.();
  const startedAt = Date.now();
  emitProgress(getWindow, { stage: 'Preparing files…' });
  const credentialContext =
    givenCredentialContext ??
    (await resolveCanopyCloudCredentialContext().catch(() => undefined));
  const prepareAttempt: PackageAttempt = {
    deadline: packageDeadline(0, startedAt),
    ...(stillInTime === undefined ? {} : { stillInTime }),
    getWindow,
    ...(credentialContext ? { credentialContext } : {}),
  };
  const upload = await withShareStage('prepare', () =>
    withRetry('prepare', PREPARE_ATTEMPTS, prepareAttempt, (timeoutMs) =>
      startScannedPackageUpload(scanned, { timeoutMs, credentialContext }),
    ),
  );
  const packageAttempt: PackageAttempt = {
    ...prepareAttempt,
    deadline: packageDeadline(upload.missingBlobs.length, startedAt),
  };
  const total = upload.missingBlobs.length;
  if (total > 0) {
    let completed = 0;
    emitProgress(getWindow, { stage: 'Uploading files…', completed, total });
    await withShareStage('upload', () =>
      runBounded(upload.missingBlobs, async (sha256) => {
        const sendBlob = await upload.readBlob(sha256);
        await withRetry('upload', RETRY_ATTEMPTS, packageAttempt, (timeoutMs) =>
          sendBlob({ timeoutMs, credentialContext }),
        );
        completed += 1;
        emitProgress(getWindow, {
          stage: 'Uploading files…',
          completed,
          total,
        });
      }),
    );
  }
  if (beforeCommit) await withShareStage('access', beforeCommit);
  emitProgress(getWindow, { stage: 'Finishing upload…' });
  const committed = await withShareStage('commit', () =>
    withRetry('commit', COMMIT_ATTEMPTS, packageAttempt, (timeoutMs) =>
      upload.commit({ timeoutMs, credentialContext }),
    ),
  );
  return {
    uploadId: committed.uploadId,
    packageRef: { version: 1, digest: committed.digest },
  };
}

function automationPackageHasValidBindings(
  manifest: PipelinePackageManifestV1,
): boolean {
  const resourcesById = new Map(
    manifest.resources.map((resource) => [resource.id, resource]),
  );
  const reachable = new Set<string>();
  const pending = manifest.bindings.flatMap((binding) => binding.resourceIds);
  for (let index = 0; index < pending.length; index += 1) {
    const resourceId = pending[index];
    if (resourceId === undefined || reachable.has(resourceId)) continue;
    reachable.add(resourceId);
    pending.push(
      ...(resourcesById.get(resourceId)?.dependencyResourceIds ?? []),
    );
  }
  return manifest.resources.every(
    (resource) => resource.trees.length === 0 || reachable.has(resource.id),
  );
}

function assertAutomationPackageHasValidBindings(
  manifest: PipelinePackageManifestV1,
): void {
  if (!automationPackageHasValidBindings(manifest)) {
    throw new Error(
      'The workflow capability package contains an unbound resource.',
    );
  }
}

async function verifiedInstalledAutomationPackage(request: {
  localAutomationId: string;
  packageRef: PipelinePackageRef;
  expectedPackageContentHash?: string | null;
}): Promise<{ manifest: PipelinePackageManifestV1; packagePath: string }> {
  const install = await findCapabilityPackageInstallByOwner(getDataDir(), {
    kind: 'automation',
    localAutomationId: request.localAutomationId,
  });
  if (
    !install ||
    install.distributionMode === 'definition_only' ||
    install.packageDigest !== request.packageRef.digest
  ) {
    throw new ShareOperationError(
      'unavailable',
      'The installed workflow capability package is missing or invalid. Reinstall the workflow.',
    );
  }
  if (
    request.expectedPackageContentHash !== undefined &&
    request.expectedPackageContentHash !==
      (install.localContentHash ?? install.pipelineContentHash)
  ) {
    throw new ShareOperationError(
      'unavailable',
      'The workflow changed since this capability package was installed. Reinstall the workflow or share without local skills and plugins.',
    );
  }
  const packagePath = packagePathForDigest(install.packageDigest);
  const manifest = await verifyCachedPipelinePackage(
    packagePath,
    install.packageDigest,
  );
  if (
    !manifest ||
    manifest.pipelineContentHash !== install.pipelineContentHash
  ) {
    throw new ShareOperationError(
      'unavailable',
      'The installed workflow capability package is missing or invalid. Reinstall the workflow.',
    );
  }
  if (
    manifest.resources.some(
      (resource) =>
        resource.kind === 'automation_pipeline' ||
        resource.kind === 'file_asset',
    )
  ) {
    throw new ShareOperationError(
      'unavailable',
      AUTOMATION_SHARE_BLOCK_MESSAGES.installed_pipeline_dependencies,
    );
  }
  assertAutomationPackageHasValidBindings(manifest);
  return { manifest, packagePath };
}

async function commitInstalledAutomationCapabilityPackage(
  request: {
    localAutomationId: string;
    packageRef: PipelinePackageRef;
    expectedPackageContentHash?: string | null;
  },
  getWindow?: () => BrowserWindow | null,
): Promise<{ uploadId: string; packageRef: PipelinePackageRef }> {
  const { manifest, packagePath } =
    await verifiedInstalledAutomationPackage(request);
  return commitCapabilityPackageUpload(
    manifest,
    (sha256) => readFile(path.join(packagePath, 'blobs', sha256)),
    getWindow,
  );
}

export async function createReboundAutomationCapabilityPackage(
  request: {
    localAutomationId: string;
    packageRef: PipelinePackageRef;
    expectedPackageContentHash: string;
    reboundWorkflow: string;
  },
  workflowPipelineId: string,
  getWindow?: () => BrowserWindow | null,
): Promise<{
  capabilityPackage: PipelinePackageRef;
  committedPackageUploadId: string;
}> {
  const { manifest, packagePath } =
    await verifiedInstalledAutomationPackage(request);
  const workflowPath = storedPipelineFilePath(workflowPipelineId);
  const stored =
    workflowPath === undefined
      ? null
      : await readFile(workflowPath, 'utf8').catch(() => null);
  if (stored !== request.reboundWorkflow) {
    throw new ShareOperationError(
      'unavailable',
      'The schedule’s workflow changed while it was being shared. Try again.',
    );
  }
  const rebound = await rebindChatAutomationPackage(
    manifest,
    request.reboundWorkflow,
  );
  if (!rebound.ok) {
    throw new ShareOperationError(
      'unavailable',
      'This schedule’s installed skills can’t be shared with its workflow. Reinstall the schedule or share without local skills and plugins.',
    );
  }
  assertAutomationPackageHasValidBindings(rebound.manifest);
  const committed = await commitCapabilityPackageUpload(
    rebound.manifest,
    (sha256) => readFile(path.join(packagePath, 'blobs', sha256)),
    getWindow,
  );
  if (committed.packageRef.digest !== rebound.packageRef.digest) {
    throw new ShareOperationError(
      'unavailable',
      'The rebuilt capability package could not be verified. Try again.',
    );
  }
  return {
    capabilityPackage: committed.packageRef,
    committedPackageUploadId: committed.uploadId,
  };
}

export async function createPackagedSharedPipeline(
  request: PipelinePackageCreateSharedRequest,
  getWindow?: () => BrowserWindow | null,
): Promise<SharedPipelineDetail> {
  const scoped = pipelineResourceContextEnabled();
  const source: PipelineShareSource | undefined = scoped
    ? (request.sourcePipeline ??
      (request.sourcePipelineId
        ? { kind: 'stored', id: request.sourcePipelineId }
        : undefined))
    : undefined;
  const inspected = await inspectPackageAnalysisInDaemon({
    analysisId: request.analysisId,
  });
  if (!inspected.found) throw new PackageAnalysisMissingError();
  if (scoped && (source || inspected.shareSource)) {
    if (
      !source ||
      !inspected.shareSource ||
      !isDeepStrictEqual(source, inspected.shareSource) ||
      inspected.hasShareBytes !== true
    )
      throw new Error('Workflow unavailable (unknown-provenance)');
    await withShareStage('access', () =>
      assertPipelineShareSourceContext(source),
    );
  }
  const prepared = await prepareAnalyzedCapabilityPackageInDaemon({
    analysisId: request.analysisId,
    selectedOptionalResourceIds: request.selectedOptionalResourceIds ?? [],
    ...(source ? { expectedShareSource: source } : {}),
    checkSkillSecret: true,
  });
  const rawPipeline = source ? prepared.shareBytes : request.rawPipeline;
  if (rawPipeline === undefined)
    throw new Error('Workflow unavailable (unknown-provenance)');
  const authorize = async (): Promise<void> => {
    if (source)
      await authorizeSharedPipelineCreate(request, (): Promise<string> =>
        Promise.resolve(rawPipeline),
      );
    else await authorizeSharedPipelineCreate(request);
  };
  if (scoped) await withShareStage('access', authorize);
  const committed = await commitCapabilityPackageUpload(
    prepared.manifest,
    prepared.readBlob,
    getWindow,
    scoped ? authorize : undefined,
  );
  emitProgress(getWindow, { stage: 'Publishing pipeline…' });
  const publication: Parameters<typeof createSharedPipeline>[0] = {
    rawPipeline,
    sourcePipelineId: request.sourcePipelineId,
    ...(source ? { sourcePipeline: source } : {}),
    shareScope: request.shareScope,
    teamId: request.teamId,
    organizationId: request.organizationId,
    distributionMode: 'package',
    committedPackageUploadId: committed.uploadId,
  };
  const created = request.remoteId
    ? await updateSharedPipeline(request.remoteId, rawPipeline, {
        expectedContentHash: request.expectedContentHash,
        shareScope: request.shareScope,
        teamId: request.teamId,
        organizationId: request.organizationId,
        distributionMode: 'package',
        committedPackageUploadId: committed.uploadId,
        revokePublicShare: request.revokePublicShare,
      })
    : await (source
        ? createSharedPipeline(publication, () => Promise.resolve(rawPipeline))
        : createSharedPipeline(publication));
  await cancelPackageAnalysisBestEffort(request.analysisId);
  return created;
}

export const SHARED_PACKAGE_REVIEW_REQUIRED_MESSAGE =
  'This workflow is shared with its dependencies, and this edit changes what would be packaged. Open Share to review the dependencies and re-share it; the edit was not saved.';

function hasUnresolvedPortableResourceReference(
  rawPipeline: string,
  manifest: PipelinePackageManifestV1,
): boolean {
  const pipeline = parsePipelineText(rawPipeline);
  return Object.entries(pipeline.jobs).some(([jobId, job]) =>
    assignStepIds(job.steps, jobId).some((step) => {
      if (step.uses?.startsWith('project/')) {
        return !manifest.resources.some(
          (resource) =>
            resource.kind === 'pipeline_action' &&
            resource.displayName === step.uses,
        );
      }
      if (step.uses !== 'builtin/run-pipeline') return false;
      const resolution = childPipelineRefResolution(
        step,
        pipeline.env,
        job.env,
      );
      if (!resolution) return false;
      if (resolution.kind === 'unresolved') return true;
      const childRef =
        resolution.kind === 'resolved' ? resolution.evaluated : resolution.raw;
      return !manifest.resources.some(
        (resource) =>
          resource.kind === 'child_pipeline' &&
          resource.displayName === resolution.raw &&
          resource.invocationKeys.includes(childRef),
      );
    }),
  );
}

export async function updateSharedPipelinePreservingPackage(
  remoteId: string,
  rawPipeline: string,
  current?: SharedPipelineDetail,
  options: Parameters<typeof updateSharedPipeline>[2] = {},
): Promise<SharedPipelineDetail> {
  const scoped = pipelineResourceContextEnabled();
  const contextSnapshot = scoped ? await pipelineContextSnapshot() : undefined;
  const currentDetail = current ?? (await getSharedPipeline(remoteId));
  if (currentDetail.distributionMode !== 'package') {
    return Object.values(options).some((value) => value !== undefined)
      ? updateSharedPipeline(remoteId, rawPipeline, options)
      : updateSharedPipeline(remoteId, rawPipeline);
  }
  if (contextSnapshot !== undefined) {
    await assertPipelineContext({ owner: currentDetail.owner });
    await assertPipelineContextSnapshot(contextSnapshot);
  }
  const authorize = async (): Promise<void> => {
    if (contextSnapshot === undefined) return;
    await getSharedPipeline(remoteId);
    await assertPipelineContextSnapshot(contextSnapshot);
  };
  const summary = await analyzePackageRequest({ rawPipeline });
  try {
    const inspected = await inspectPackageAnalysisInDaemon({
      analysisId: summary.analysisId,
    });
    if (
      !inspected.found ||
      summary.state !== 'ready' ||
      !summary.manifest ||
      summary.blockers.length > 0
    ) {
      throw new Error(SHARED_PACKAGE_REVIEW_REQUIRED_MESSAGE);
    }
    if (hasUnresolvedPortableResourceReference(rawPipeline, summary.manifest)) {
      throw new Error(SHARED_PACKAGE_REVIEW_REQUIRED_MESSAGE);
    }
    const summaryResourceIds = new Set(
      (currentDetail.package?.resources ?? []).map((resource) => resource.id),
    );
    const previousResourceIds = new Set(
      groupCapabilityPackageProviderTwins(summary.manifest.resources)
        .filter((group) =>
          group.some((resource) => summaryResourceIds.has(resource.id)),
        )
        .flatMap((group) => group.map((resource) => resource.id)),
    );
    const selectedOptionalResourceIds = inspected.optionalBindings
      .flatMap((binding) => binding.resourceIds)
      .filter((id) => previousResourceIds.has(id));
    const included = selectPipelinePackageManifest(
      summary.manifest,
      selectedOptionalResourceIds,
      inspected.optionalBindings,
      inspected.publisherNoteSources,
    ).resources;
    const needsConsent = included.some(
      (resource) =>
        (resource.sourceVisibility === 'private' ||
          resource.sourceVisibility === 'local') &&
        !previousResourceIds.has(resource.id),
    );
    if (needsConsent) throw new Error(SHARED_PACKAGE_REVIEW_REQUIRED_MESSAGE);
    const committed = await commitAnalyzedCapabilityPackage(
      {
        analysisId: summary.analysisId,
        selectedOptionalResourceIds,
      },
      undefined,
      scoped ? authorize : undefined,
    );
    return await updateSharedPipeline(remoteId, rawPipeline, {
      ...options,
      distributionMode: 'package',
      committedPackageUploadId: committed.uploadId,
    });
  } finally {
    await cancelPackageAnalysisBestEffort(summary.analysisId);
  }
}

export async function createPackagedAutomationCapabilityPackage(
  request: CommitAutomationCapabilityPackageRequest,
  getWindow?: () => BrowserWindow | null,
): Promise<{
  capabilityPackage: PipelinePackageRef;
  committedPackageUploadId: string;
}> {
  if ('reboundWorkflow' in request)
    throw new ShareOperationError(
      'unavailable',
      'A rebuilt package needs the schedule’s workflow.',
    );
  const committed =
    'analysisId' in request
      ? await commitAnalyzedCapabilityPackage(
          {
            analysisId: request.analysisId,
            selectedOptionalResourceIds:
              request.selectedOptionalResourceIds ?? [],
          },
          getWindow,
        )
      : await commitInstalledAutomationCapabilityPackage(request, getWindow);
  return {
    capabilityPackage: committed.packageRef,
    committedPackageUploadId: committed.uploadId,
  };
}

export async function createSubjectCapabilityPackage(
  request: {
    analysisId: string;
    selectedOptionalResourceIds?: string[];
  },
  getWindow?: () => BrowserWindow | null,
  credentialContext?: CanopyCloudCredentialContext,
  stillInTime?: () => void,
): Promise<{
  capabilityPackage: PipelinePackageRef;
  committedPackageUploadId: string;
}> {
  const committed = await commitAnalyzedCapabilityPackage(
    {
      analysisId: request.analysisId,
      selectedOptionalResourceIds: [
        ...(request.selectedOptionalResourceIds ?? []),
      ],
    },
    getWindow,
    undefined,
    credentialContext,
    stillInTime,
  );
  return {
    capabilityPackage: committed.packageRef,
    committedPackageUploadId: committed.uploadId,
  };
}

export async function createSkillCloudCopyCapabilityPackage(
  request: {
    analysisId: string;
    selectedOptionalResourceIds: readonly string[];
  },
  audience: CloudCopyAudience,
  credentialContext: CanopyCloudCredentialContext,
  stillInTime?: () => void,
): Promise<{
  capabilityPackage: PipelinePackageRef;
  committedPackageUploadId: string;
}> {
  const accountId = credentialContext.apiKey
    ? credentialContext.account?.id.trim()
    : undefined;
  if (!accountId) {
    throw new ShareOperationError(
      'dependency-review',
      'This review was not made for adding this item to the cloud. Review it again.',
      'prepare',
    );
  }
  const committed = await commitAnalyzedCapabilityPackage(
    {
      analysisId: request.analysisId,
      selectedOptionalResourceIds: [...request.selectedOptionalResourceIds],
      cloudCopyAccountId: accountId,
      cloudCopyAudience: audience,
    },
    undefined,
    undefined,
    credentialContext,
    stillInTime,
  );
  return {
    capabilityPackage: committed.packageRef,
    committedPackageUploadId: committed.uploadId,
  };
}

export function packagePathForDigest(digest: string): string {
  return `${getPipelinePackagesDir()}/packages/${digest.slice('pp:v1:'.length)}`;
}

export async function listPackageInstalls(): Promise<
  PipelinePackageInstallRecordV1[]
> {
  return listPipelinePackageInstalls(getDataDir());
}

export async function removePackageInstall(
  observed: PipelinePackageInstallRecordV1,
): Promise<void> {
  const ifRecord = pipelineInstallAsCapabilityRecord(observed);
  await removePackageInstallInDaemon(ifRecord.owner, { ifRecord });
}

export async function keepInstalledWorkflowMark(
  localPipelineId: string,
): Promise<void> {
  if (readStoredPipelinePresence(localPipelineId) === 'absent') return;
  if (!(await markUserPipelineInstalledCopy(localPipelineId)))
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      WORKFLOW_STATE_UNAVAILABLE,
    );
}

export async function schedulePackageDigests(
  localPipelineId: string,
): Promise<string[]> {
  const text = localPipelineService.getPipelineText(localPipelineId);
  if (!text.success || text.data === undefined) return [];
  const contentHash = hashPipelinePackageYaml(text.data);
  const [{ getAutomationsService }, { possibleStoredSchedulePipelineId }] =
    await Promise.all([
      import('../automations/service'),
      import('../automations/workflow-schedules'),
    ]);
  const schedules = new Set(
    (await getAutomationsService().allActivities())
      .filter(
        (activity) =>
          possibleStoredSchedulePipelineId(activity) === localPipelineId,
      )
      .map(({ id }) => id),
  );
  const digests = new Set<string>();
  for (const record of await listCapabilityPackageInstalls(getDataDir()))
    if (
      record.owner.kind === 'automation' &&
      schedules.has(record.owner.localAutomationId) &&
      record.distributionMode !== 'definition_only' &&
      record.packageDigest !== undefined &&
      record.pipelineContentHash === contentHash
    )
      digests.add(record.packageDigest);
  return [...digests].sort();
}

async function dropStalePipelineInstall(
  install: PipelinePackageInstallRecordV1,
): Promise<void> {
  await keepInstalledWorkflowMark(install.localPipelineId);
  await restorePackageInstallInDaemon(
    { kind: 'pipeline', localPipelineId: install.localPipelineId },
    pipelineInstallAsCapabilityRecord(install),
    null,
  );
}

export async function dropPackageInstallInBackground(
  localPipelineId: string,
  replay?: PipelinePackageRetirementReplay,
): Promise<void> {
  const root = getDataDir();
  const boundRow =
    replay === undefined
      ? undefined
      : readBoundPipelineRetirement(root, localPipelineId, replay).then(
          (bound) => {
            if (!bound.found)
              throw new PendingPackageDetachNotRecordedError(
                new Error(
                  `Missing pre-commit package retirement binding for ${replay.op}:${localPipelineId}`,
                ),
              );
            return bound.record;
          },
          (error: unknown) => {
            logMainProcessWarn(
              '[pipelines] Could not read bound package retirement record',
              error,
            );
            throw new PendingPackageDetachNotRecordedError(error);
          },
        );
  const detach = observePipelineDetach(root, localPipelineId, boundRow);
  let observed: CapabilityPackageInstallRecordV1 | null;
  try {
    observed = await detach.observed;
  } catch (error) {
    detach.settled();
    if (error instanceof PendingPackageDetachNotRecordedError) throw error;
    logMainProcessWarn(
      '[pipelines] Could not read a package install record',
      error,
    );
    return;
  }
  if (!observed) {
    detach.settled();
    return;
  }
  let key: string = randomUUID();
  let markerError: unknown;
  try {
    key = await recordPendingPipelineDetach(
      root,
      localPipelineId,
      key,
      observed,
    );
  } catch (error) {
    markerError = error;
    logMainProcessWarn(
      '[pipelines] Could not persist pending package detach marker',
      error,
    );
  }
  const attempt = async (delayMs: number): Promise<void> => {
    if (getDataDir() !== root) return detach.settled();
    try {
      await restorePackageInstallInDaemon(observed.owner, observed, null, key);
      await clearPendingPipelineDetach(root, localPipelineId, observed).catch(
        (error: unknown) => {
          logMainProcessWarn(
            '[pipelines] Could not clear pending package detach marker',
            error,
          );
        },
      );
      detach.settled();
    } catch (error) {
      if (delayMs === 1000)
        logMainProcessWarn('[pipelines] Retrying package detach', error);
      const timer = setTimeout(() => {
        void attempt(Math.min(60000, delayMs * 2));
      }, delayMs);
      timer.unref?.();
    }
  };
  void attempt(1000);
  if (markerError !== undefined)
    throw new PendingPackageDetachNotRecordedError(markerError);
}

export class PendingPackageDetachNotRecordedError extends Error {
  declare readonly cause?: unknown;

  constructor(cause: unknown) {
    super(
      'The change was saved, but its previous workflow package could not be retired on disk. It stays retired until the app restarts. Save again to retry.',
    );
    this.name = 'PendingPackageDetachNotRecordedError';
    this.cause = cause;
  }
}

export async function flushPendingPipelinePackageDetaches(
  signal: AbortSignal,
  skipPipelineIds?: ReadonlySet<string>,
): Promise<void> {
  const root = getDataDir();
  for (const entry of await listPendingPipelineDetaches(root)) {
    signal.throwIfAborted();
    if (entry.record.owner.kind !== 'pipeline') continue;
    const localPipelineId = entry.record.owner.localPipelineId;
    if (skipPipelineIds?.has(localPipelineId)) continue;
    try {
      await keepInstalledWorkflowMark(localPipelineId);
      await restorePackageInstallInDaemon(
        entry.record.owner,
        entry.record,
        null,
        entry.idempotencyKey,
      );
      await clearPendingPipelineDetach(root, localPipelineId, entry.record);
    } catch (error) {
      if (signal.aborted) throw error;
      logMainProcessWarn('[pipelines] Retrying package detach later', error);
    }
  }
}

export async function installedPipelinePackageDigest(
  localPipelineId: string,
): Promise<string | undefined> {
  const install = (await listPackageInstalls()).find(
    (record) => record.localPipelineId === localPipelineId,
  );
  if (!install || install.distributionMode === 'definition_only')
    return undefined;
  const pipelinePath = localPipelineService.getPipelinePath(localPipelineId);
  if (!pipelinePath.success || !pipelinePath.data) return undefined;
  const rawPipeline = await readFile(pipelinePath.data, 'utf8');
  if (hashPipelinePackageYaml(rawPipeline) !== install.pipelineContentHash)
    return undefined;
  const manifest = await verifyCachedPipelinePackage(
    packagePathForDigest(install.packageDigest),
    install.packageDigest,
  );
  if (
    !manifest ||
    !pipelinePackageCarriesPipeline(manifest, install.pipelineContentHash)
  )
    throw new Error(
      'The installed workflow package is missing or invalid. Reinstall it from the share link.',
    );
  return install.packageDigest;
}

export async function resolveInstalledPipelinePackageForExecution(
  localPipelineId: string,
  admittedDocument?: string,
): Promise<
  | {
      digest: string;
      rawPipeline: string;
      manifest: PipelinePackageManifestV1;
      cachedPackagePath: string;
      source: { kind: 'pipeline'; localPipelineId: string };
    }
  | undefined
> {
  const install = (await listPackageInstalls()).find(
    (record) => record.localPipelineId === localPipelineId,
  );
  if (!install || install.distributionMode === 'definition_only') {
    return undefined;
  }
  let rawPipeline = admittedDocument;
  if (rawPipeline === undefined) {
    const pipelinePath = localPipelineService.getPipelinePath(localPipelineId);
    if (!pipelinePath.success || !pipelinePath.data) {
      await dropStalePipelineInstall(install);
      return undefined;
    }
    rawPipeline = await readFile(pipelinePath.data, 'utf8');
  }
  if (hashPipelinePackageYaml(rawPipeline) !== install.pipelineContentHash) {
    await dropStalePipelineInstall(install);
    return undefined;
  }
  const cachedPackagePath = packagePathForDigest(install.packageDigest);
  const manifest = await verifyCachedPipelinePackage(
    cachedPackagePath,
    install.packageDigest,
  );
  if (
    !manifest ||
    !pipelinePackageCarriesPipeline(manifest, install.pipelineContentHash)
  ) {
    throw new Error(
      'The installed workflow package is missing or invalid. Reinstall it from the share link.',
    );
  }
  return {
    digest: install.packageDigest,
    rawPipeline,
    manifest,
    cachedPackagePath,
    source: { kind: 'pipeline', localPipelineId },
  };
}

export interface AutomationCapabilityPackageSource {
  remoteId: string;
  packageRef: PipelinePackageRef;
  publicShare?: boolean;
  source?: 'shared' | 'public' | 'curated';
}

export interface DownloadedAutomationCapabilityPackage {
  digest: string;
  manifest: PipelinePackageManifestV1;
  fetchBlob: (sha256: string) => Promise<Uint8Array>;
}

export async function downloadAutomationCapabilityPackage(
  input: AutomationCapabilityPackageSource,
): Promise<DownloadedAutomationCapabilityPackage> {
  const source = input.source ?? (input.publicShare ? 'public' : 'shared');
  const download =
    source === 'public'
      ? await getPublicAutomationPackage(
          input.remoteId,
          input.packageRef.digest,
        )
      : source === 'curated'
        ? await getCuratedAutomationPackage(
            input.remoteId,
            input.packageRef.digest,
          )
        : await getAutomationPackage(input.remoteId, input.packageRef.digest);
  if (download.digest !== input.packageRef.digest) {
    throw new Error(
      'The workflow capability package changed. Refresh and review it before installing.',
    );
  }
  assertAutomationPackageHasValidBindings(download.manifest);
  return {
    digest: download.digest,
    manifest: download.manifest,
    fetchBlob: (sha256) =>
      source === 'public'
        ? getPublicAutomationPackageBlob(
            input.remoteId,
            input.packageRef.digest,
            sha256,
          )
        : source === 'curated'
          ? getCuratedAutomationPackageBlob(
              input.remoteId,
              input.packageRef.digest,
              sha256,
            )
          : getAutomationPackageBlob(
              input.remoteId,
              input.packageRef.digest,
              sha256,
            ),
  };
}

export async function cacheAutomationCapabilityPackage(
  download: DownloadedAutomationCapabilityPackage,
): Promise<string> {
  return installPipelinePackageAtomically({
    packagesRoot: getPipelinePackagesDir(),
    digest: download.digest,
    manifest: download.manifest,
    fetchBlob: download.fetchBlob,
  });
}

export interface AutomationPackageWriteOptions {
  readonly restoresOnFailure?: boolean;
  readonly onWrite?: (write: AutomationPackageInstallWrite) => void;
}

export interface AutomationPackageInstallWrite {
  readonly previous: CapabilityPackageInstallRecordV1 | null;
  readonly wrote: CapabilityPackageInstallRecordV1 | null;
  readonly refused: boolean;
}

const AUTOMATION_PACKAGE_SWAP_ATTEMPTS = 3;

async function swapAutomationPackageInstall(
  owner: { kind: 'automation'; localAutomationId: string },
  next: CapabilityPackageInstallRecordV1 | null,
  options: AutomationPackageWriteOptions,
): Promise<CapabilityPackageInstallRecordV1 | null> {
  const dataRoot = getDataDir();
  for (let attempt = 1; ; attempt += 1) {
    const previous = await findCapabilityPackageInstallByOwner(dataRoot, owner);
    let restored: boolean | undefined;
    try {
      restored = await restorePackageInstallInDaemon(owner, previous, next);
    } finally {
      options.onWrite?.({ previous, wrote: next, refused: restored === false });
    }
    if (restored) return previous;
    if (attempt >= AUTOMATION_PACKAGE_SWAP_ATTEMPTS)
      throw new Error(
        "The automation's package install changed while it was being updated. Try again.",
      );
  }
}

async function releaseAfterWrite(
  packageDigest: string,
  written: boolean,
  options: AutomationPackageWriteOptions,
  releasingAutomationId: string,
): Promise<void> {
  if (written) {
    if (options.restoresOnFailure !== true) {
      await releaseAutomationPackagePipelineInstalls(
        packageDigest,
        releasingAutomationId,
      );
      return;
    }
    await releaseAutomationPackagePipelineInstalls(
      packageDigest,
      releasingAutomationId,
    ).catch((error: unknown) => {
      logMainProcessWarn(
        '[pipelines] Releasing a replaced automation package failed; its workflows stay linked',
        error,
      );
    });
    return;
  }
  if (options.restoresOnFailure === true) return;
  await releaseAutomationPackagePipelineInstalls(
    packageDigest,
    releasingAutomationId,
  ).catch(() => undefined);
}

export async function installAutomationCapabilityPackage(
  input: AutomationCapabilityPackageSource & {
    localAutomationId: string;
    localContentHash?: string;
  },
  options: AutomationPackageWriteOptions = {},
): Promise<void> {
  const download = await downloadAutomationCapabilityPackage(input);
  const lease = leasePipelinePackage(getPipelinePackagesDir(), download.digest);
  try {
    await cacheAutomationCapabilityPackage(download);
    await writeAutomationCapabilityPackageInstall(
      {
        owner: {
          kind: 'automation',
          localAutomationId: input.localAutomationId,
        },
        originExternalId: input.remoteId,
        ...(input.localContentHash !== undefined
          ? { localContentHash: input.localContentHash }
          : {}),
        pipelineContentHash: download.manifest.pipelineContentHash,
        packageDigest: download.digest,
        installedAt: new Date().toISOString(),
      },
      options,
    );
  } finally {
    lease.release();
  }
}

export async function writeAutomationCapabilityPackageInstall(
  row: CapabilityPackageInstallRecordV1 & {
    owner: { kind: 'automation'; localAutomationId: string };
    packageDigest: string;
  },
  options: AutomationPackageWriteOptions = {},
): Promise<void> {
  let previous: CapabilityPackageInstallRecordV1 | null = null;
  let written = false;
  try {
    previous = await swapAutomationPackageInstall(row.owner, row, {
      ...options,
      onWrite: (write) => {
        previous = write.refused ? null : write.previous;
        options.onWrite?.(write);
      },
    });
    written = true;
  } finally {
    if (
      previous &&
      previous.distributionMode !== 'definition_only' &&
      previous.packageDigest !== row.packageDigest
    ) {
      await releaseAfterWrite(
        previous.packageDigest,
        written,
        options,
        row.owner.localAutomationId,
      );
    }
  }
}

export async function releaseAutomationPackagePipelineInstalls(
  packageDigest: string,
  releasingAutomationId?: string,
): Promise<void> {
  const dataRoot = getDataDir();
  const records = await listCapabilityPackageInstalls(dataRoot);
  const isPackageRecord = (record: (typeof records)[number]): boolean =>
    record.distributionMode !== 'definition_only' &&
    record.packageDigest === packageDigest;
  if (
    records.some(
      (record) => record.owner.kind !== 'pipeline' && isPackageRecord(record),
    )
  ) {
    return;
  }
  const [{ getAutomationsService }, { possibleStoredSchedulePipelineId }] =
    await Promise.all([
      import('../automations/service'),
      import('../automations/workflow-schedules'),
    ]);
  const scheduled = new Set(
    (await getAutomationsService().allActivities())
      .filter((activity) => activity.id !== releasingAutomationId)
      .map(possibleStoredSchedulePipelineId),
  );
  const observed = records.filter(
    (record) =>
      record.owner.kind === 'pipeline' &&
      isPackageRecord(record) &&
      !scheduled.has(record.owner.localPipelineId),
  );
  if (observed.length === 0) return;
  if (observed.length > PIPELINE_PACKAGE_RELEASE_MAX_ROWS) {
    logMainProcessWarn(
      '[pipelines] A package links more workflows than one release takes; they stay linked',
      { packageDigest, rows: observed.length },
    );
    return;
  }
  for (const { owner } of observed)
    if (owner.kind === 'pipeline')
      await keepInstalledWorkflowMark(owner.localPipelineId);
  await releasePackageInstallsInDaemon(packageDigest, observed);
}

export async function resolveInstalledAutomationPackageOverlay(
  localAutomationId: string,
  requiredPackage?: PipelinePackageRef,
): Promise<PipelinePackageCapabilityOverlay | undefined> {
  if (!requiredPackage) {
    return undefined;
  }
  const install = await findCapabilityPackageInstallByOwner(getDataDir(), {
    kind: 'automation',
    localAutomationId,
  });
  if (!install || install.distributionMode === 'definition_only') {
    throw new Error(
      'The installed workflow capability package is missing or invalid. Reinstall the workflow.',
    );
  }
  if (install.packageDigest !== requiredPackage.digest) {
    throw new Error(
      'The installed workflow capability package is missing or invalid. Reinstall the workflow.',
    );
  }
  const packagePath = packagePathForDigest(install.packageDigest);
  const manifest = await verifyCachedPipelinePackage(
    packagePath,
    install.packageDigest,
  );
  if (
    !manifest ||
    manifest.pipelineContentHash !== install.pipelineContentHash
  ) {
    throw new Error(
      'The installed workflow capability package is missing or invalid. Reinstall the workflow.',
    );
  }
  const overlay = filterPackageOverlayForBindingKey(
    buildPipelinePackageOverlay(install.packageDigest, packagePath, manifest),
    manifest.bindings,
    AUTOMATION_ACTION_BINDING_KEY,
  );
  const actionResources =
    overlay?.resources.filter(
      (resource) => !AUTOMATION_INSTALLED_RESOURCE_KINDS.has(resource.kind),
    ) ?? [];
  const boundResourceIds = new Set(
    manifest.bindings
      .filter(
        (binding) =>
          capabilityPackageBindingKey(binding) ===
          AUTOMATION_ACTION_BINDING_KEY,
      )
      .flatMap((binding) => binding.resourceIds),
  );
  const overlaidResourceIds = new Set(
    overlay?.resources.map((resource) => resource.resourceId) ?? [],
  );
  if (
    !automationPackageHasValidBindings(manifest) ||
    manifest.resources.some(
      (resource) =>
        boundResourceIds.has(resource.id) &&
        resource.trees.length > 0 &&
        !overlaidResourceIds.has(resource.id),
    ) ||
    Array.from(boundResourceIds).some(
      (resourceId) =>
        !manifest.resources.some((resource) => resource.id === resourceId),
    )
  ) {
    throw new Error(
      'The workflow capability package is missing its workflow action binding.',
    );
  }
  return actionResources.length > 0
    ? { packageDigest: install.packageDigest, resources: actionResources }
    : undefined;
}

export async function resolveInstalledAutomationPipelinePackage(
  localAutomationId: string,
  localPipelineId: string,
  requiredPackage?: PipelinePackageRef,
): Promise<ExecutionOptions['pipelinePackage'] | undefined> {
  if (!requiredPackage) return undefined;
  const install = await findCapabilityPackageInstallByOwner(getDataDir(), {
    kind: 'automation',
    localAutomationId,
  });
  if (
    !install ||
    install.distributionMode === 'definition_only' ||
    install.packageDigest !== requiredPackage.digest
  ) {
    throw new Error(
      'The installed workflow capability package is missing or invalid. Reinstall the workflow.',
    );
  }
  const pipelinePath = localPipelineService.getPipelinePath(localPipelineId);
  if (!pipelinePath.success || !pipelinePath.data) {
    throw new Error(
      'The workflow bundled with this schedule is missing. Reinstall the schedule.',
    );
  }
  const rawPipeline = await readFile(pipelinePath.data, 'utf8');
  if (hashPipelinePackageYaml(rawPipeline) !== install.pipelineContentHash) {
    throw new Error(
      'The workflow bundled with this schedule changed. Reinstall the schedule to restore its packaged dependencies.',
    );
  }
  const cachedPackagePath = packagePathForDigest(install.packageDigest);
  const manifest = await verifyCachedPipelinePackage(
    cachedPackagePath,
    install.packageDigest,
  );
  if (
    !manifest ||
    manifest.pipelineContentHash !== install.pipelineContentHash
  ) {
    throw new Error(
      'The installed workflow capability package is missing or invalid. Reinstall the workflow.',
    );
  }
  assertAutomationPackageHasValidBindings(manifest);
  return {
    digest: install.packageDigest,
    rawPipeline,
    manifest,
    cachedPackagePath,
    source: { kind: 'automation', localAutomationId },
  };
}

export async function repinAutomationCapabilityPackageContent(
  localAutomationId: string,
  expected: string,
  next: string,
): Promise<boolean> {
  return repinPackageInstallLocalContentInDaemon(
    { kind: 'automation', localAutomationId },
    expected,
    next,
  );
}

export async function copyAutomationCapabilityPackageInstall(
  fromAutomationId: string,
  toAutomationId: string,
): Promise<boolean> {
  const dataRoot = getDataDir();
  const to = { kind: 'automation' as const, localAutomationId: toAutomationId };
  try {
    const install = await findCapabilityPackageInstallByOwner(dataRoot, {
      kind: 'automation',
      localAutomationId: fromAutomationId,
    });
    if (!install) return true;
    await upsertPackageInstallInDaemon({ ...install, owner: to });
    return (await findCapabilityPackageInstallByOwner(dataRoot, to)) !== null;
  } catch {
    return false;
  }
}

export async function removeAutomationCapabilityPackageInstall(
  localAutomationId: string,
  options: AutomationPackageWriteOptions = {},
): Promise<void> {
  const owner = { kind: 'automation' as const, localAutomationId };
  let previous: CapabilityPackageInstallRecordV1 | null = null;
  let written = false;
  try {
    previous = await swapAutomationPackageInstall(owner, null, {
      ...options,
      onWrite: (write) => {
        previous = write.refused ? null : write.previous;
        options.onWrite?.(write);
      },
    });
    written = true;
  } finally {
    if (previous && previous.distributionMode !== 'definition_only') {
      await releaseAfterWrite(
        previous.packageDigest,
        written,
        options,
        localAutomationId,
      );
    }
  }
}

export async function getAutomationCapabilityPackageReadiness(input: {
  remoteId: string;
  packageRef: PipelinePackageRef;
  publicShare?: boolean;
  source?: 'shared' | 'public' | 'curated';
}): Promise<PipelinePackageReadiness> {
  const source = input.source ?? (input.publicShare ? 'public' : 'shared');
  const allowCloudCredentials = source !== 'public';
  if (daemonSharing) {
    if (!isPipelinePackageDigest(input.packageRef?.digest)) {
      return { status: 'invalid', requirements: [] };
    }
    if (source === 'curated' && !isCuratedCatalogKey(input.remoteId)) {
      throw new Error('Invalid curated workflow key.');
    }
    let capturedCredential:
      | { readonly accountId: string; readonly digest: string }
      | undefined;
    if (allowCloudCredentials) {
      const accountRead = await readCanopyCloudAccountWithStatus();
      if (accountRead.status !== 'ok') {
        throw new CanopyCloudClientError(
          'network-error',
          'The automation service is unavailable.',
        );
      }
      if (!accountRead.entry?.account?.id || !accountRead.entry.apiKey) {
        throw new CanopyCloudClientError(
          'missing-api-key',
          `${BRAND.displayName} Cloud API key is required.`,
        );
      }
      capturedCredential = {
        accountId: accountRead.entry.account.id,
        digest: cloudAccountCredentialDigest(accountRead.entry.apiKey),
      };
    }
    const assertAccountUnchanged = async (): Promise<void> => {
      if (!capturedCredential) return;
      const current = await readCanopyCloudAccountWithStatus();
      if (current.status !== 'ok') {
        throw new CanopyCloudClientError(
          'network-error',
          'The automation service is unavailable.',
        );
      }
      if (
        current.entry?.account?.id !== capturedCredential.accountId ||
        !current.entry.apiKey ||
        cloudAccountCredentialDigest(current.entry.apiKey) !==
          capturedCredential.digest
      ) {
        throw new CanopyCloudClientError(
          'missing-api-key',
          `The signed-in ${BRAND.displayName} Cloud account changed.`,
        );
      }
    };
    let snapshot: string | undefined;
    if (source === 'shared' && pipelineResourceContextEnabled()) {
      snapshot = await pipelineContextSnapshot();
      const { getSharedAutomation } =
        await import('../automations/canopy-server-client');
      await getSharedAutomation(input.remoteId);
      await assertPipelineContextSnapshot(snapshot);
      await assertAccountUnchanged();
    }
    const { sharedAutomationDaemon } =
      await import('../automations/daemon-shared-route');
    const routeOptions =
      snapshot !== undefined || capturedCredential !== undefined
        ? {
            ...(snapshot !== undefined ? { snapshot } : {}),
            ...(capturedCredential !== undefined
              ? { credential: capturedCredential }
              : {}),
          }
        : undefined;
    const daemonReadiness = await sharedAutomationDaemon.packageReadiness(
      {
        source,
        remoteId: input.remoteId,
        expectedPackageDigest: input.packageRef.digest,
      },
      routeOptions,
    );
    if (snapshot !== undefined) {
      await assertPipelineContextSnapshot(snapshot);
    }
    await assertAccountUnchanged();
    const refined = await refineDaemonPackageReadiness(daemonReadiness, {
      allowCloudCredentials,
    });
    if (snapshot !== undefined) {
      await assertPipelineContextSnapshot(snapshot);
    }
    await assertAccountUnchanged();
    return refined;
  }
  const download =
    source === 'public'
      ? await getPublicAutomationPackage(
          input.remoteId,
          input.packageRef.digest,
        )
      : source === 'curated'
        ? await getCuratedAutomationPackage(
            input.remoteId,
            input.packageRef.digest,
          )
        : await getAutomationPackage(input.remoteId, input.packageRef.digest);
  if (download.digest !== input.packageRef.digest) {
    return { status: 'invalid', requirements: [] };
  }
  if (!automationPackageHasValidBindings(download.manifest)) {
    return { status: 'invalid', requirements: [] };
  }
  return {
    ...(await evaluatePipelinePackageRequirements(
      download.manifest.environmentRequirements,
      (requirement, batch) =>
        probePipelinePackageRequirement(requirement, {
          allowCloudCredentials,
          ...batch,
        }),
    )),
    includedResources: download.manifest.resources.map((resource) => ({
      id: resource.id,
      displayName: resource.displayName,
      kind: resource.kind,
      ...(listCapabilityPackageExecutablePaths(resource).length > 0
        ? {
            executableFiles: listCapabilityPackageExecutablePaths(resource),
          }
        : {}),
    })),
  };
}

export async function downloadSharedPipelinePackageForExecution(input: {
  remoteId: string;
  rawPipeline: string;
  packageDigest: string;
}): Promise<NonNullable<ExecutionOptions['pipelinePackage']>> {
  const snapshot = pipelineResourceContextEnabled()
    ? await pipelineContextSnapshot()
    : undefined;
  const download = await getPipelinePackage(
    input.remoteId,
    input.packageDigest,
  );
  if (
    download.digest !== input.packageDigest ||
    download.manifest.pipelineContentHash !==
      hashPipelinePackageYaml(input.rawPipeline)
  ) {
    throw new Error('Shared workflow package does not match its workflow YAML');
  }
  const cachedPackagePath = await installPipelinePackageAtomically({
    packagesRoot:
      snapshot === undefined
        ? getPipelinePackagesDir()
        : path.join(
            getPipelinePackagesDir(),
            'lanes',
            createHash('sha256').update(snapshot).digest('hex'),
          ),
    digest: download.digest,
    manifest: download.manifest,
    fetchBlob: (sha256) =>
      getPipelinePackageBlob(input.remoteId, download.digest, sha256),
  });
  if (snapshot !== undefined) await assertPipelineContextSnapshot(snapshot);
  return {
    digest: download.digest,
    rawPipeline: input.rawPipeline,
    manifest: download.manifest,
    cachedPackagePath,
    source: { kind: 'shared', remoteId: input.remoteId },
  };
}

export async function copyPackageInstall(
  sourceLocalPipelineId: string,
  targetLocalPipelineId: string,
): Promise<void> {
  const source = (await listPackageInstalls()).find(
    (record) => record.localPipelineId === sourceLocalPipelineId,
  );
  if (!source) return;
  const rawPipeline = localPipelineService.getPipelineText(
    sourceLocalPipelineId,
  );
  if (!rawPipeline.success || !rawPipeline.data) {
    throw new Error(rawPipeline.error ?? 'Failed to read source workflow');
  }
  if (
    hashPipelinePackageYaml(rawPipeline.data) !== source.pipelineContentHash
  ) {
    throw new Error('Source workflow no longer matches its installed package');
  }
  await upsertPackageInstallInDaemon(
    pipelineInstallAsCapabilityRecord({
      ...source,
      localPipelineId: targetLocalPipelineId,
      installedAt: new Date().toISOString(),
    }),
  );
}

export async function findReusableUnlinkedPipeline(
  pipelineContentHash: string,
  excludedPipelineIds: ReadonlySet<string> = new Set(),
): Promise<string | undefined> {
  const linkedPipelineIds = new Set(
    (await listPackageInstalls()).map((install) => install.localPipelineId),
  );
  const listed = localPipelineService.listPipelines();
  if (!listed.success || !listed.data) return undefined;
  for (const pipeline of listed.data) {
    if (
      pipeline.readonly ||
      linkedPipelineIds.has(pipeline.id) ||
      excludedPipelineIds.has(pipeline.id) ||
      isPipelineDefinitionClaimed(pipeline.id)
    )
      continue;
    const raw = localPipelineService.getPipelineText(pipeline.id);
    if (
      raw.success &&
      raw.data &&
      hashPipelinePackageYaml(raw.data) === pipelineContentHash
    ) {
      return pipeline.id;
    }
  }
  return undefined;
}

async function findPackageUpdateTarget(originExternalId: string): Promise<
  | {
      record: PipelinePackageInstallRecordV1;
      revision: number | undefined;
      rawPipeline: string;
    }
  | undefined
> {
  for (const record of await listPackageInstalls()) {
    if (record.originExternalId !== originExternalId) continue;
    if (isPipelineDefinitionClaimed(record.localPipelineId)) {
      await assertStoredPipelineContext(record.localPipelineId);
      throw new PipelineDefinitionSourceError(
        'core.pipeline.sourceUnavailable',
        'An install for this workflow is still pending. Wait for it to finish or restart the app.',
      );
    }
    const pipeline = localPipelineService.getPipeline(record.localPipelineId);
    const rawPipeline = localPipelineService.getPipelineText(
      record.localPipelineId,
    );
    if (
      pipeline.success &&
      pipeline.data &&
      rawPipeline.success &&
      rawPipeline.data
    ) {
      if (
        hashPipelinePackageYaml(rawPipeline.data) !== record.pipelineContentHash
      ) {
        await dropStalePipelineInstall(record);
        continue;
      }
      return {
        record,
        revision: pipeline.data.info.revision,
        rawPipeline: rawPipeline.data,
      };
    }
  }
  return undefined;
}

interface PipelineInstallTransaction {
  check: () => Promise<void>;
  onRollback: (undo: () => Promise<void>) => void;
  onOwnerRollback: (
    undo: (restoredRevision: number | undefined) => Promise<void>,
  ) => void;
}

type PublicPackageShareSubscription = Pick<
  SharedItemInstallRecord,
  'remoteId' | 'sourceKind' | 'contentHash'
>;

interface PublicShareInstallSession {
  readonly remoteDefinitionId: string;
  readonly intent: PipelineInstallIntent;
  readonly leases: PipelinePackageLease[];
  readonly transaction?: PipelineInstallTransaction;
  readonly getWindow?: () => BrowserWindow | null;
  subscription?: PublicPackageShareSubscription;
  outcome?: PipelinePackageInstallResult;
  written?: CommittedMarkerClear;
}

let activePublicShareInstall: PublicShareInstallSession | undefined;

const PUBLIC_SHARE_CHANGED_MESSAGE =
  'This shared workflow changed. Return to the share page to review the updated dependencies.';

type PublicShareInstallPlan =
  | {
      kind: 'existing';
      localPipelineId: string;
      manifest?: PipelinePackageManifestV1;
    }
  | {
      kind: 'update';
      localPipelineId: string;
      previousRawPipeline: string;
      revision: number | undefined;
    }
  | { kind: 'reuse'; localPipelineId: string }
  | { kind: 'create' };

export async function readPublicPipelineShareRemote(
  remoteDefinitionId: string,
  expectedRemoteVersion: string | null,
): Promise<PublicPipelineShareRemote | null> {
  const externalId = parsePublicPipelineShareId(remoteDefinitionId);
  if (externalId === null) return null;
  const session =
    activePublicShareInstall?.remoteDefinitionId === remoteDefinitionId
      ? activePublicShareInstall
      : undefined;
  const transaction = session?.transaction;
  const pin =
    expectedRemoteVersion === null
      ? null
      : parsePublicPipelineShareVersion(expectedRemoteVersion);
  const snapshot = await getPublicPipelineShareSnapshot(
    externalId,
    pin === null
      ? undefined
      : {
          expectedPipelineContentHash: pin.pipelineContentHash,
          expectedDistributionMode: pin.distributionMode,
          expectedPackageDigest: pin.packageDigest,
        },
  );
  await transaction?.check();
  const scopedDetail =
    pipelineResourceContextEnabled() && snapshot.sourceRemoteId
      ? await getSharedPipeline(snapshot.sourceRemoteId)
      : undefined;
  const subscription: PublicPackageShareSubscription = scopedDetail
    ? {
        remoteId: scopedDetail.id,
        sourceKind: 'shared',
        contentHash: scopedDetail.contentHash,
      }
    : {
        remoteId: externalId,
        sourceKind: 'public',
        contentHash: snapshot.contentHash,
      };
  if (snapshot.distributionMode === undefined)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.remoteVersionConflict',
      PUBLIC_SHARE_CHANGED_MESSAGE,
    );
  const distributionMode = snapshot.distributionMode;
  const sharePackage = snapshot.package;
  const packageDigest =
    distributionMode === 'package' ? sharePackage?.digest : undefined;
  const pipeline = parsePipelineText(snapshot.rawPipeline);
  let plan: PublicShareInstallPlan = { kind: 'create' };

  const findExistingInstall = async (): Promise<
    PublicShareInstallPlan | undefined
  > => {
    if (distributionMode === 'definition_only') {
      const existing = (await listPackageInstalls()).find(
        (record) =>
          record.distributionMode === 'definition_only' &&
          record.originExternalId === externalId &&
          record.pipelineContentHash === snapshot.contentHash &&
          !isPipelineDefinitionClaimed(record.localPipelineId),
      );
      if (existing) {
        await assertStoredPipelineContext(existing.localPipelineId);
        const current = localPipelineService.getPipelineText(
          existing.localPipelineId,
        );
        if (
          current.success &&
          current.data &&
          hashPipelinePackageYaml(current.data) === existing.pipelineContentHash
        )
          return {
            kind: 'existing',
            localPipelineId: existing.localPipelineId,
          };
        await dropStalePipelineInstall(existing);
      }
    } else {
      if (!sharePackage || packageDigest === undefined)
        throw new PipelineDefinitionSourceError(
          'core.pipeline.remoteVersionConflict',
          PUBLIC_SHARE_CHANGED_MESSAGE,
        );
      const recorded = await findPipelinePackageInstall(getDataDir(), {
        originExternalId: externalId,
        pipelineContentHash: snapshot.contentHash,
        packageDigest,
      });
      const existing =
        recorded && !isPipelineDefinitionClaimed(recorded.localPipelineId)
          ? recorded
          : null;
      if (existing) {
        await assertStoredPipelineContext(existing.localPipelineId);
        const stored = localPipelineService.getPipeline(
          existing.localPipelineId,
        );
        const rawPipeline = localPipelineService.getPipelineText(
          existing.localPipelineId,
        );
        if (
          !stored.success ||
          !rawPipeline.success ||
          !rawPipeline.data ||
          hashPipelinePackageYaml(rawPipeline.data) !==
            existing.pipelineContentHash
        ) {
          await dropStalePipelineInstall(existing);
        } else {
          const cachedManifest = await verifyCachedPipelinePackage(
            packagePathForDigest(packageDigest),
            packageDigest,
          );
          if (
            cachedManifest?.pipelineContentHash === existing.pipelineContentHash
          )
            return {
              kind: 'existing',
              localPipelineId: existing.localPipelineId,
              manifest: cachedManifest,
            };
        }
      }
    }
    return undefined;
  };

  const planInstallTarget = async (): Promise<PublicShareInstallPlan> => {
    const updateTarget = await findPackageUpdateTarget(externalId);
    if (updateTarget)
      return {
        kind: 'update',
        localPipelineId: updateTarget.record.localPipelineId,
        previousRawPipeline: updateTarget.rawPipeline,
        revision: updateTarget.revision,
      };
    const reusable = scopedDetail
      ? undefined
      : await findReusableUnlinkedPipeline(snapshot.contentHash);
    return reusable === undefined
      ? { kind: 'create' }
      : { kind: 'reuse', localPipelineId: reusable };
  };

  let packageManifest: PipelinePackageManifestV1 | undefined;
  const ownLeases: PipelinePackageLease[] = [];
  const preparePackage = async (): Promise<
    PipelinePackageManifestV1 | undefined
  > => {
    const existing = await findExistingInstall();
    if (existing?.kind === 'existing') {
      plan = existing;
      return existing.manifest;
    }
    if (distributionMode !== 'package' || packageDigest === undefined)
      return undefined;
    const download = await (
      scopedDetail ? getPipelinePackage : getPublicPipelinePackage
    )(externalId, packageDigest);
    if (download.manifest.pipelineContentHash !== snapshot.contentHash) {
      throw new Error(
        'Workflow package content hash does not match the reviewed YAML',
      );
    }
    let transferred = 0;
    emitProgress(session?.getWindow, {
      stage: 'Uploading dependencies…',
      completed: 0,
      total: download.manifest.totalFiles,
    });
    const lease = leasePipelinePackage(
      getPipelinePackagesDir(),
      download.digest,
    );
    (session?.leases ?? ownLeases).push(lease);
    await installPipelinePackageAtomically({
      ...(transaction
        ? {
            beforeCommit: transaction.check,
            onCreated: (destination: string): void =>
              transaction.onRollback(async () => {
                await removePipelinePackageUnlessRetained({
                  destination,
                  lease,
                  isRecorded: async () =>
                    (await listPackageInstalls()).some(
                      (record) => record.packageDigest === download.digest,
                    ),
                });
              }),
          }
        : {}),
      packagesRoot: getPipelinePackagesDir(),
      digest: download.digest,
      manifest: download.manifest,
      fetchBlob: async (sha256) => {
        const bytes = await (
          scopedDetail ? getPipelinePackageBlob : getPublicPipelinePackageBlob
        )(externalId, packageDigest, sha256);
        transferred += 1;
        emitProgress(session?.getWindow, {
          stage: 'Uploading dependencies…',
          completed: transferred,
          total: download.manifest.totalFiles,
        });
        return bytes;
      },
    });
    packageManifest = download.manifest;
    return download.manifest;
  };

  const namedReplacement = async (
    localPipelineId: string,
  ): Promise<PublicShareInstallPlan> => {
    await assertStoredPipelineContext(localPipelineId);
    const stored = localPipelineService.getPipeline(localPipelineId);
    const rawPipeline = localPipelineService.getPipelineText(localPipelineId);
    if (
      !stored.success ||
      !stored.data ||
      !rawPipeline.success ||
      !rawPipeline.data
    )
      throw new Error('Workflow unavailable (unknown-provenance)');
    return {
      kind: 'update',
      localPipelineId,
      previousRawPipeline: rawPipeline.data,
      revision: stored.data.info.revision,
    };
  };

  const installWith = async (
    intent: PipelineInstallIntent,
    write: PipelineDefinitionInstall,
  ): Promise<{ info: PipelineInfo; written?: CommittedMarkerClear }> => {
    if (session) session.subscription = subscription;
    const localPipelineId = write.definitionId;
    const outcome = (): PipelinePackageInstallResult =>
      packageDigest === undefined
        ? {
            localPipelineId,
            distributionMode: 'definition_only',
            resourceCount: 0,
          }
        : {
            localPipelineId,
            distributionMode: 'package',
            packageDigest,
            resourceCount:
              packageManifest?.resources.length ??
              sharePackage?.resources.length ??
              0,
          };
    const target =
      write.replaces &&
      (plan.kind === 'create' || plan.localPipelineId !== localPipelineId)
        ? await namedReplacement(localPipelineId)
        : plan;
    if (target.kind === 'existing') {
      if (scopedDetail) {
        await intent.noteDefinition({
          definitionId: localPipelineId,
          change: 'linked',
          contentHash: snapshot.contentHash,
        });
        await recordSharedPipelineInstall(
          scopedDetail,
          localPipelineId,
          undefined,
          (effect) => intent.noteReceipt(localPipelineId, effect),
        );
      }
      if (session) session.outcome = outcome();
      return { info: storedPipelineInfo(localPipelineId) };
    }
    if (
      target.kind === 'update' &&
      localPipelineService.getPipelineText(localPipelineId).data !==
        target.previousRawPipeline
    )
      throw new Error(
        'This workflow changed while the shared workflow was installing. Try again.',
      );
    const created = target.kind === 'create';
    const updated = target.kind === 'update';
    await transaction?.check();
    const change = created ? 'created' : updated ? 'replaced' : 'linked';
    await intent.noteDefinition({
      definitionId: localPipelineId,
      change,
      contentHash: hashPipelinePackageYaml(write.text),
    });
    if (
      target.kind === 'update' &&
      localPipelineService.getPipelineText(localPipelineId).data !==
        target.previousRawPipeline
    )
      throw new Error(
        'This workflow changed while the shared workflow was installing. Try again.',
      );
    let written: StoredPipelineInfo | undefined;
    if (created) {
      const saved = await writeInstalledDefinition(
        {
          name: write.name,
          description: write.description,
          icon: write.icon,
          content: write.pipeline,
          rawContent: write.text,
        },
        { id: localPipelineId },
      );
      if (!saved.success || !saved.data) {
        throw new Error(saved.error ?? 'Failed to save the workflow');
      }
      if (saved.data.id !== localPipelineId)
        throw new Error('Pipeline create identity mismatch');
      written = saved.data;
      await intent.noteDefinitionWritten(localPipelineId, written.revision);
    }
    if (scopedDetail)
      await recordSharedPipelineInstall(
        scopedDetail,
        localPipelineId,
        undefined,
        (effect) => intent.noteReceipt(localPipelineId, effect),
      );
    await transaction?.check();
    if (updated) {
      const saved = await writeInstalledDefinition({
        expectedRevision: target.revision,
        id: localPipelineId,
        name: write.name,
        description: write.description,
        icon: write.icon,
        content: write.pipeline,
        rawContent: write.text,
      });
      if (!saved.success || !saved.data) {
        throw new Error(saved.error ?? 'Failed to update the workflow');
      }
      written = saved.data;
      await intent.noteDefinitionWritten(localPipelineId, written.revision);
    }
    const installedAt = new Date().toISOString();
    const record: PipelinePackageInstallRecordV1 =
      packageDigest === undefined
        ? {
            localPipelineId,
            originExternalId: externalId,
            pipelineContentHash: snapshot.contentHash,
            distributionMode: 'definition_only',
            installedAt,
          }
        : {
            localPipelineId,
            originExternalId: externalId,
            pipelineContentHash: snapshot.contentHash,
            distributionMode: 'package',
            packageDigest,
            installedAt,
          };
    await intent.noteInstallRecord(localPipelineId, record);
    await upsertPackageInstallInDaemon(
      pipelineInstallAsCapabilityRecord(record),
    );
    if (!written && change !== 'linked')
      throw new Error('The workflow write could not be confirmed.');
    await recordInstalledPipelineOwner(
      localPipelineId,
      created,
      transaction,
      written?.revision,
    );
    if (session) session.outcome = outcome();
    return written
      ? {
          info: written,
          written: {
            definitionId: written.id,
            revision: written.revision,
            event: workflowInstallEvent(created, written.updatedAt),
          },
        }
      : { info: storedPipelineInfo(localPipelineId) };
  };

  const install = async (
    write: PipelineDefinitionInstall,
  ): Promise<PipelineInfo> => {
    if (session) {
      const installed = await installWith(session.intent, write);
      await session.transaction?.check();
      session.written = installed.written;
      return installed.info;
    }
    const intent = await beginPipelineInstallIntent('package_share');
    try {
      const installed = await installWith(intent, write);
      await finishPublicShareIntent(intent, installed.written, subscription);
      return installed.info;
    } catch (error) {
      await intent.rollBack().catch((rollbackError: unknown) => {
        logMainProcessWarn(
          '[pipeline-packages] Install intent rollback failed',
          rollbackError,
        );
      });
      throw error;
    } finally {
      for (const lease of ownLeases.splice(0)) lease.release();
    }
  };

  return {
    name: pipeline.name,
    description: pipeline.description ?? snapshot.description,
    icon: pipeline.icon ?? '',
    rawPipeline: snapshot.rawPipeline,
    remoteVersion: publicPipelineShareVersion({
      pipelineContentHash: snapshot.contentHash,
      distributionMode,
      ...(packageDigest === undefined ? {} : { packageDigest }),
    }),
    installTarget: async (): Promise<string | null> => {
      if (plan.kind !== 'existing') plan = await planInstallTarget();
      return plan.kind === 'create' ? null : plan.localPipelineId;
    },
    packageManifest: preparePackage,
    install,
  };
}

export interface PublicPipelineShareRemote {
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly rawPipeline: string;
  readonly remoteVersion: string;
  installTarget(): Promise<string | null>;
  packageManifest(): Promise<PipelinePackageManifestV1 | undefined>;
  install(write: PipelineDefinitionInstall): Promise<PipelineInfo>;
}

function storedPipelineInfo(localPipelineId: string): PipelineInfo {
  const stored = localPipelineService.getPipeline(localPipelineId);
  if (!stored.success || !stored.data)
    throw new Error(stored.error ?? 'Failed to read the installed workflow');
  return stored.data.info;
}

function finishPublicShareIntent(
  intent: PipelineInstallIntent,
  written: CommittedMarkerClear | undefined,
  subscription?: PublicPackageShareSubscription,
): Promise<void> {
  return written
    ? intent.finish(
        [written],
        subscription && { ...subscription, localId: written.definitionId },
      )
    : intent.finish();
}

export async function recordInstalledPipelineOwner(
  localPipelineId: string,
  created: boolean,
  transaction?: PipelineInstallTransaction,
  writtenRevision?: number,
  ownerContext?: string,
): Promise<void> {
  const revision =
    writtenRevision ?? storedPipelineInfo(localPipelineId).revision;
  const previous = created
    ? undefined
    : (await getUserPipelineOwnerAndMetadata(localPipelineId)).previous;
  try {
    if (created)
      recordUserPipelineOwner(
        localPipelineId,
        ownerContext ?? (await selectedOwnerContext()),
      );
    if (revision !== undefined)
      await setUserPipelinePersonApproval(localPipelineId, null, revision);
    if (previous?.personApprovedDigest) {
      const approval = previous.personApprovedDigest;
      transaction?.onOwnerRollback(async (restoredRevision) => {
        const expectedRevision =
          writtenRevision === undefined ? revision : restoredRevision;
        if (expectedRevision === undefined) return;
        const restored = localPipelineService.getPipeline(localPipelineId).data;
        const current = await readUserPipelineMetadata(localPipelineId);
        if (!current)
          throw new Error(
            'The previous workflow metadata could not be confirmed.',
          );
        if (
          restored &&
          current.agentAuthor === undefined &&
          nativeGrantContentHash(restored.content) === approval.contentHash
        )
          await setUserPipelinePersonApproval(
            localPipelineId,
            { ...approval, revision: expectedRevision },
            expectedRevision,
          );
      });
    }
  } catch (error) {
    logMainProcessWarn(
      '[pipeline-packages] could not record installed pipeline owner',
      error,
    );
  }
}

export async function installPublicPackageShare(
  request: PipelinePackageInstallRequest,
  getWindow?: () => BrowserWindow | null,
): Promise<PipelinePackageInstallResult> {
  const snapshot = pipelineResourceContextEnabled()
    ? await pipelineContextSnapshot()
    : undefined;
  const identity =
    [
      request.externalId,
      request.expectedPipelineContentHash,
      request.expectedDistributionMode,
      request.expectedPackageDigest,
    ].join('\0') + (snapshot ?? '');
  const existing = publicPackageInstalls.get(identity);
  if (existing) return existing;
  const operation = publicPackageInstallQueue
    .catch(() => undefined)
    .then(async () => {
      if (snapshot !== undefined) await assertPipelineContextSnapshot(snapshot);
      const intent = await beginPipelineInstallIntent('package_share');
      const undos: Array<() => Promise<void>> = [];
      let undoOwner:
        | ((restoredRevision: number | undefined) => Promise<void>)
        | undefined;
      const transaction: PipelineInstallTransaction | undefined =
        snapshot === undefined
          ? undefined
          : {
              check: () => assertPipelineContextSnapshot(snapshot),
              onOwnerRollback: (undo): void => {
                undoOwner = undo;
              },
              onRollback: (undo): void => {
                undos.push(undo);
              },
            };
      const session: PublicShareInstallSession = {
        remoteDefinitionId: buildPublicPipelineShareId(request.externalId),
        intent,
        leases: [],
        ...(transaction ? { transaction } : {}),
        ...(getWindow ? { getWindow } : {}),
      };
      try {
        const { importRemotePipeline } =
          await import('../canopy-runtime/pipeline-definition-dispatch');
        const owner = (): Promise<
          { owner: string; agentAuthor: null } | undefined
        > =>
          selectedOwnerContext().then(
            (context) => ({ owner: context, agentAuthor: null }),
            () => undefined,
          );
        activePublicShareInstall = session;
        let installed: PipelineInfo;
        try {
          installed = await importRemotePipeline({
            remoteDefinitionId: session.remoteDefinitionId,
            expectedRemoteVersion: publicPipelineShareVersion({
              pipelineContentHash: request.expectedPipelineContentHash,
              distributionMode: request.expectedDistributionMode,
              ...(request.expectedPackageDigest === undefined
                ? {}
                : { packageDigest: request.expectedPackageDigest }),
            }),
            nameOverride: null,
            owner,
          });
        } catch (error) {
          throw publicShareInstallError(error);
        } finally {
          activePublicShareInstall = undefined;
        }
        const { outcome, subscription } = session;
        if (outcome?.localPipelineId !== installed.id)
          throw new Error('Workflow install failed');
        await transaction?.check();
        await finishPublicShareIntent(intent, session.written, subscription);
        if (session.written === undefined && subscription !== undefined)
          recordSharedItemInstall({
            kind: 'pipeline',
            ...subscription,
            localId: installed.id,
          });
        return outcome;
      } catch (error) {
        if (error instanceof PipelineInstallCleanupPendingError) throw error;
        const failures: unknown[] = [];
        try {
          let restoredRevision: number | undefined;
          await intent.rollBack((revision) => {
            restoredRevision = revision;
          });
          try {
            await undoOwner?.(restoredRevision);
          } catch (rollbackError) {
            failures.push(rollbackError);
          }
          for (const undo of undos.reverse()) {
            try {
              await undo();
            } catch (rollbackError) {
              failures.push(rollbackError);
            }
          }
        } catch (rollbackError) {
          failures.push(rollbackError);
        }
        if (failures.length)
          throw Object.assign(
            new Error(
              error instanceof Error
                ? `${error.message}; rollback failed: ${failures.map((failure) => (failure instanceof Error ? failure.message : String(failure))).join('; ')}`
                : 'Workflow install failed',
            ),
            { cause: error, rollbackErrors: failures },
          );
        throw error;
      } finally {
        for (const lease of session.leases.splice(0)) lease.release();
      }
    });
  publicPackageInstallQueue = operation.then(
    () => undefined,
    () => undefined,
  );
  publicPackageInstalls.set(identity, operation);
  const clearInFlight = (): void => {
    if (publicPackageInstalls.get(identity) === operation) {
      publicPackageInstalls.delete(identity);
    }
  };
  void operation.then(clearInFlight, clearInFlight);
  return operation;
}

function publicShareInstallError(error: unknown): Error {
  if (!(error instanceof CanopyOperationError))
    return error instanceof Error ? error : new Error(String(error));
  if (error.payload.code === 'core.pipeline.remoteVersionConflict')
    return new Error(PUBLIC_SHARE_CHANGED_MESSAGE);
  return new Error(error.payload.message);
}

export async function getSharedPackageReadinessFromDetail(
  detail: SharedPipelineDetail,
): Promise<PipelinePackageReadiness> {
  if (detail.distributionMode !== 'package') {
    return {
      status: 'invalid',
      distributionMode: 'definition_only',
      requirements: [],
    };
  }
  if (!detail.package) {
    return {
      status: 'invalid',
      distributionMode: 'package',
      requirements: [],
    };
  }
  return {
    ...(await evaluatePipelinePackageRequirements(
      detail.package.environmentRequirements,
      probePipelinePackageRequirement,
    )),
    distributionMode: 'package',
    ...(detail.package.publisherNotes
      ? { publisherNotes: detail.package.publisherNotes }
      : {}),
  };
}

export class SharedPipelinePinMismatchError extends Error {
  readonly remoteId: string;
  readonly pipelineName: string;

  constructor(remoteId: string, pipelineName: string) {
    super(
      `The pinned version of "${pipelineName}" could not be verified. Refresh and try again.`,
    );
    this.name = 'SharedPipelinePinMismatchError';
    this.remoteId = remoteId;
    this.pipelineName = pipelineName;
  }
}

export function assertSharedPipelineMatchesAutomationInstallPin(
  detail: SharedPipelineDetail,
  expected: PipelineShareInstallPin,
): void {
  const contentHash = hashPipelinePackageYaml(detail.rawPipeline);
  const distributionMode = detail.distributionMode ?? 'definition_only';
  const packageDigest = detail.package?.digest;
  if (
    contentHash !== expected.pipelineContentHash ||
    distributionMode !== expected.distributionMode ||
    packageDigest !== expected.packageDigest
  ) {
    throw new SharedPipelinePinMismatchError(detail.id, detail.name);
  }
}

export async function getSharedPipelineAutomationInstallPin(
  remoteId: string,
): Promise<{ installPin: PipelineShareInstallPin; rawPipeline: string }> {
  if (!daemonSharing) return resolveInstallPinInMain(remoteId);
  const snapshot = pipelineResourceContextEnabled()
    ? await pipelineContextSnapshot()
    : undefined;
  const result = await sharedPipelineDaemon.resolveInstallPin(
    remoteId,
    snapshot,
  );
  if (snapshot !== undefined) {
    await assertPipelineContext({ owner: result.owner });
    await assertPipelineContextSnapshot(snapshot);
  }
  if (result.status === 'unpinnable')
    throw new Error(
      `The current version of "${result.name}" could not be pinned. Refresh and try again.`,
    );
  return { installPin: result.installPin, rawPipeline: result.rawPipeline };
}

async function resolveInstallPinInMain(
  remoteId: string,
): Promise<{ installPin: PipelineShareInstallPin; rawPipeline: string }> {
  const detail = await getSharedPipeline(remoteId);
  const distributionMode = detail.distributionMode ?? 'definition_only';
  if (distributionMode === 'package') {
    const packageDigest = detail.package?.digest;
    if (!packageDigest) {
      throw new Error(
        `The current version of "${detail.name}" could not be pinned. Refresh and try again.`,
      );
    }
    return {
      installPin: {
        pipelineContentHash: hashPipelinePackageYaml(detail.rawPipeline),
        distributionMode,
        packageDigest,
      },
      rawPipeline: detail.rawPipeline,
    };
  }
  return {
    installPin: {
      pipelineContentHash: hashPipelinePackageYaml(detail.rawPipeline),
      distributionMode,
    },
    rawPipeline: detail.rawPipeline,
  };
}

export async function verifySharedPipelineAutomationInstallPin(
  remoteId: string,
  expected: PipelineShareInstallPin,
): Promise<PipelineShareInstallPin> {
  if (!daemonSharing) return verifyInstallPinInMain(remoteId, expected);
  const snapshot = pipelineResourceContextEnabled()
    ? await pipelineContextSnapshot()
    : undefined;
  const result = await sharedPipelineDaemon.verifyInstallPin(
    remoteId,
    expected,
    snapshot,
  );
  if (snapshot !== undefined) {
    await assertPipelineContext({ owner: result.owner });
    await assertPipelineContextSnapshot(snapshot);
  }
  switch (result.status) {
    case 'verified':
      return expected;
    case 'mismatch':
      throw new SharedPipelinePinMismatchError(remoteId, result.name);
    case 'unverifiable':
      throw new Error(
        `The pinned version of "${result.name}" could not be verified. Refresh and try again.`,
      );
    case 'packageMismatch':
      throw new Error(
        'Shared workflow package does not match its workflow YAML',
      );
  }
}

async function verifyInstallPinInMain(
  remoteId: string,
  expected: PipelineShareInstallPin,
): Promise<PipelineShareInstallPin> {
  const detail = await getSharedPipeline(remoteId);
  assertSharedPipelineMatchesAutomationInstallPin(detail, expected);
  if (expected.distributionMode === 'package') {
    if (!expected.packageDigest) {
      throw new Error(
        `The pinned version of "${detail.name}" could not be verified. Refresh and try again.`,
      );
    }
    await downloadSharedPipelinePackageForExecution({
      remoteId,
      rawPipeline: detail.rawPipeline,
      packageDigest: expected.packageDigest,
    });
  }
  return expected;
}

export async function getPackageReadiness(
  request: PipelinePackageReadinessRequest,
): Promise<PipelinePackageReadiness> {
  if (
    typeof request.pipeline === 'object' &&
    request.pipeline !== null &&
    'source' in request.pipeline &&
    request.pipeline.source === 'shared'
  ) {
    return getSharedPackageReadinessFromDetail(
      await getSharedPipeline(request.pipeline.remoteId),
    );
  }
  const localPipelineId =
    typeof request.pipeline === 'string'
      ? request.pipeline
      : typeof request.pipeline === 'object' &&
          request.pipeline !== null &&
          'id' in request.pipeline &&
          typeof request.pipeline.id === 'string'
        ? request.pipeline.id
        : null;
  if (!localPipelineId) {
    return { status: 'ready', requirements: [] };
  }
  if (pipelineResourceContextEnabled()) {
    if (
      typeof request.pipeline === 'object' &&
      'cwd' in request.pipeline &&
      'filePath' in request.pipeline
    ) {
      await authorizeProjectPipelineRequest(request.pipeline);
      return { status: 'ready', requirements: [] };
    }
    if (localPipelineId.startsWith('project--'))
      throw new Error('Workflow unavailable (unknown-provenance)');
    await assertStoredPipelineContext(localPipelineId);
  }
  const daemonReadiness =
    await getPipelinePackageReadinessInDaemon(localPipelineId);
  const readiness: PipelinePackageReadiness = {
    status: daemonReadiness.status,
    requirements: daemonReadiness.requirements,
    ...(daemonReadiness.distributionMode !== undefined
      ? { distributionMode: daemonReadiness.distributionMode }
      : {}),
    ...(daemonReadiness.publisherNotes !== undefined
      ? { publisherNotes: daemonReadiness.publisherNotes }
      : {}),
  };
  return refineDaemonPackageReadiness(readiness);
}

async function refineDaemonPackageReadiness(
  readiness: PipelinePackageReadiness,
  options?: { readonly allowCloudCredentials?: boolean },
): Promise<PipelinePackageReadiness> {
  if (readiness.status === 'invalid' || readiness.requirements.length === 0) {
    return readiness;
  }
  const probe = batchedRequirementProbe((requirement, batch) =>
    probePipelinePackageRequirement(requirement, { ...options, ...batch }),
  );
  const refined = await Promise.all(
    readiness.requirements.map(async (requirement) => {
      if (
        (requirement.status === 'unknown' &&
          (requirement.kind === 'model' ||
            requirement.kind === 'mcp' ||
            requirement.kind === 'connector' ||
            (requirement.kind === 'runtime' &&
              requirement.displayName === 'ollama'))) ||
        requirement.kind === 'command' ||
        (requirement.kind === 'runtime' && requirement.displayName !== 'ollama')
      ) {
        return {
          ...requirement,
          ...(await probe(requirement)),
        };
      }
      return requirement;
    }),
  );
  return {
    ...readiness,
    status: refined.some(
      (requirement) => requirement.required && requirement.status === 'missing',
    )
      ? 'setup_required'
      : 'ready',
    requirements: refined,
  };
}

export type RequirementAvailability = Pick<
  PipelinePackageReadiness['requirements'][number],
  'status' | 'detail'
>;

export interface RequirementProbeBatch {
  readonly mcpIndex: McpDeviceIndex;
  readonly mcpReadSignal?: AbortSignal;
}

export interface RequirementBatchOptions {
  readonly mcpReadSignal?: AbortSignal;
}

export type PipelinePackageRequirementProbe = (
  requirement: PipelinePackageEnvironmentRequirement,
  batch: RequirementProbeBatch,
) => Promise<RequirementAvailability>;

export const REQUIREMENT_PROBE_CONCURRENCY = 8;

const MCP_REQUIREMENT_PROBE_CONCURRENCY = REQUIREMENT_PROBE_CONCURRENCY / 2;

function probeSlots(limit: number): {
  take(): Promise<void>;
  free(): void;
} {
  const waiting: Array<() => void> = [];
  let taken = 0;
  return {
    take: async () => {
      if (taken < limit) taken += 1;
      else await new Promise<void>((resolve) => waiting.push(resolve));
    },
    free: () => {
      const next = waiting.shift();
      if (next) next();
      else taken -= 1;
    },
  };
}

async function unknownOnAbort(
  answer: Promise<RequirementAvailability>,
  signal: AbortSignal,
): Promise<RequirementAvailability> {
  let abandon = (): void => undefined;
  const aborted = new Promise<RequirementAvailability>((resolve) => {
    abandon = (): void => resolve(UNKNOWN_REQUIREMENT);
    if (signal.aborted) abandon();
    else signal.addEventListener('abort', abandon, { once: true });
  });
  try {
    return await Promise.race([answer, aborted]);
  } finally {
    signal.removeEventListener('abort', abandon);
  }
}

function limitPackageProbes<T extends PackageProbe, R>(
  probe: (requirement: T) => Promise<R>,
): (requirement: T) => Promise<R> {
  const slots = probeSlots(REQUIREMENT_PROBE_CONCURRENCY);
  const mcpSlots = probeSlots(MCP_REQUIREMENT_PROBE_CONCURRENCY);
  return async (requirement: T): Promise<R> => {
    const mcp = requirement.kind === 'mcp';
    if (mcp) await mcpSlots.take();
    await slots.take();
    try {
      return await probe(requirement);
    } finally {
      slots.free();
      if (mcp) mcpSlots.free();
    }
  };
}

export function batchedRequirementProbe(
  probe: PipelinePackageRequirementProbe,
  options: RequirementBatchOptions = {},
): (
  requirement: PipelinePackageEnvironmentRequirement,
) => Promise<RequirementAvailability> {
  const { mcpReadSignal } = options;
  const batch: RequirementProbeBatch = {
    mcpIndex: deviceIndexOnce({ signal: mcpReadSignal }),
    mcpReadSignal,
  };
  const answers = new Map<string, Promise<RequirementAvailability>>();
  const run = limitPackageProbes(
    (requirement: PipelinePackageEnvironmentRequirement) =>
      probe(requirement, batch),
  );
  return (requirement) => {
    const key = `${requirement.kind}:${requirement.displayName}`;
    const known = answers.get(key);
    if (known) return known;
    const ran = run(requirement);
    const answer =
      requirement.kind === 'mcp' && mcpReadSignal
        ? unknownOnAbort(ran, mcpReadSignal)
        : ran;
    answers.set(key, answer);
    return answer;
  };
}

export async function evaluatePipelinePackageRequirements(
  requirements: readonly PipelinePackageEnvironmentRequirement[],
  probe: PipelinePackageRequirementProbe,
  options?: RequirementBatchOptions,
): Promise<PipelinePackageReadiness> {
  const batched = batchedRequirementProbe(probe, options);
  const resolved = await Promise.all(
    requirements.map(async (requirement) => ({
      ...requirement,
      ...(await batched(requirement)),
    })),
  );
  return {
    status: resolved.some(
      (requirement) => requirement.required && requirement.status === 'missing',
    )
      ? 'setup_required'
      : 'ready',
    requirements: resolved,
  };
}

export const UNKNOWN_REQUIREMENT: RequirementAvailability = {
  status: 'unknown',
  detail: 'Availability could not be verified automatically.',
};

export function mcpRequirementAvailability(
  status: McpServerStatusEntry | null,
): RequirementAvailability {
  return packageProbeAvailability(
    { kind: 'mcp', displayName: status?.serverId ?? '' },
    { source: 'mcp', connection: status?.connectionStatus ?? null },
  );
}

async function observePipelinePackageModel(
  displayName: string,
  options?: { readonly allowCloudCredentials?: boolean },
): Promise<PipelinePackageProbeFact> {
  const model = resolveKnownModel(displayName);
  const provider = model ? getProviderForModel(model) : undefined;
  if (!model || !provider) {
    return { source: 'unknown_model' };
  }
  if (provider === 'cursor') {
    return { source: 'cursor', connected: await isCursorRuntimeAvailable() };
  }
  if (provider === 'ollama') {
    const state = await getOllamaService().getState();
    const installed = state.models.some(
      (candidate) =>
        candidate.id === model || candidate.rawModelId === displayName,
    );
    return { source: 'ollama', ready: state.installation.ready, installed };
  }

  const gatewayRoute = resolveGatewayModelEntry(model);
  const allowCloudCredentials = options?.allowCloudCredentials !== false;
  const [nativeAuth, credits] = await Promise.all([
    gatewayRoute?.gatewayOnly
      ? Promise.resolve(null)
      : provider === 'claude'
        ? getCachedClaudeAuthStatusObserved('pipeline-package-readiness')
        : getCachedCodexAuthStatusObserved('pipeline-package-readiness'),
    gatewayRoute && allowCloudCredentials
      ? resolveNavigationWorkOwner().then((owner) =>
          getAiCreditsRoutingContextWithStatus({ owner }),
        )
      : Promise.resolve(null),
  ]);
  return {
    source: 'provider',
    gatewayOnly: gatewayRoute?.gatewayOnly === true,
    authenticated: nativeAuth?.authenticated === true,
    probeFailed: nativeAuth?.probeFailed === true,
    creditsEligible: credits?.context?.creditsEligible === true,
    creditsUnknown:
      (gatewayRoute !== undefined &&
        gatewayRoute !== null &&
        !allowCloudCredentials) ||
      credits?.degraded === true ||
      credits?.context?.creditsEligibilityKnown === false,
  };
}

export async function probePipelinePackageRequirement(
  requirement: PipelinePackageEnvironmentRequirement,
  options?: {
    readonly allowCloudCredentials?: boolean;
    readonly mcpIndex?: McpDeviceIndex;
    readonly mcpReadSignal?: AbortSignal;
  },
): Promise<RequirementAvailability> {
  return packageProbeAvailability(
    requirement,
    await observePackageProbe(requirement, options),
  );
}

export async function observeTemplatePackageProbes(
  probes: readonly PackageProbe[],
): Promise<PipelinePackageProbeFact[]> {
  const mcpIndex = deviceIndexOnce();
  const run = limitPackageProbes((probe) =>
    observePackageProbe(probe, { mcpIndex }),
  );
  return Promise.all(probes.map(run));
}

async function observePackageProbe(
  requirement: PackageProbe,
  options?: Parameters<typeof probePipelinePackageRequirement>[1],
): Promise<PipelinePackageProbeFact> {
  try {
    if (requirement.kind === 'connector') {
      if (!/^github(?: authentication)?$/i.test(requirement.displayName)) {
        return { source: 'unknown' };
      }
      const auth = await resolveGitHubTokenWithSource();
      return { source: 'github', connected: Boolean(auth.token) };
    }

    if (requirement.kind === 'model') {
      return await observePipelinePackageModel(
        requirement.displayName,
        options,
      );
    }

    if (requirement.kind === 'mcp') {
      if (options?.allowCloudCredentials === false) {
        return { source: 'unknown' };
      }
      const signal = options?.mcpReadSignal;
      const lookup = {
        index: options?.mcpIndex ?? deviceIndexOnce({ signal }),
        signal,
      };
      const byCatalogId = await getMcpServerStatusByCatalogId(
        requirement.displayName,
        lookup,
      );
      const status =
        byCatalogId ??
        (await getMcpServerStatusByName(requirement.displayName, lookup));
      return { source: 'mcp', connection: status?.connectionStatus ?? null };
    }

    if (
      requirement.kind === 'runtime' &&
      requirement.displayName === 'ollama'
    ) {
      const state = await getOllamaService().getState();
      return {
        source: 'ollama',
        ready: state.installation.ready,
        installed: false,
      };
    }

    if (requirement.kind === 'runtime' || requirement.kind === 'command') {
      const executable = requirement.displayName;
      if (!/^[A-Za-z0-9._+-]+$/.test(executable)) {
        return { source: 'executable', found: false };
      }
      const enhancedPath = getEnhancedEnv({
        includeCanopySecrets: false,
        environment: false,
      }).PATH;
      return {
        source: 'executable',
        found: Boolean(findExecutableOnPath(executable, enhancedPath)),
      };
    }
  } catch {
    return { source: 'unknown' };
  }
  return { source: 'unknown' };
}
