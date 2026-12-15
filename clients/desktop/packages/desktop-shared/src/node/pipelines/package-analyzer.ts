import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  PipelinePackageAnalysisBlocker,
  PipelinePackageAnalysisSummary,
  PipelinePackageInvocationDismissal,
  PipelinePackageLimit,
  PipelinePackagePackagedPipeline,
  PipelinePackageReferenceDismissal,
  PipelinePackageWithheldFile,
  PipelinePackageWithheldReason,
  CapabilityPackageWithheldMemberFile,
  Pipeline,
  PipelineInputValue,
  RepoLocalInvocableEntry,
  RepoLocalInvocableIndex,
} from '@canopy/execution-engine/types/pipeline';
import type {
  InvocableInventoryCache,
  InvocableInventoryEntry,
} from '@canopy/execution-engine/types/invocable-inventory';
import type {
  PipelineAssetInstallMode,
  PipelinePackageFileEntry,
  PipelinePackageEnvironmentRequirement,
  PipelinePackageManifestV1,
  PipelinePackageResource,
  PipelinePackageBinding,
  PipelinePackagePublisherNote,
  PipelineDependencyInput,
} from '@canopy/protocol/pipelines';
import {
  AUTOMATION_PIPELINE_TREE_ENTRY_PATH,
  CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
  capabilityPackageBindingFromKey,
  capabilityPackageStepBindingKey,
  detectPipelinePackageNativeExecutable,
  isPipelinePackageExecutableScript,
  PIPELINE_PACKAGE_MAX_FILES,
  PIPELINE_PACKAGE_MAX_FILE_BYTES,
  PIPELINE_PACKAGE_MAX_TOTAL_BYTES,
  validatePipelinePackageManifest,
  forEachPipelinePackageManifestText,
  secretShapedTextMessage,
} from '@canopy/protocol/pipelines';
import { AppErrorErrnoSchema } from '@canopy/protocol/app-errors';
import {
  displayableLabel,
  labelSecretRule,
} from '@canopy/protocol/capability-files';
import {
  collectPipelineCapabilityRefs,
  getPipelinePluginDefaultRef,
} from '@canopy/execution-engine/pipelines/plugin-collections';
import { getShareablePluginRefKey } from '@canopy/execution-engine/plugin-refs';
import {
  escapeDecodedCopy,
  findPackageFileCredentialRule,
  findSharedMemberFileCredentialRule,
  packagedSkillSecretMessage,
  packageFileNameSecretMessage,
  packageFileSecretMessage,
  packageFileUncheckedMessage,
  pluginSecretMessage,
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
  sharedSkillSecretRuleLabel,
  type PackageFileOwner,
  type SharedSkillFile,
  type SharedSkillSecretFinding,
} from '@canopy/protocol/skills';
import { hashPipelinePackageYaml } from '@canopy/execution-engine/node/pipelines/package-contract';
import { assignStepIds } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import {
  extractInvocationTokens,
  isExplicitPathInvocationToken,
  isPathShapedInvocationToken,
  type InvocationTokenContext,
} from '../../lib/invocation-tokens';
import { interpolateKnownInputs } from '@canopy/execution-engine/node/pipelines/executor/expression-evaluator';
import {
  AUTOMATION_ACTION_PIPELINE_KEY,
  automationPipelineResourceId,
  createAutomationPipelineReferenceCollector,
  fileAssetResourceId,
  type AutomationPipelineInventoryEntry,
  type AutomationPipelineRequest,
  type AutomationPipelineSource,
} from './automation-pipeline-references';
import { expandPipelineAssetPath } from './pipeline-assets';
import {
  SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH,
  parseSharedContainerDefinitionDocument,
  sharedContainerCredentialErrorField,
  sharedContainerCredentialErrorNextStep,
  sharedTextLabelCheck,
  type SharedContainerDefinitionKind,
  type SharedTextCredentialRule,
} from '@canopy/protocol/shared-containers';

const ANALYSIS_TTL_MS = 15 * 60 * 1_000;
/** How a blocker shows an invocation token that looks like a secret. */
const REDACTED_INVOCATION = '[redacted invocation]';
/** How a blocker shows a name that looks like a secret. */
const REDACTED_NAME = '[redacted name]';
/** How a blocker shows a path that looks like a secret. */
const REDACTED_PATH = '[redacted path]';
/** How a blocker names a definition of each kind, never by its own name. */
const DEFINITION_KIND_LABEL: Readonly<
  Record<CapabilityPackageDefinitionKind, string>
> = {
  pipeline_definition: 'A pipeline',
  automation_definition: 'An automation',
  agent_definition: 'An agent',
  hook_definition: 'A hook',
};
const DENIED_BASENAME =
  /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|credentials.*|secrets.*|token.*|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|p12|pfx|key))$/i;

export interface PipelinePackageSourceDescriptor {
  sourceRoot: string;
  memberPath: string;
  /** Restricts package file collection while preserving source-root output paths. */
  exportRoot?: string;
  sourceVisibility: PipelinePackageResource['sourceVisibility'];
  runtimeKind: 'plugin_fragment' | 'standalone_skill';
  rootName: string;
  syntheticManifestName?: string;
}

/** What the analyzer resolves invocations against, for any subject. */
export interface CapabilityPackageResolutionInput {
  invocableInventory: InvocableInventoryCache;
  capabilityInventoryEntryIdsByKey?: Record<string, string[]>;
  sourceByInventoryEntryId?: Record<string, PipelinePackageSourceDescriptor>;
  repoLocalInvocables?: RepoLocalInvocableIndex;
  sourceByRepoLocalEntryId?: Record<string, PipelinePackageSourceDescriptor>;
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
  /**
   * Pipelines a prompt source with `pipelineReferences` may name, from
   * `automationPipelineKey`. Classified in the prompt scan by
   * `classifyPipelineReference`, exactly as `resolveAutomationPipelineReferences`
   * does for the host before it builds resources.
   */
  pipelineInventory?: AutomationPipelineInventoryEntry[];
  /** Stored and manually added pipeline dependencies; always required. */
  pipelineRequests?: AutomationPipelineRequest[];
  /** Keys of optional (name-matched) pipelines the author selected. */
  pipelineSelections?: string[];
}

export type PipelinePackageProvider = 'claude' | 'codex';

/**
 * One way a step can run. A step whose model is a run-time expression can run
 * under more than one provider; each variant names the provider one selection
 * of trigger inputs resolves to, and those inputs, so the step's prompt is
 * scanned as that selection would render it.
 */
export interface PipelinePackageStepVariant {
  provider: PipelinePackageProvider;
  /** The input selection behind this variant; absent when it is unknown. */
  inputs?: Readonly<Record<string, PipelineInputValue>>;
  /** Inputs this variant runs without, so their expressions render empty. */
  absentInputs?: readonly string[];
  /**
   * The step may run under this provider, but its model could not be
   * resolved to confirm it. Dependencies found for it are packaged; missing
   * ones are not reported, so an undeterminable model never blocks a share
   * the confirmed provider alone would allow.
   */
  unconfirmed?: boolean;
}

/**
 * The provider a step runs under: a single provider for a fixed model, or
 * every variant a run-time model expression can select.
 */
export type PipelinePackageStepProviders =
  | PipelinePackageProvider
  | readonly PipelinePackageStepVariant[];

export interface AnalyzePipelinePackageInput extends CapabilityPackageResolutionInput {
  rawPipeline: string;
  pipeline: Pipeline;
  providerByStep: Record<string, PipelinePackageStepProviders>;
  portableResources?: CapabilityPackagePortableResourceInput[];
  additionalRequests?: CapabilityPackageRequest[];
  additionalPromptSources?: CapabilityPackagePromptSource[];
  additionalEnvironmentRequirements?: PipelinePackageEnvironmentRequirement[];
  hostBlockers?: AnalyzeCapabilityPackageInput['hostBlockers'];
  dismissedReferences?: AnalyzeCapabilityPackageInput['dismissedReferences'];
}

export interface CapabilityPackagePortableResourceInput {
  kind: 'pipeline_action' | 'child_pipeline';
  displayName: string;
  /**
   * Every key a run may look this resource up by, the authored one first. A
   * child pipeline written as `${{ env.X }}` carries both the expression and
   * the value a run interpolates. Emitted deduplicated, in this order.
   */
  invocationKeys: string[];
  bindingKey: string;
  descriptor: PipelinePackageSourceDescriptor;
  /**
   * The packaged pipeline that reaches this resource, when an analysis
   * packages several: two pipelines with the same job and step ids that call
   * the same ref still get distinct resources.
   */
  idScope?: string;
}

/**
 * One pipeline an automation share packages as an `automation_pipeline`
 * resource: its YAML travels as a single `pipeline.yaml` blob. The content
 * hash is the analyzer's to compute from `rawContent`, so the resource, the
 * blob and the summary can't disagree.
 */
export interface AutomationPipelinePortableInput {
  /** `action` for a `worktree_pipeline` action's pipeline, else the inventory key. */
  pipelineKey: string;
  name: string;
  source: AutomationPipelineSource;
  /** The exact YAML bytes that travel. */
  rawContent: string;
  /** The binding the pipeline is reached from, usually the automation action. */
  bindingKey: string;
  /** The YAML file, so editing it after analysis makes the analysis stale. */
  sourcePath?: string;
}

/** A directory a packaged pipeline declares under `assets`. */
export interface FileAssetPortableInput {
  /** Key of the packaged pipeline that declares it. */
  pipelineKey: string;
  assetId: string;
  /** The declared `path`; `~` is expanded against the analyzer's `homedir`. */
  sourcePath: string;
  required: boolean;
  installMode: PipelineAssetInstallMode;
  /** The declaring pipeline's `local_state` entries, declared or expanded. */
  localState: string[];
}

export interface CapabilityPackageRequest {
  key: string;
  provider: 'claude' | 'codex';
  required: boolean;
  bindingKey: string;
  /**
   * The subject may run under this provider, but that could not be confirmed.
   * A match is still packaged; a miss is not reported as a blocker.
   */
  unconfirmed?: boolean;
}

interface CapabilityPackagePromptSourceCommon {
  /**
   * Base provider for unprefixed tokens. A `$`-prefixed token self-selects
   * Codex regardless, mirroring the per-step rule pipelines already use.
   */
  provider: 'claude' | 'codex';
  text: string;
  /**
   * The text may run under this provider, but that could not be confirmed.
   * Tokens that resolve are packaged; tokens that don't are not reported.
   */
  unconfirmed?: boolean;
  /**
   * Also scan the text for pipeline references against `pipelineInventory`.
   * Set on the automation's own prompt only: recorded spans index into this
   * text, so at most one source should set it.
   */
  pipelineReferences?: boolean;
}

/**
 * Free-text a publisher authored that the agent will execute, scanned for
 * invocation tokens. Prompt text is a package DISCOVERY source, not only a
 * validation source: a resolved `/skill` token is packaged and bound even
 * when no structured capability request named it. A pipeline derives one
 * source per agent step; an automation has exactly one, its action prompt.
 *
 * A step-less subject — a skill body, an Agent's instructions, a Blueprint's
 * prompts — uses the `subject` form and binds what it discovers to the whole
 * share instead of to a synthetic step.
 */
export type CapabilityPackagePromptSource =
  | (CapabilityPackagePromptSourceCommon & { jobId: string; stepId: string })
  | (CapabilityPackagePromptSourceCommon & { target: 'subject' });

function isSubjectPromptSource(
  source: CapabilityPackagePromptSource,
): source is CapabilityPackagePromptSourceCommon & { target: 'subject' } {
  return 'target' in source;
}

function promptSourceBindingKey(source: CapabilityPackagePromptSource): string {
  return isSubjectPromptSource(source)
    ? CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY
    : capabilityPackageStepBindingKey(source.jobId, source.stepId);
}

/** Where a blocker or occurrence happened, or nothing for a step-less subject. */
function promptSourceLocation(
  source: CapabilityPackagePromptSource,
): { jobId: string; stepId: string } | undefined {
  return isSubjectPromptSource(source)
    ? undefined
    : { jobId: source.jobId, stepId: source.stepId };
}

export interface AnalyzeCapabilityPackageInput extends CapabilityPackageResolutionInput {
  /** The subject's content; the manifest is keyed to its hash. */
  rawContent: string;
  /**
   * A cloud copy of a skill or plugin (CAN-6176): files a share blocks on are
   * withheld from its members instead, so the rest still goes, and listed
   * with their reasons. `gitIgnored` answers, for each member packaged, the
   * git-ignored paths in its own folder, with nested repositories git
   * couldn't answer for withheld whole. When git could not answer for the
   * folder's own repository (`checked` false, or null with nothing to
   * withhold), the summary reports it. A dependency skill lives in its own
   * folder, so one member's answer never stands in for another's.
   */
  cloudCopy?: {
    gitIgnored: (descriptor: PipelinePackageSourceDescriptor) => Promise<{
      isIgnored: (absolutePath: string) => boolean;
      checked: boolean;
    } | null>;
  };
  requests: CapabilityPackageRequest[];
  promptSources?: CapabilityPackagePromptSource[];
  /**
   * Requirements the host already knows about, merged into the ones the
   * analyzer derives. A step-less subject has no `dependencies:` manifest to
   * read, so this is how a skill's extracted MCP and plugin names reach the
   * package. An id the analyzer also derives wins, so a declared requirement
   * is never silently replaced by a heuristic one.
   */
  environmentRequirements?: PipelinePackageEnvironmentRequirement[];
  portableResources?: CapabilityPackagePortableResourceInput[];
  /**
   * Problems the host found while discovering portable resources, such as a
   * child pipeline ref it cannot resolve before a run. They block the
   * analysis like the analyzer's own.
   */
  hostBlockers?: PipelinePackageAnalysisBlocker[];
  /**
   * Reference dismissals. `child_pipeline_ref` entries are ones the host
   * applied and are echoed as given; `pipeline_reference` entries are
   * candidates the analyzer applies to ambiguous prompt references and echoes
   * only when one matched.
   */
  dismissedReferences?: PipelinePackageReferenceDismissal[];
  /** Pipelines an automation share carries, including the action pipeline. */
  automationPipelines?: AutomationPipelinePortableInput[];
  /** Asset directories the packaged pipelines declare. */
  fileAssets?: FileAssetPortableInput[];
  /** Home folder asset paths expand against and must stay inside. */
  homedir?: string;
  /**
   * Portable definitions (pipelines, automations, Agents, hooks) carried as
   * one canonical document each. Omitted by every pre-existing subject, which
   * keeps their analysis byte-identical.
   */
  definitionResources?: CapabilityPackageDefinitionResourceInput[];
}

export type CapabilityPackageDefinitionKind = SharedContainerDefinitionKind;

/**
 * A structured capability a definition needs. `key` is either a key present
 * in `capabilityInventoryEntryIdsByKey` (for example a shareable plugin ref
 * key) or a local selection key, `skill:<sourceId>:<skillName>` or
 * `plugin:<marketplaceId>:<pluginName>`, resolved against inventory enable
 * refs.
 */
export interface CapabilityPackageDefinitionRequest {
  key: string;
  provider: PipelinePackageProvider;
  /** A required request that resolves nothing blocks the analysis. */
  required: boolean;
  /** Best effort, as for {@link CapabilityPackageRequest.unconfirmed}. */
  unconfirmed?: boolean;
}

/** Author text a definition executes, scanned like a prompt source. */
export interface CapabilityPackageDefinitionPromptText {
  provider: PipelinePackageProvider;
  text: string;
  unconfirmed?: boolean;
}

/**
 * One portable definition resource. The analyzer stores `document` (its
 * canonical bytes) as the resource's single read-only file, and makes every
 * capability its prompt texts and requests resolve to, plus every definition
 * it depends on, part of its dependency closure.
 */
export interface CapabilityPackageDefinitionResourceInput {
  kind: CapabilityPackageDefinitionKind;
  displayName: string;
  /**
   * Stable canonical identity, unique per kind. The resource id derives from
   * it, so the same definition keeps the same id across analyses.
   */
  identity: string;
  /** Canonical document bytes, as produced by the protocol encoder. */
  document: Uint8Array;
  bindingKey: string;
  sourceLabel?: string;
  sourceVisibility?: Extract<
    PipelinePackageResource['sourceVisibility'],
    'private' | 'local'
  >;
  promptTexts?: CapabilityPackageDefinitionPromptText[];
  requestKeys?: CapabilityPackageDefinitionRequest[];
  /** Identities of other definitions in the same input this one needs. */
  dependsOnIdentities?: string[];
  /**
   * Child pipelines and project actions the definition runs. They are
   * packaged as `child_pipeline` / `pipeline_action` resources, bound with the
   * definition, and made part of its dependency closure.
   */
  portableResources?: Array<
    Omit<CapabilityPackagePortableResourceInput, 'bindingKey'>
  >;
}

/** Deterministic manifest resource id of a definition resource. */
export function capabilityPackageDefinitionResourceId(
  kind: CapabilityPackageDefinitionKind,
  identity: string,
): string {
  return createHash('sha256')
    .update(`${kind}\0${identity}`)
    .digest('hex')
    .slice(0, 24);
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Matches a local selection key such as `skill:custom:app:helper`. */
function inventoryEntryMatchesSelectionKey(
  entry: InvocableInventoryEntry,
  key: string,
): boolean {
  const separator = key.lastIndexOf(':');
  if (separator <= 0) return false;
  const head = key.slice(0, separator);
  const name = key.slice(separator + 1);
  if (name.length === 0) return false;
  if (head.startsWith('skill:'))
    return (
      entry.enableRef.kind === 'skill' &&
      entry.enableRef.sourceId === head.slice('skill:'.length) &&
      entry.enableRef.skillName === name
    );
  if (head.startsWith('plugin:'))
    return (
      entry.enableRef.kind === 'plugin' &&
      entry.enableRef.marketplaceId === head.slice('plugin:'.length) &&
      entry.enableRef.pluginName === name
    );
  return false;
}

function definitionRequestCandidates(
  input: CapabilityPackageResolutionInput,
  request: CapabilityPackageDefinitionRequest,
): InvocableInventoryEntry[] {
  const ids = new Set(input.capabilityInventoryEntryIdsByKey?.[request.key]);
  return input.invocableInventory.entries.filter(
    (entry) =>
      entry.provider === request.provider &&
      (ids.has(entry.id) ||
        inventoryEntryMatchesSelectionKey(entry, request.key)),
  );
}

/**
 * The CAN-10038 rule, shared by the preset share and an Agent inside a
 * container share (CAN-10051): Codex reaches a Claude plugin through a
 * compatibility copy generated from the Claude copy, so the Claude copy
 * carries the plugin's Codex dependency. `rows` are the inventory rows bound
 * to the request's key; one Claude row among them is that copy.
 */
function claudeCopyCarriesCodex(
  key: string,
  rows: readonly InvocableInventoryEntry[],
): boolean {
  return (
    key.startsWith('plugin:') &&
    rows.some((entry) => entry.provider === 'claude')
  );
}

/**
 * An Agent definition (CAN-10051) needs no Codex copy of a plugin whose
 * Claude copy its own confirmed Claude request selects, while this machine
 * has no prepared Codex copy. That Codex request is dropped, not marked
 * unconfirmed, so the all-or-nothing fallback never strips other best-effort
 * finds. A prepared or native Codex copy stays required and ships. Pipeline,
 * automation and hook definitions are left alone: a Codex step reads Codex
 * trees only.
 */
function agentCodexRequestsBesideClaudeCopy(
  input: AnalyzeCapabilityPackageInput,
): AnalyzeCapabilityPackageInput {
  if (!input.definitionResources) return input;
  return {
    ...input,
    definitionResources: input.definitionResources.map((definition) => {
      const requests = definition.requestKeys ?? [];
      return definition.kind !== 'agent_definition'
        ? definition
        : {
            ...definition,
            requestKeys: requests.filter(
              (request) =>
                request.provider !== 'codex' ||
                definitionRequestCandidates(input, request).some(
                  (entry) => !entry.requiresCodexCompatPrepare,
                ) ||
                !requests.some(
                  (claude) =>
                    claude.key === request.key &&
                    claude.provider === 'claude' &&
                    claude.required &&
                    !claude.unconfirmed &&
                    claudeCopyCarriesCodex(
                      claude.key,
                      definitionRequestCandidates(input, claude),
                    ),
                ),
            ),
          };
    }),
  };
}

/**
 * The structured requests of a step-less subject's skill and plugin keys,
 * each required under both providers, with one exception (CAN-10038): the
 * Codex request of a plugin whose Claude copy is installed is unconfirmed.
 * Codex reaches such a plugin through a compatibility copy generated from
 * the Claude copy, and a recipient derives its own from the Claude tree the
 * share carries. So a prepared Codex copy is packaged, but its absence, or
 * Codex compatibility turned off, never blocks the share (see
 * `analyzeCapabilityPackage`). The Claude request stays required. A plugin
 * that isn't on this machine, or a Codex-only plugin, has no Claude rows, so
 * nothing changes for it.
 */
export function subjectCapabilityRequests(
  keys: readonly string[],
  inventory: InvocableInventoryCache,
  entryIdsByKey: Readonly<Record<string, string[]>>,
): CapabilityPackageRequest[] {
  return keys.flatMap((key) => {
    const claudeCopy = claudeCopyCarriesCodex(
      key,
      inventory.entries.filter((entry) =>
        entryIdsByKey[key]?.includes(entry.id),
      ),
    );
    return (['claude', 'codex'] as const).map((provider) => ({
      key,
      provider,
      required: true,
      bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
      unconfirmed: provider === 'codex' && claudeCopy,
    }));
  });
}

/**
 * The analysis of any shareable subject. A pipeline is one subject among
 * several; its analysis carries no pipeline-specific state.
 */
export interface CapabilityPackageAnalysisInternal {
  summary: PipelinePackageAnalysisSummary;
  optionalBindings: PipelinePackageBinding[];
  /** Internal-only source closure used to filter notes after optional selection. */
  publisherNoteSources?: Record<
    string,
    { direct: boolean; resourceIds: string[] }
  >;
  blobs: Map<string, Uint8Array>;
  sourceStats: Array<{
    path: string;
    size: number;
    mtimeMs: number;
    sha256: string;
  }>;
  sourceDirectories: Array<{
    path: string;
    entries: string[];
    /** The path was absent when analyzed; its creation makes this stale. */
    missing?: true;
  }>;
  /**
   * A cloud copy's refusal of a SKILL.md or plugin.json that looks like it
   * holds a secret, as the person reads it (CAN-7226): the publish answers
   * with it. Never the matched text.
   */
  secretRefusal?: string;
}

/** Pipeline-named alias kept for existing callers. */
export type PipelinePackageAnalysisInternal = CapabilityPackageAnalysisInternal;

type ResolvedInvocable =
  | { origin: 'inventory'; entry: InvocableInventoryEntry }
  | { origin: 'repo'; entry: RepoLocalInvocableEntry };

/** Component paths a Claude plugin.json may declare (CAN-6176). */
const DECLARED_COMPONENT_KEYS = ['skills', 'commands', 'agents'] as const;
type DeclaredComponentKey = (typeof DECLARED_COMPONENT_KEYS)[number];

type PendingBlocker = Omit<PipelinePackageAnalysisBlocker, 'occurrences'> & {
  provider?: 'claude' | 'codex';
  occurrences?: Array<{ jobId: string; stepId: string }>;
  occurrenceResourceKeys?: string[];
};

interface CollectionBudget {
  files: number;
  bytes: number;
  exhausted: boolean;
  /** The biggest file reserved so far, named when the total cap is hit. */
  largest?: { subject: string; relativePath: string; size: number };
}

function logicalEntryKey(resolved: ResolvedInvocable): string {
  if (resolved.origin === 'repo') return resolved.entry.id;
  const { entry } = resolved;
  if (entry.enableRef.kind === 'none')
    return `${entry.provider}:inherited:${entry.kind}:${entry.name}`;
  return entry.enableRef.kind === 'skill'
    ? `${entry.provider}:skill:${entry.enableRef.sourceId}:${entry.enableRef.skillName}:${entry.kind}:${entry.name}`
    : `${entry.provider}:plugin:${entry.enableRef.marketplaceId}:${entry.enableRef.pluginName}:${entry.kind}:${entry.name}`;
}

function resolvedProvider(resolved: ResolvedInvocable): 'claude' | 'codex' {
  return resolved.entry.provider === 'codex' ? 'codex' : 'claude';
}

function invocationDismissalKey(
  provider: 'claude' | 'codex',
  token: string,
): string {
  return `${provider}\0${token}`;
}

function invocationCandidates(
  inventory: InvocableInventoryCache,
  provider: 'claude' | 'codex',
  invocation: string,
): InvocableInventoryEntry[] {
  const exact = inventory.entries.filter(
    (entry) =>
      entry.provider === provider && entry.invocationKey === invocation,
  );
  if (exact.length > 0 || provider !== 'claude') return exact;

  const qualified = invocation.match(/^\/([^:]+):([^:]+)$/);
  if (!qualified) return exact;
  const [, pluginName, memberName] = qualified;
  return inventory.entries.filter(
    (entry) =>
      entry.provider === provider &&
      entry.enableRef.kind === 'plugin' &&
      entry.enableRef.pluginName === pluginName &&
      entry.name === memberName,
  );
}

function resolveInvocationTarget(
  input: CapabilityPackageResolutionInput,
  provider: 'claude' | 'codex',
  invocation: string,
): ResolvedInvocable[] {
  const repoMatches =
    provider === 'claude'
      ? (input.repoLocalInvocables?.entries ?? [])
          .filter((entry) => entry.invocationKey === invocation)
          .map((entry): ResolvedInvocable => ({ origin: 'repo', entry }))
      : [];
  if (repoMatches.length > 0) return repoMatches;
  return invocationCandidates(
    input.invocableInventory,
    provider,
    invocation,
  ).map((entry): ResolvedInvocable => ({ origin: 'inventory', entry }));
}

function sourceDescriptor(
  input: CapabilityPackageResolutionInput,
  resolved: ResolvedInvocable,
): PipelinePackageSourceDescriptor | undefined {
  return resolved.origin === 'repo'
    ? input.sourceByRepoLocalEntryId?.[resolved.entry.id]
    : input.sourceByInventoryEntryId?.[resolved.entry.id];
}

function classifyInvocation(
  input: CapabilityPackageResolutionInput,
  token: InvocationTokenContext,
  provider: 'claude' | 'codex',
  origin: 'prompt' | 'body' | 'frontmatter',
  requiresResolution: boolean,
):
  | { kind: 'resolved'; target: ResolvedInvocable }
  | { kind: 'ambiguous' }
  | { kind: 'ignored'; dismissed: boolean }
  | { kind: 'unresolved'; dismissible: boolean } {
  // A token that looks like a secret is never dismissible, and a stored
  // dismissal of one is ignored: a dismissal keeps the token and turns it
  // into a publisher note the package uploads (CAN-7476).
  const dismissible =
    (origin === 'prompt' || origin === 'body') &&
    labelSecretRule(token.value, sharedTextLabelCheck) === null;
  if (isExplicitPathInvocationToken(token)) {
    return { kind: 'ignored', dismissed: false };
  }
  const logical = new Map(
    resolveInvocationTarget(input, provider, token.value).map((target) => [
      logicalEntryKey(target),
      target,
    ]),
  );
  if (logical.size === 1) {
    const target = Array.from(logical.values())[0];
    if (target) return { kind: 'resolved', target };
  }
  if (logical.size > 1) return { kind: 'ambiguous' };
  if (
    dismissible &&
    input.dismissedInvocations?.some(
      (dismissal) =>
        dismissal.provider === provider && dismissal.token === token.value,
    )
  ) {
    return { kind: 'ignored', dismissed: true };
  }
  if (origin !== 'frontmatter' && isPathShapedInvocationToken(token)) {
    return { kind: 'ignored', dismissed: false };
  }
  if (!requiresResolution) {
    return { kind: 'ignored', dismissed: false };
  }
  return { kind: 'unresolved', dismissible };
}

function finalizeBlockers(
  pending: readonly PendingBlocker[],
  occurrencesForResourceKey: (
    resourceKey: string,
  ) => Array<{ jobId: string; stepId: string }>,
): PipelinePackageAnalysisBlocker[] {
  const deduped = new Map<string, PipelinePackageAnalysisBlocker>();
  for (const blocker of pending) {
    const {
      occurrences: directOccurrences = [],
      occurrenceResourceKeys = [],
      provider,
      ...publicBlocker
    } = blocker;
    const occurrences = [
      ...directOccurrences,
      ...occurrenceResourceKeys.flatMap(occurrencesForResourceKey),
      ...(blocker.jobId && blocker.stepId
        ? [{ jobId: blocker.jobId, stepId: blocker.stepId }]
        : []),
    ];
    const key = `${blocker.code}\0${provider ?? ''}\0${blocker.subject ?? blocker.relativePath ?? blocker.message}`;
    const existing = deduped.get(key);
    if (existing) {
      // A grouped blocker is dismissible only when every occurrence is. In
      // particular, a prompt mention must not make a matching structured
      // frontmatter reference dismissible.
      if (!existing.dismissal || !publicBlocker.dismissal) {
        delete existing.dismissal;
      }
      if (
        existing.origin === 'transitive' ||
        publicBlocker.origin === 'transitive'
      ) {
        existing.origin = 'transitive';
        if (publicBlocker.origin === 'transitive') {
          existing.message = publicBlocker.message;
        }
      }
      const seen = new Set(
        existing.occurrences.map(({ jobId, stepId }) => `${jobId}\0${stepId}`),
      );
      for (const occurrence of occurrences) {
        const occurrenceKey = `${occurrence.jobId}\0${occurrence.stepId}`;
        if (!seen.has(occurrenceKey)) {
          existing.occurrences.push(occurrence);
          seen.add(occurrenceKey);
        }
      }
      continue;
    }
    deduped.set(key, { ...publicBlocker, occurrences });
  }
  return Array.from(deduped.values());
}

function frontmatterFieldValues(
  value: string,
  keys: ReadonlySet<string>,
): string[] {
  const match = value.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match?.[1]) return [];
  const values: string[] = [];
  let activeKey = false;
  for (const line of match[1].split(/\r?\n/)) {
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (keyMatch) {
      activeKey = keys.has(keyMatch[1] ?? '');
    }
    const raw = keyMatch
      ? activeKey
        ? keyMatch[2]
        : undefined
      : activeKey
        ? line.match(/^\s*-\s*(.+)$/)?.[1]
        : undefined;
    if (!raw) continue;
    for (const item of raw.match(/[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)*/g) ??
      []) {
      values.push(item);
    }
  }
  return values;
}

function frontmatterInvocationStrings(
  value: string,
  provider: 'claude' | 'codex',
  pluginName: string | undefined,
): string[] {
  return frontmatterFieldValues(
    value,
    new Set(['skills', 'skill', 'commands', 'command']),
  ).map((item) => {
    const qualified = item.includes(':')
      ? item
      : pluginName
        ? `${pluginName}:${item}`
        : item;
    return `${provider === 'codex' ? '$' : '/'}${qualified}`;
  });
}

const SEND_AGENT_MESSAGE_ACTION = 'builtin/send-agent-message';

function stepPromptText(
  pipeline: Pipeline,
  step: Pipeline['jobs'][string]['steps'][number],
): string {
  const configuredModel =
    typeof step.with?.model === 'string' ? step.with.model : undefined;
  const aliasInstructions = configuredModel
    ? pipeline.model_aliases?.find((alias) => alias.id === configuredModel)
        ?.defaults
    : undefined;
  return [
    typeof step.with?.prompt === 'string' ? step.with.prompt : undefined,
    typeof step.with?.system_prompt === 'string'
      ? step.with.system_prompt
      : undefined,
    // A send step's message is the prompt of the chat it starts, as a
    // converted chat automation's is, so its commands are packaged too.
    step.uses === SEND_AGENT_MESSAGE_ACTION &&
    typeof step.with?.text === 'string'
      ? step.with.text
      : undefined,
    aliasInstructions && !('agent_id' in aliasInstructions)
      ? aliasInstructions.instructions
      : undefined,
  ]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
}

function canonicalStepIds(
  jobId: string,
  steps: Pipeline['jobs'][string]['steps'],
): string[] {
  return assignStepIds(steps, jobId).map((step) => step.id);
}

function affectedStepsForIds(
  pipeline: Pipeline,
  stepIds: readonly string[] | undefined,
): Array<{ jobId: string; stepId: string }> {
  const filter = stepIds ? new Set(stepIds) : null;
  return Object.entries(pipeline.jobs).flatMap(([jobId, job]) =>
    canonicalStepIds(jobId, job.steps).flatMap((stepId) => {
      return !filter || filter.has(stepId) ? [{ jobId, stepId }] : [];
    }),
  );
}

function affectedStepsForCollection(
  pipeline: Pipeline,
  collectionId: string,
): Array<{ jobId: string; stepId: string }> {
  const aliasIds = new Set(
    (pipeline.model_aliases ?? [])
      .filter(
        (alias) =>
          alias.defaults &&
          !('agent_id' in alias.defaults) &&
          alias.defaults.plugin_collection_id === collectionId,
      )
      .map((alias) => alias.id),
  );
  return Object.entries(pipeline.jobs).flatMap(([jobId, job]) =>
    job.steps.flatMap((step, index) => {
      const stepId = canonicalStepIds(jobId, job.steps)[index];
      if (!stepId) return [];
      return step.with?.plugin_collection_id === collectionId ||
        (typeof step.with?.model === 'string' && aliasIds.has(step.with.model))
        ? [{ jobId, stepId }]
        : [];
    }),
  );
}

function structuredCapabilities(pipeline: Pipeline): Array<{
  key: string;
  required: boolean;
  affectedSteps: Array<{ jobId: string; stepId: string }>;
}> {
  const capabilities = new Map<
    string,
    {
      key: string;
      required: boolean;
      affectedSteps: Map<string, { jobId: string; stepId: string }>;
    }
  >();
  const add = (
    key: string,
    required: boolean,
    affectedSteps: Array<{ jobId: string; stepId: string }>,
  ): void => {
    const existing = capabilities.get(key) ?? {
      key,
      required: false,
      affectedSteps: new Map(),
    };
    existing.required ||= required;
    for (const affectedStep of affectedSteps) {
      existing.affectedSteps.set(
        `${affectedStep.jobId}\0${affectedStep.stepId}`,
        affectedStep,
      );
    }
    capabilities.set(key, existing);
  };
  for (const dependency of pipeline.dependencies ?? []) {
    if (dependency.kind !== 'skill' && dependency.kind !== 'plugin') continue;
    add(
      getShareablePluginRefKey(dependency.ref),
      dependency.required === true,
      affectedStepsForIds(pipeline, dependency.steps),
    );
  }
  for (const capability of collectPipelineCapabilityRefs(pipeline)) {
    add(
      getShareablePluginRefKey(
        getPipelinePluginDefaultRef(capability.defaultRef),
      ),
      capability.required,
      affectedStepsForCollection(pipeline, capability.collectionId),
    );
  }
  return Array.from(capabilities.values()).map((capability) => ({
    ...capability,
    affectedSteps: Array.from(capability.affectedSteps.values()),
  }));
}

export function dependenciesToEnvironmentRequirements(
  dependencies: readonly PipelineDependencyInput[],
  affectedStepsForDependency: (
    dependency: PipelineDependencyInput,
  ) => Array<{ jobId: string; stepId: string }> = () => [],
): PipelinePackageEnvironmentRequirement[] {
  const requirements: PipelinePackageEnvironmentRequirement[] = [];
  for (const dependency of dependencies) {
    if (dependency.kind === 'skill' || dependency.kind === 'plugin') continue;
    const common = {
      id: dependency.id,
      required: dependency.required ?? false,
      affectedSteps: affectedStepsForDependency(dependency),
      setupHint:
        dependency.install?.instructions ??
        dependency.capability ??
        'Configure this dependency before running the affected steps.',
    };
    if (dependency.kind === 'connector') {
      requirements.push({
        ...common,
        kind: 'connector',
        displayName: dependency.connector,
      });
    } else if (dependency.kind === 'mcp') {
      requirements.push({
        ...common,
        kind: 'mcp',
        displayName: dependency.server.catalog_id,
      });
    } else if (dependency.kind === 'local_runtime') {
      requirements.push({
        ...common,
        kind: 'runtime',
        displayName: dependency.runtime,
      });
    } else {
      requirements.push({
        ...common,
        kind: 'command',
        displayName: dependency.package.probe,
      });
    }
  }
  return requirements;
}

function declaredEnvironmentRequirements(
  pipeline: Pipeline,
): PipelinePackageEnvironmentRequirement[] {
  const requirements = dependenciesToEnvironmentRequirements(
    pipeline.dependencies ?? [],
    (dependency) => affectedStepsForIds(pipeline, dependency.steps),
  );
  for (const alias of pipeline.model_aliases ?? []) {
    const affectedSteps = Object.entries(pipeline.jobs).flatMap(
      ([jobId, job]) =>
        job.steps.flatMap((step, index) => {
          const stepId = canonicalStepIds(jobId, job.steps)[index];
          if (!stepId) return [];
          return step.with?.model === alias.id ? [{ jobId, stepId }] : [];
        }),
    );
    if (affectedSteps.length === 0) continue;
    const model =
      alias.defaults &&
      'base' in alias.defaults &&
      alias.defaults.base !== undefined
        ? alias.defaults.base
        : alias.name;
    requirements.push({
      id: `model:${alias.id}`,
      kind: 'model',
      displayName: model,
      required: true,
      affectedSteps,
      setupHint: `Choose an available model for ${alias.name}.`,
    });
  }
  return requirements;
}

/**
 * Reserve one file against the package caps, recording the blocker that names
 * the file to leave out when a cap is hit. Once a cap is hit the budget is
 * exhausted and every later reservation fails without another blocker.
 */
function reserveCollectionFile(
  budget: CollectionBudget,
  blockers: PendingBlocker[],
  current: { subject: string; relativePath: string; size: number },
): boolean {
  if (budget.exhausted) return false;
  const { size } = current;
  let exceeded:
    | { limit: PipelinePackageLimit; file: typeof current; message: string }
    | undefined;
  if (size > PIPELINE_PACKAGE_MAX_FILE_BYTES) {
    exceeded = {
      limit: 'file_size',
      file: current,
      message: `${current.subject} exceeds the per-file limit.`,
    };
  } else if (budget.files + 1 > PIPELINE_PACKAGE_MAX_FILES) {
    exceeded = {
      limit: 'file_count',
      file: current,
      message: `${current.subject} exceeds the file-count limit.`,
    };
  } else if (budget.bytes + size > PIPELINE_PACKAGE_MAX_TOTAL_BYTES) {
    // The file that tipped the total over is arbitrary: it is whichever was
    // read last. The largest one is what leaving out actually helps.
    const largest =
      budget.largest && budget.largest.size >= size ? budget.largest : current;
    exceeded = {
      limit: 'total_size',
      file: largest,
      message: `${largest.subject} is the largest file in a package that exceeds the total-size limit.`,
    };
  }
  if (exceeded) {
    blockers.push({
      code: 'PACKAGE_LIMIT_EXCEEDED',
      limit: exceeded.limit,
      message: exceeded.message,
      subject: exceeded.file.subject,
      relativePath: exceeded.file.relativePath,
    });
    budget.exhausted = true;
    return false;
  }
  budget.files += 1;
  budget.bytes += size;
  if (!budget.largest || size > budget.largest.size) budget.largest = current;
  return true;
}

interface CollectMemberFilesOptions {
  /**
   * Withhold mode, for file assets and cloud copies. Denied names, `.git`
   * directories, symlinks, files whose content trips the secret scan and
   * (with `isIgnored`) git-ignored paths are left out and reported here
   * instead of blocking; native and opaque executables, escapes and package
   * limits still block. With `memberContent`, a content hit is withheld only
   * when its `withholdHits` says so.
   */
  withhold?: (file: {
    relativePath: string;
    reason: Exclude<PipelinePackageWithheldReason, 'missing_optional_asset'>;
  }) => void;
  /** Asset files are data: their contents are not followed as references and return no texts. */
  data?: boolean;
  /** Whether git ignores an absolute path; withheld as `git_ignored`. */
  isIgnored?: (absolutePath: string) => boolean;
  /**
   * A share or a cloud copy (CAN-7226, CAN-7476): files are also read with
   * the stricter shared check, and a path that looks like a secret is never
   * shown. A SKILL.md or plugin.json it catches is refused through
   * `refuse`. A supporting file it catches is withheld when `withhold` is
   * set (a cloud copy) and blocks otherwise (a share).
   */
  sharedProfile?: { refuse: (message: string) => void };
  /**
   * A workflow's asset, child pipeline or pipeline action (CAN-7492): file
   * contents are read with the stricter shared check, and a hit names the
   * owner, the rule and the file, never the value. Names and paths stay with
   * the final check. A hit is withheld only when `withholdHits` is set (an
   * asset in a cloud copy); otherwise it blocks.
   */
  memberContent?: { owner: PackageFileOwner; withholdHits: boolean };
}

/** A name that looks like a secret, as a blocker may show it. */
function shownSecretName(value: string): string {
  return displayableLabel(value, REDACTED_NAME, sharedTextLabelCheck);
}

/** A path that looks like a secret, as a blocker may show it. */
function shownSecretPath(value: string): string {
  return displayableLabel(value, REDACTED_PATH, sharedTextLabelCheck);
}

/**
 * A message that would show a value looking like a secret, with its details
 * hidden. It covers every message, so a site that interpolates a raw name or
 * path never reaches the dialog or Remote Control (CAN-7476).
 */
function withoutSecretDetails(message: string): string {
  const rule = labelSecretRule(message, sharedTextLabelCheck);
  return rule === null
    ? message
    : `Part of this package looks like it contains a secret (${sharedSkillSecretRuleLabel(rule)}), so the details are hidden. Rename it, then share again.`;
}

/**
 * A blocker whose subject, path or message looks like a secret, with each
 * redacted. A share's dialog and Remote Control show these (CAN-7476).
 */
function withSecretPathsRedacted(blocker: PendingBlocker): PendingBlocker {
  return {
    ...blocker,
    message: withoutSecretDetails(blocker.message),
    ...(blocker.subject === undefined
      ? {}
      : { subject: shownSecretPath(blocker.subject) }),
    ...(blocker.relativePath === undefined
      ? {}
      : { relativePath: shownSecretPath(blocker.relativePath) }),
  };
}

/**
 * The last check over every name and path a package carries or its summary
 * shows, and the job and step names blockers are located at (CAN-7476). A
 * value that looks like a secret is redacted in place and blocks: one blocker
 * for names and one for paths, each listing every kind of field hit and the
 * rule, never a value. The checks before it cover the cases they know; this
 * one catches any field they miss.
 */
function blockSecretShapedNames(
  manifest: PipelinePackageManifestV1,
  summary: {
    packagedPipelines?: PipelinePackagePackagedPipeline[];
    withheldFiles?: PipelinePackageWithheldFile[];
    withheldMemberFiles?: CapabilityPackageWithheldMemberFile[];
    dismissedReferences?: PipelinePackageReferenceDismissal[];
  },
  locations: ReadonlyArray<{ jobId?: string; stepId?: string }>,
): PendingBlocker[] {
  const hits = new Map<
    string,
    { kinds: string[]; rule: SharedTextCredentialRule }
  >();
  const check = (
    kind: string,
    value: string,
    redact: (shown: string) => void,
    isPath = false,
  ): void => {
    const rule = labelSecretRule(value, sharedTextLabelCheck);
    if (rule === null) return;
    const shown = isPath ? REDACTED_PATH : REDACTED_NAME;
    redact(shown);
    const hit = hits.get(shown);
    if (hit === undefined) hits.set(shown, { kinds: [kind], rule });
    else if (!hit.kinds.includes(kind)) hit.kinds.push(kind);
  };
  // Every manifest field, read from the list the hosted commit reads too.
  forEachPipelinePackageManifestText(
    manifest,
    ({ kind, value, isPath, replace }) => check(kind, value, replace, isPath),
  );
  for (const pipeline of summary.packagedPipelines ?? []) {
    check('id', pipeline.resourceId, (v) => (pipeline.resourceId = v));
    check('pipeline key', pipeline.key, (v) => (pipeline.key = v));
    check('pipeline name', pipeline.name, (v) => (pipeline.name = v));
  }
  for (const file of summary.withheldFiles ?? []) {
    check('pipeline key', file.pipelineKey, (v) => (file.pipelineKey = v));
    check('asset id', file.assetId, (v) => (file.assetId = v));
    check('file path', file.relativePath, (v) => (file.relativePath = v), true);
  }
  for (const file of summary.withheldMemberFiles ?? []) {
    check('folder name', file.rootName, (v) => (file.rootName = v));
    check('file path', file.relativePath, (v) => (file.relativePath = v), true);
  }
  for (const reference of summary.dismissedReferences ?? [])
    check('pipeline reference', reference.token, (v) => (reference.token = v));
  // Redacted where blockers show them, once they are grouped.
  for (const location of locations)
    for (const value of [location.jobId, location.stepId])
      if (value !== undefined) check('step name', value, () => undefined);
  return [...hits].map(([shown, { kinds, rule }]) => ({
    code: 'SUSPECTED_SECRET',
    subject: shown,
    message: secretShapedTextMessage({
      kinds,
      ruleLabel: sharedSkillSecretRuleLabel(rule),
      isPath: shown === REDACTED_PATH,
      verb: 'share',
    }),
  }));
}

async function collectMemberFiles(
  descriptor: PipelinePackageSourceDescriptor,
  provider: 'claude' | 'codex',
  blockers: PendingBlocker[],
  blobs: Map<string, Uint8Array>,
  sourceStats: CapabilityPackageAnalysisInternal['sourceStats'],
  sourceDirectories: CapabilityPackageAnalysisInternal['sourceDirectories'],
  budget: CollectionBudget,
  options: CollectMemberFilesOptions = {},
): Promise<{ entries: PipelinePackageFileEntry[]; texts: string[] }> {
  const { data, isIgnored, sharedProfile, memberContent } = options;
  // A path that itself looks like a secret, such as a file or skill folder
  // named after a token, is never shown by a cloud copy, just as the
  // scanner redacts it (CAN-7226).
  const shownPath = (relativePath: string): string =>
    sharedProfile === undefined
      ? relativePath
      : displayableLabel(relativePath, '[redacted path]', sharedTextLabelCheck);
  const withhold: CollectMemberFilesOptions['withhold'] =
    options.withhold === undefined
      ? undefined
      : (file): void =>
          options.withhold?.({
            ...file,
            relativePath: shownPath(file.relativePath),
          });
  const sourceRoot = path.resolve(descriptor.sourceRoot);
  const memberRoot = path.resolve(sourceRoot, descriptor.memberPath);
  const exportRoot = descriptor.exportRoot
    ? path.resolve(descriptor.exportRoot)
    : sourceRoot;
  const relativeMember = path.relative(sourceRoot, memberRoot);
  if (relativeMember.startsWith('..') || path.isAbsolute(relativeMember)) {
    blockers.push({
      code: 'SOURCE_PATH_ESCAPE',
      message: 'A dependency path escapes its source root.',
    });
    return { entries: [], texts: [] };
  }
  const entries: PipelinePackageFileEntry[] = [];
  const texts: string[] = [];
  const visited = new Set<string>();
  const outputPath = (absolutePath: string): string =>
    path
      .relative(
        descriptor.runtimeKind === 'plugin_fragment' ? sourceRoot : memberRoot,
        absolutePath,
      )
      .split(path.sep)
      .join('/');
  const canonicalSourceRoot = await fs
    .realpath(sourceRoot)
    .catch(() => sourceRoot);
  // Any casing: a case-insensitive volume loads `skill.md` as the SKILL.md
  // the publish sends, so it is that same file (CAN-6176).
  const isPrimarySkillFile = (normalized: string): boolean =>
    path.dirname(normalized) === memberRoot &&
    path.basename(normalized).toLowerCase() === 'skill.md';
  // A standalone skill's publish sends its SKILL.md as the skill itself, so
  // that file blocks rather than being withheld: leaving it out of the
  // package would not keep its content here (CAN-6176). A plugin uploads
  // only the analysed files, so any of its files can be withheld.
  const withholdFor = (
    normalized: string,
  ): CollectMemberFilesOptions['withhold'] =>
    data !== true &&
    descriptor.runtimeKind === 'standalone_skill' &&
    (normalized === memberRoot || isPrimarySkillFile(normalized))
      ? undefined
      : withhold;
  // A plugin's skill is its SKILL.md, so a cloud copy never leaves one out.
  const isPluginSkillFile = (normalized: string): boolean =>
    descriptor.runtimeKind === 'plugin_fragment' &&
    path.basename(normalized).toLowerCase() === 'skill.md';
  /**
   * A cloud copy's refusal of a SKILL.md the shared check catches, in the
   * words a share uses, or null (CAN-7226). The name comes from the skill's
   * folder, and one that looks like a secret is never shown.
   */
  const skillFileRefusal = (
    normalized: string,
    relativePath: string,
    text: string,
  ): string | null => {
    if (sharedProfile === undefined || data === true) return null;
    const decoded = escapeDecodedCopy(text);
    const scanned = (file: string): SharedSkillFile[] => [
      { path: file, text },
      ...(decoded === null ? [] : [{ path: file, text: decoded }]),
    ];
    if (
      descriptor.runtimeKind === 'standalone_skill' &&
      isPrimarySkillFile(normalized)
    ) {
      const finding = scanSharedSkillForSecrets({
        skillName: descriptor.rootName,
        files: scanned('SKILL.md'),
      });
      return finding === null ? null : sharedSkillSecretMessage(finding);
    }
    if (!isPluginSkillFile(normalized)) return null;
    const finding = scanSharedSkillForSecrets({
      skillName: path.basename(path.dirname(normalized)),
      files: scanned(relativePath),
    });
    if (finding !== null) return packagedSkillSecretMessage(finding);
    // A folder above the skill that looks like a secret would travel in the
    // package path, and a SKILL.md can't be left out, so it's refused.
    const pathRule = labelSecretRule(relativePath, sharedTextLabelCheck);
    return pathRule === null
      ? null
      : packagedSkillSecretMessage({
          skillName: '[redacted name]',
          file: '[redacted path]',
          rule: pathRule,
          nameRule: pathRule,
        });
  };
  const refuseSecret = (relativePath: string, message: string): void => {
    const shown = shownPath(relativePath);
    blockers.push({
      code: 'SUSPECTED_SECRET',
      message,
      subject: shown,
      relativePath: shown,
    });
    sharedProfile?.refuse(message);
  };
  // The skill or plugin a share names in its messages, never by a name that
  // looks like a secret (CAN-7476).
  const owner: PackageFileOwner = {
    kind: descriptor.runtimeKind === 'plugin_fragment' ? 'plugin' : 'skill',
    name: displayableLabel(
      descriptor.rootName,
      '[redacted name]',
      sharedTextLabelCheck,
    ),
  };
  /** Why a share stopped for a supporting file: the rule and the file. */
  const memberFileSecretMessage = (
    relativePath: string,
    rule: SharedTextCredentialRule | 'unreadable',
  ): string => {
    const file = shownPath(relativePath);
    if (rule === 'unreadable') return packageFileUncheckedMessage(owner, file);
    const finding = { skillName: owner.name, file, rule };
    return owner.kind === 'plugin'
      ? pluginSecretMessage(finding)
      : sharedSkillSecretMessage(finding);
  };
  const sourcePathIsSafe = async (normalized: string): Promise<boolean> => {
    const withhold = withholdFor(normalized);
    const relativeToSource = path.relative(sourceRoot, normalized);
    let current = sourceRoot;
    for (const segment of relativeToSource.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) {
          const relativePath = path
            .relative(sourceRoot, current)
            .split(path.sep)
            .join('/');
          if (withhold) {
            withhold({ relativePath, reason: 'symlink' });
            return false;
          }
          blockers.push({
            code: 'SYMLINK_BLOCKED',
            message: 'Symbolic links cannot be included.',
            subject: relativePath,
            relativePath,
          });
          return false;
        }
      } catch {
        // The caller owns missing-path handling and whether absence blocks.
        return true;
      }
    }
    try {
      const canonicalPath = await fs.realpath(normalized);
      const canonicalRelative = path.relative(
        canonicalSourceRoot,
        canonicalPath,
      );
      if (
        canonicalRelative.startsWith('..') ||
        path.isAbsolute(canonicalRelative)
      ) {
        const relativePath = relativeToSource.split(path.sep).join('/');
        blockers.push({
          code: 'SOURCE_PATH_ESCAPE',
          message: 'A dependency path escapes its source root.',
          subject: relativePath,
          relativePath,
        });
        return false;
      }
    } catch {
      // The caller owns missing-path handling and whether absence blocks.
    }
    return true;
  };
  const releaseFile = (relativePath: string, size: number): void => {
    budget.files -= 1;
    budget.bytes -= size;
    if (budget.largest?.subject === `${descriptor.rootName}/${relativePath}`)
      budget.largest = undefined;
  };
  const reserveFile = (relativePath: string, size: number): boolean =>
    reserveCollectionFile(budget, blockers, {
      // Prefixed with the resource's root so a publisher with several
      // packaged dependencies can tell which folder the file lives in.
      subject: `${descriptor.rootName}/${relativePath}`,
      relativePath,
      size,
    });
  /**
   * The plugin's own component paths from its Claude plugin.json (CAN-6176):
   * kept only when each one resolves inside the plugin, so the analysed
   * manifest declares the skills, commands and agents the plugin declares and
   * never more. A path that is absolute, climbs with `..`, names the plugin
   * root itself, or is or passes through a symbolic link out of the plugin
   * blocks the analysis; a path that doesn't exist declares nothing.
   */
  const declaredComponentPaths = async (
    sourceManifest: Record<string, unknown>,
    manifestPath: string,
  ): Promise<Partial<Record<DeclaredComponentKey, string[]>>> => {
    const declared: Partial<Record<DeclaredComponentKey, string[]>> = {};
    if (provider !== 'claude') return declared;
    const refuse = (key: DeclaredComponentKey, value: string): void => {
      blockers.push({
        code: 'SOURCE_PATH_ESCAPE',
        message: `The plugin's plugin.json declares ${key} at ${JSON.stringify(value.slice(0, 200))}, which is not inside the plugin.`,
        subject: manifestPath,
        relativePath: manifestPath,
      });
    };
    for (const key of DECLARED_COMPONENT_KEYS) {
      const raw = sourceManifest[key];
      if (raw === undefined) continue;
      const values =
        typeof raw === 'string'
          ? [raw]
          : Array.isArray(raw) &&
              raw.every((value): value is string => typeof value === 'string')
            ? raw
            : null;
      if (values === null) {
        blockers.push({
          code: 'SOURCE_PATH_ESCAPE',
          message: `The plugin's plugin.json ${key} must be a path or a list of paths.`,
          subject: manifestPath,
          relativePath: manifestPath,
        });
        continue;
      }
      const kept: string[] = [];
      for (const value of values) {
        const slashed = value.replace(/\\/g, '/');
        if (
          path.posix.isAbsolute(slashed) ||
          path.win32.isAbsolute(value) ||
          slashed.split('/').includes('..')
        ) {
          refuse(key, value);
          continue;
        }
        const relative = path.posix
          .normalize(slashed)
          .replace(/^(?:\.\/)+/, '')
          .replace(/\/+$/, '');
        const absolute = path.resolve(sourceRoot, ...relative.split('/'));
        if (
          relative === '' ||
          relative === '.' ||
          !isPathStrictlyInside(sourceRoot, absolute)
        ) {
          refuse(key, value);
          continue;
        }
        const stat = await fs.lstat(absolute).catch(() => null);
        if (stat === null) continue;
        const real = await fs.realpath(absolute).catch(() => null);
        if (
          stat.isSymbolicLink() ||
          real === null ||
          !isPathStrictlyInside(canonicalSourceRoot, real)
        ) {
          refuse(key, value);
          continue;
        }
        const declaredPath = `./${relative}`;
        if (!kept.includes(declaredPath)) kept.push(declaredPath);
      }
      if (kept.length > 0) declared[key] = kept;
    }
    return declared;
  };
  const includeSanitizedPluginManifest = async (
    manifestPath: string,
  ): Promise<void> => {
    const normalized = path.resolve(manifestPath);
    if (!(await sourcePathIsSafe(normalized))) return;
    const stat = await fs.lstat(normalized);
    if (stat.isSymbolicLink()) {
      const relativePath = outputPath(normalized);
      blockers.push({
        code: 'SYMLINK_BLOCKED',
        message: 'Symbolic links cannot be included.',
        subject: relativePath,
        relativePath,
      });
      return;
    }
    if (!stat.isFile()) return;
    const relativePath = outputPath(normalized);
    if (!reserveFile(relativePath, stat.size)) return;
    const sourceBytes = new Uint8Array(await fs.readFile(normalized));
    const sourceText = new TextDecoder('utf-8', { fatal: false }).decode(
      sourceBytes,
    );
    // A plugin copy without its plugin.json would not load, so a cloud copy
    // refuses one the shared check catches, naming the plugin, escapes
    // decoded too, even for a key the generated manifest drops (CAN-7226).
    const manifestScan = (text: string): SharedSkillSecretFinding | null =>
      scanSharedSkillForSecrets({
        skillName: descriptor.rootName,
        files: [{ path: relativePath, text }],
      });
    const decodedSource =
      sharedProfile === undefined ? null : escapeDecodedCopy(sourceText);
    const manifestFinding =
      sharedProfile === undefined
        ? null
        : (manifestScan(sourceText) ??
          (decodedSource === null ? null : manifestScan(decodedSource)));
    if (manifestFinding !== null) {
      refuseSecret(relativePath, pluginSecretMessage(manifestFinding));
      return;
    }
    if (findPackageFileCredentialRule(sourceBytes) !== null) {
      // A share blocks, and so does a cloud copy: leaving the manifest out
      // would ship a plugin that doesn't load.
      const withholdManifest =
        sharedProfile === undefined ? withholdFor(normalized) : undefined;
      if (withholdManifest) {
        releaseFile(relativePath, stat.size);
        withholdManifest({ relativePath, reason: 'suspected_secret' });
        return;
      }
      blockers.push({
        code: 'SUSPECTED_SECRET',
        message: 'A dependency file may contain a credential.',
        subject: relativePath,
        relativePath,
      });
      return;
    }
    const sourceSha256 = createHash('sha256').update(sourceBytes).digest('hex');
    sourceStats.push({
      path: normalized,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: sourceSha256,
    });
    let sourceManifest: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(sourceText);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        sourceManifest = parsed as Record<string, unknown>;
      }
    } catch {
      // The provider inventory already validated discoverable manifests. Fall
      // back to the descriptor identity rather than exporting malformed bytes.
    }
    const identity = {
      name:
        typeof sourceManifest.name === 'string' && sourceManifest.name.trim()
          ? sourceManifest.name
          : descriptor.rootName,
      ...(typeof sourceManifest.version === 'string'
        ? { version: sourceManifest.version }
        : {}),
      ...(typeof sourceManifest.description === 'string'
        ? { description: sourceManifest.description }
        : {}),
      ...(await declaredComponentPaths(sourceManifest, relativePath)),
    };
    const identityText = `${JSON.stringify(identity, null, 2)}\n`;
    const bytes = new TextEncoder().encode(identityText);
    // What uploads is this generated manifest, whose strings are decoded, so
    // an escape such as `\/` can't hide a credential the source scan missed.
    const identityFinding =
      sharedProfile === undefined ? null : manifestScan(identityText);
    if (identityFinding !== null) {
      refuseSecret(relativePath, pluginSecretMessage(identityFinding));
      return;
    }
    if (findPackageFileCredentialRule(bytes) !== null) {
      blockers.push({
        code: 'SUSPECTED_SECRET',
        message: 'A dependency file may contain a credential.',
        subject: relativePath,
        relativePath,
      });
      return;
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    blobs.set(sha256, bytes);
    entries.push({
      path: outputPath(normalized),
      sha256,
      size: bytes.byteLength,
      mode: 'read',
    });
    texts.push(new TextDecoder().decode(bytes));
    visited.add(normalized);
  };
  const includeSyntheticPluginManifest = (manifestPath: string): void => {
    const normalized = path.resolve(manifestPath);
    const bytes = new TextEncoder().encode(
      `${JSON.stringify({ name: descriptor.syntheticManifestName }, null, 2)}\n`,
    );
    const relativePath = outputPath(normalized);
    if (!reserveFile(relativePath, bytes.byteLength)) return;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    blobs.set(sha256, bytes);
    entries.push({
      path: relativePath,
      sha256,
      size: bytes.byteLength,
      mode: 'read',
    });
    texts.push(new TextDecoder().decode(bytes));
    visited.add(normalized);
    sourceDirectories.push({ path: normalized, entries: [], missing: true });
  };
  const includePath = async (
    absolutePath: string,
    missingIsBlocker = true,
  ): Promise<void> => {
    if (budget.exhausted) return;
    const normalized = path.resolve(absolutePath);
    if (visited.has(normalized)) return;
    const relativeToExportRoot = path.relative(exportRoot, normalized);
    if (
      relativeToExportRoot.startsWith('..') ||
      path.isAbsolute(relativeToExportRoot)
    ) {
      blockers.push({
        code: 'SOURCE_PATH_ESCAPE',
        message: 'A dependency path escapes its export root.',
        subject: path
          .relative(sourceRoot, normalized)
          .split(path.sep)
          .join('/'),
      });
      return;
    }
    const relativeToSource = path.relative(sourceRoot, normalized);
    if (
      relativeToSource.startsWith('..') ||
      path.isAbsolute(relativeToSource)
    ) {
      blockers.push({
        code: 'SOURCE_PATH_ESCAPE',
        message: 'A dependency path escapes its source root.',
      });
      return;
    }
    if (!(await sourcePathIsSafe(normalized))) return;
    let stat;
    try {
      stat = await fs.lstat(normalized);
    } catch (error) {
      const relativePath = relativeToSource.split(path.sep).join('/');
      const blocker = sourceReadBlocker(
        error,
        'A referenced dependency file is missing.',
        { subject: relativePath, relativePath },
      );
      if (missingIsBlocker) blockers.push(blocker);
      return;
    }
    visited.add(normalized);
    const withhold = withholdFor(normalized);
    if (options.withhold && isIgnored !== undefined && isIgnored(normalized)) {
      const relativePath = outputPath(normalized);
      if (withhold) {
        withhold({ relativePath, reason: 'git_ignored' });
        return;
      }
      blockers.push({
        code: 'EXPORT_DENIED_FILE',
        message: "Git ignores this skill's SKILL.md.",
        subject: relativePath,
        relativePath,
      });
      return;
    }
    if (stat.isSymbolicLink()) {
      const relativePath = outputPath(normalized);
      if (withhold) {
        withhold({ relativePath, reason: 'symlink' });
        return;
      }
      blockers.push({
        code: 'SYMLINK_BLOCKED',
        message: 'Symbolic links cannot be included.',
        subject: relativePath,
        relativePath,
      });
      return;
    }
    if (
      withhold &&
      normalized !== memberRoot &&
      path.basename(normalized) === '.git'
    ) {
      // Listed once for the whole repository rather than file by file.
      withhold({
        relativePath: outputPath(normalized),
        reason: 'git_directory',
      });
      return;
    }
    if (stat.isDirectory()) {
      const children = await fs.readdir(normalized, { withFileTypes: true });
      sourceDirectories.push({
        path: normalized,
        entries: children
          .map((child) =>
            [
              child.name,
              child.isDirectory()
                ? 'directory'
                : child.isFile()
                  ? 'file'
                  : child.isSymbolicLink()
                    ? 'symlink'
                    : 'other',
            ].join('\0'),
          )
          .sort(),
      });
      for (const child of children) {
        await includePath(path.join(normalized, child.name));
        if (budget.exhausted) break;
      }
      return;
    }
    if (!stat.isFile()) return;
    const relativePath = outputPath(normalized);
    const basename = path.basename(normalized);
    if (
      DENIED_BASENAME.test(basename) ||
      relativePath.split('/').includes('.git')
    ) {
      if (withhold) {
        withhold({
          relativePath,
          reason: DENIED_BASENAME.test(basename)
            ? 'denied_name'
            : 'git_directory',
        });
        return;
      }
      blockers.push({
        code: 'EXPORT_DENIED_FILE',
        message: 'A dependency contains a file that cannot be exported.',
        subject: relativePath,
        relativePath,
      });
      return;
    }
    // A file whose own path looks like a secret is left out of a cloud copy
    // and blocks a share, whatever it holds, since the path would travel in
    // the package (CAN-7476). A SKILL.md a copy can't do without is refused
    // by its name instead.
    const pathRule =
      sharedProfile === undefined || isPluginSkillFile(normalized)
        ? null
        : labelSecretRule(relativePath, sharedTextLabelCheck);
    if (pathRule !== null) {
      if (withhold) {
        withhold({ relativePath, reason: 'suspected_secret' });
        return;
      }
      blockers.push({
        code: 'SUSPECTED_SECRET',
        message: packageFileNameSecretMessage(owner, pathRule),
        subject: shownPath(relativePath),
        relativePath: shownPath(relativePath),
      });
      return;
    }
    if (!reserveFile(relativePath, stat.size)) return;
    const bytes = new Uint8Array(await fs.readFile(normalized));
    if (detectPipelinePackageNativeExecutable(bytes) !== null) {
      blockers.push({
        code: 'NATIVE_EXECUTABLE_BLOCKED',
        message: 'Native executable files cannot be included.',
        subject: relativePath,
        relativePath,
      });
      return;
    }
    const executable = (stat.mode & 0o111) !== 0;
    if (executable && !isPipelinePackageExecutableScript(bytes)) {
      blockers.push({
        code: 'OPAQUE_EXECUTABLE_BLOCKED',
        message: 'Opaque executable files cannot be included.',
        subject: relativePath,
        relativePath,
      });
      return;
    }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const skillRefusal = skillFileRefusal(normalized, relativePath, text);
    if (skillRefusal !== null) {
      refuseSecret(relativePath, skillRefusal);
      return;
    }
    const contentRule =
      sharedProfile === undefined && memberContent === undefined
        ? findPackageFileCredentialRule(bytes)
        : findSharedMemberFileCredentialRule(bytes);
    if (contentRule !== null) {
      if (
        withhold &&
        (memberContent === undefined
          ? !(sharedProfile !== undefined && isPluginSkillFile(normalized))
          : memberContent.withholdHits)
      ) {
        releaseFile(relativePath, stat.size);
        withhold({ relativePath, reason: 'suspected_secret' });
        return;
      }
      // A workflow file's path is redacted here only: a withheld one keeps
      // its path for the final check, which blocks on it (CAN-7476).
      const shownFile =
        memberContent === undefined
          ? shownPath(relativePath)
          : shownSecretPath(relativePath);
      blockers.push({
        code: 'SUSPECTED_SECRET',
        message:
          memberContent !== undefined
            ? contentRule === 'unreadable'
              ? packageFileUncheckedMessage(memberContent.owner, shownFile)
              : packageFileSecretMessage(
                  memberContent.owner,
                  shownFile,
                  contentRule,
                )
            : sharedProfile === undefined
              ? 'A dependency file may contain a credential.'
              : memberFileSecretMessage(relativePath, contentRule),
        subject: shownFile,
        relativePath: shownFile,
      });
      return;
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    blobs.set(sha256, bytes);
    sourceStats.push({
      path: normalized,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256,
    });
    entries.push({
      path: relativePath,
      sha256,
      size: bytes.byteLength,
      mode: executable ? 'execute' : 'read',
    });
    if (data === true) return;
    if (!text.includes('\u0000')) {
      texts.push(text);
      const references = new Set<string>();
      for (const match of Array.from(
        text.matchAll(/\]\(([^)#?]+)(?:#[^)]*)?\)/g),
      )) {
        if (match[1]) references.add(match[1]);
      }
      for (const match of Array.from(
        text.matchAll(
          /(?:^|[\s'"`(])((?:\.\.\/|\.\/)?(?:scripts|references|assets|docs)\/[A-Za-z0-9._/ -]+)/gm,
        ),
      )) {
        if (match[1]) references.add(match[1].trim().replace(/[.,;:!?]+$/, ''));
      }
      for (const reference of Array.from(references)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(reference)) continue;
        // Free-form prose and Markdown commonly mention paths in the target
        // repository or use placeholders. Package them when they resolve to a
        // real local source, but do not turn absent examples into blockers.
        await includePath(
          path.resolve(path.dirname(normalized), reference),
          false,
        );
      }
      for (const agentRef of frontmatterFieldValues(
        text,
        new Set(['agent', 'agents']),
      )) {
        const [qualifiedPlugin, agentName] = agentRef.includes(':')
          ? agentRef.split(':', 2)
          : [descriptor.rootName, agentRef];
        if (qualifiedPlugin !== descriptor.rootName || !agentName) {
          const secretRule = labelSecretRule(agentRef, sharedTextLabelCheck);
          blockers.push({
            code: 'UNRESOLVED_INVOCATION',
            message:
              secretRule === null
                ? `Transitive agent ${agentRef} could not be resolved.`
                : `A transitive agent that looks like a secret (${sharedSkillSecretRuleLabel(secretRule)}) could not be resolved.`,
            subject: secretRule === null ? agentRef : REDACTED_INVOCATION,
            origin: 'transitive',
          });
          continue;
        }
        await includePath(path.join(sourceRoot, 'agents', `${agentName}.md`));
      }
    }
  };
  try {
    if (descriptor.runtimeKind === 'plugin_fragment') {
      const manifestPath = path.join(
        sourceRoot,
        provider === 'codex' ? '.codex-plugin' : '.claude-plugin',
        'plugin.json',
      );
      const ignoredManifest = path.resolve(manifestPath);
      try {
        await fs.access(manifestPath);
        // A git-ignored manifest's contents never leave, not even its name or
        // description: it's withheld like any ignored file, and the copy is
        // named from the plugin's own key.
        if (options.withhold && isIgnored?.(ignoredManifest) === true)
          withholdFor(ignoredManifest)?.({
            relativePath: outputPath(ignoredManifest),
            reason: 'git_ignored',
          });
        else await includeSanitizedPluginManifest(manifestPath);
      } catch {
        if (descriptor.syntheticManifestName) {
          includeSyntheticPluginManifest(manifestPath);
        }
      }
    }
    await includePath(memberRoot);
  } catch (error) {
    blockers.push(
      sourceReadBlocker(error, 'A dependency source file is missing.', {}),
    );
  }
  return { entries, texts };
}

/**
 * The blocker for a dependency source that failed to read. Only a path that
 * isn't there is missing; one that is there but can't be read is its own
 * blocker, carrying just the allowlisted errno, never the error's message.
 * An error with no errno is a defect, so it is rethrown.
 */
function sourceReadBlocker(
  error: unknown,
  missingMessage: string,
  location: { subject?: string; relativePath?: string },
): PendingBlocker {
  const errno = errnoOf(error);
  if (errno === undefined) throw error;
  if (errno === 'ENOENT' || errno === 'ENOTDIR')
    return {
      code: 'MISSING_DEPENDENCY_SOURCE',
      message: missingMessage,
      ...location,
    };
  return {
    code: 'DEPENDENCY_SOURCE_UNREADABLE',
    message: 'A dependency source file could not be read.',
    ...location,
    errno,
  };
}

/** The system error code of `error`, only when it is an allowlisted errno. */
function errnoOf(error: unknown): string | undefined {
  // Not `instanceof Error`: system errors can come from another realm.
  if (typeof error !== 'object' || error === null) return undefined;
  const parsed = AppErrorErrnoSchema.safeParse(Reflect.get(error, 'code'));
  return parsed.success ? parsed.data : undefined;
}

function isPathWithinOrEqual(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function isPathStrictlyInside(parent: string, child: string): boolean {
  return (
    path.relative(parent, child) !== '' && isPathWithinOrEqual(parent, child)
  );
}

interface CollectionContext {
  blockers: PendingBlocker[];
  blobs: Map<string, Uint8Array>;
  sourceStats: CapabilityPackageAnalysisInternal['sourceStats'];
  sourceDirectories: CapabilityPackageAnalysisInternal['sourceDirectories'];
  budget: CollectionBudget;
  /** A cloud copy, which withholds an asset file a share blocks on. */
  cloudCopy: boolean;
}

interface CollectedAutomationPipelines {
  /** A pipeline is bound; its assets are reached through its dependencies. */
  resources: Array<{ resource: PipelinePackageResource; bindingKey?: string }>;
  packagedPipelines: PipelinePackagePackagedPipeline[];
  withheldFiles: PipelinePackageWithheldFile[];
}

/**
 * How a share names a child pipeline or pipeline action file the stricter
 * shared check catches (CAN-7492). One missing a file wouldn't run, so a
 * cloud copy refuses it too rather than withholding the file.
 */
function portableMemberContent(
  resource: Pick<
    CapabilityPackagePortableResourceInput,
    'kind' | 'displayName'
  >,
): NonNullable<CollectMemberFilesOptions['memberContent']> {
  return {
    owner: {
      kind:
        resource.kind === 'child_pipeline'
          ? 'child pipeline'
          : 'pipeline action',
      name: shownSecretName(resource.displayName),
    },
    withholdHits: false,
  };
}

/**
 * One declared asset directory as a `file_asset` resource, collected in
 * withhold mode. Returns nothing when the asset blocks or is absent.
 */
async function collectFileAsset(
  asset: FileAssetPortableInput,
  pipelineName: string,
  homedir: string,
  context: CollectionContext,
  withheldFiles: PipelinePackageWithheldFile[],
): Promise<PipelinePackageResource | undefined> {
  const { blockers } = context;
  const subject = `${asset.pipelineKey}/${asset.assetId}`;
  const shownAsset = shownSecretName(asset.assetId);
  const shownSource = shownSecretPath(asset.sourcePath);
  const home = path.resolve(homedir);
  const expanded = expandPipelineAssetPath(asset.sourcePath, home);
  if (expanded === undefined || !isPathStrictlyInside(home, expanded)) {
    blockers.push({
      code: 'ASSET_PATH_OUTSIDE_HOME',
      subject,
      message: `Asset "${shownAsset}" in "${pipelineName}" points at ${shownSource}. Asset folders must be inside your home folder, written as an absolute path or starting with ~.`,
    });
    return undefined;
  }
  const realHome = await fs.realpath(home).catch(() => home);
  const realExpanded = await fs.realpath(expanded).catch(() => expanded);
  for (const declaredLocalState of asset.localState) {
    const localState = expandPipelineAssetPath(declaredLocalState, home);
    if (localState === undefined) continue;
    const realLocalState = await fs
      .realpath(localState)
      .catch(() => localState);
    if (
      isPathWithinOrEqual(expanded, localState) ||
      isPathWithinOrEqual(localState, expanded) ||
      isPathWithinOrEqual(realExpanded, realLocalState) ||
      isPathWithinOrEqual(realLocalState, realExpanded)
    ) {
      blockers.push({
        code: 'ASSET_OVERLAPS_LOCAL_STATE',
        subject,
        message: `Asset "${shownAsset}" in "${pipelineName}" (${shownSource}) overlaps its local_state entry ${shownSecretPath(declaredLocalState)}. Keep shared assets and per-runner state in separate folders.`,
      });
      return undefined;
    }
  }
  let stat;
  try {
    stat = await fs.stat(expanded);
  } catch {
    stat = undefined;
  }
  if (!stat?.isDirectory()) {
    if (!stat) {
      context.sourceDirectories.push({
        path: expanded,
        entries: [],
        missing: true,
      });
    }
    if (asset.required) {
      blockers.push({
        code: 'MISSING_REQUIRED_ASSET',
        subject,
        message: `Asset "${shownAsset}" in "${pipelineName}" has no folder at ${shownSource}. Create it, or mark the asset as not required.`,
      });
    } else {
      withheldFiles.push({
        pipelineKey: asset.pipelineKey,
        assetId: asset.assetId,
        relativePath: '',
        reason: 'missing_optional_asset',
      });
    }
    return undefined;
  }
  if (!isPathStrictlyInside(realHome, realExpanded)) {
    blockers.push({
      code: 'ASSET_PATH_OUTSIDE_HOME',
      subject,
      message: `Asset "${shownAsset}" in "${pipelineName}" resolves outside your home folder. Asset folders must be inside your home folder.`,
    });
    return undefined;
  }
  const collected = await collectMemberFiles(
    {
      // The resolved root, so a symlinked asset folder is read in place and
      // anything under it that leaves it is an escape.
      sourceRoot: realExpanded,
      memberPath: '.',
      sourceVisibility: 'local',
      // Paths relative to the member root; nothing else of a skill applies.
      runtimeKind: 'standalone_skill',
      rootName: asset.assetId,
    },
    'claude',
    blockers,
    context.blobs,
    context.sourceStats,
    context.sourceDirectories,
    context.budget,
    {
      data: true,
      memberContent: {
        owner: { kind: 'asset', name: shownAsset, within: pipelineName },
        withholdHits: context.cloudCopy,
      },
      withhold: ({ relativePath, reason }) => {
        withheldFiles.push({
          pipelineKey: asset.pipelineKey,
          assetId: asset.assetId,
          relativePath,
          reason,
        });
      },
    },
  );
  return {
    id: fileAssetResourceId(asset.pipelineKey, asset.assetId),
    kind: 'file_asset',
    displayName: asset.assetId,
    sourceLabel: pipelineName,
    sourceVisibility: 'local',
    invocationKeys: [],
    dependencyResourceIds: [],
    pipelineKey: asset.pipelineKey,
    assetId: asset.assetId,
    installMode: asset.installMode,
    required: asset.required,
    trees: [
      {
        provider: 'claude',
        runtimeKind: 'pipeline_asset',
        rootName: asset.assetId,
        entries: collected.entries.sort((left, right) =>
          left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
        ),
      },
    ],
  };
}

/**
 * The pipelines an automation share carries, each as one `pipeline.yaml`
 * blob, with the asset folders they declare. Only the action pipeline and
 * pipelines the reference resolution selected are packaged; unselected
 * suggestions are listed in the summary but carry no resource.
 */
async function collectAutomationPipelines(
  input: AnalyzeCapabilityPackageInput,
  resolved: ReadonlyArray<{
    key: string;
    name: string;
    required: boolean;
    selected: boolean;
    promptSpans: PipelinePackagePackagedPipeline['promptSpans'];
  }>,
  context: CollectionContext,
): Promise<CollectedAutomationPipelines> {
  const { blockers } = context;
  const collected: CollectedAutomationPipelines = {
    resources: [],
    packagedPipelines: [],
    withheldFiles: [],
  };
  const resolvedByKey = new Map(resolved.map((entry) => [entry.key, entry]));
  const inputsByKey = new Map<string, AutomationPipelinePortableInput>();
  for (const pipeline of input.automationPipelines ?? []) {
    const existing = inputsByKey.get(pipeline.pipelineKey);
    if (existing) {
      blockers.push({
        code: 'DUPLICATE_PIPELINE_KEY',
        subject: pipeline.pipelineKey,
        message: `"${shownSecretName(existing.name)}" and "${shownSecretName(pipeline.name)}" would travel under the same key, ${shownSecretName(pipeline.pipelineKey)}. Rename one of the pipeline files.`,
      });
      continue;
    }
    inputsByKey.set(pipeline.pipelineKey, pipeline);
  }
  for (const entry of resolved) {
    if (entry.selected && !inputsByKey.has(entry.key)) {
      blockers.push({
        code: 'MISSING_DEPENDENCY_SOURCE',
        subject: entry.name,
        message: `"${shownSecretName(entry.name)}" could not be read, so it can't be included.`,
      });
    }
  }
  const homedir = input.homedir ?? os.homedir();
  const keys = Array.from(inputsByKey.keys()).sort();
  for (const key of keys) {
    const pipeline = inputsByKey.get(key);
    if (!pipeline) continue;
    const isActionPipeline = key === AUTOMATION_ACTION_PIPELINE_KEY;
    const resolution = resolvedByKey.get(key);
    // Only pipelines the automation resolves travel.
    if (!isActionPipeline && !resolution) continue;
    const name = pipeline.name.trim() || key;
    const resourceId = automationPipelineResourceId(key);
    const pipelineContentHash = hashPipelinePackageYaml(pipeline.rawContent);
    collected.packagedPipelines.push({
      key,
      resourceId,
      name,
      pipelineContentHash,
      source: pipeline.source,
      isActionPipeline,
      optional: !isActionPipeline && resolution?.required !== true,
      promptSpans: resolution?.promptSpans ?? [],
    });
    if (!isActionPipeline && resolution?.selected !== true) continue;
    const bytes = new TextEncoder().encode(pipeline.rawContent);
    if (
      !reserveCollectionFile(context.budget, blockers, {
        subject: `${key}/${AUTOMATION_PIPELINE_TREE_ENTRY_PATH}`,
        relativePath: AUTOMATION_PIPELINE_TREE_ENTRY_PATH,
        size: bytes.byteLength,
      })
    )
      continue;
    // The root YAML is read as it uploads, with the stricter shared check the
    // hosted commit also runs on these bytes (CAN-7492), so a literal token in
    // `env`, an escaped one or a URL password blocks while
    // `${{ secrets.NAME }}` does not.
    const yamlRule = findSharedMemberFileCredentialRule(bytes);
    if (yamlRule !== null) {
      // A name that looks like a secret is never shown (CAN-7476).
      const shownName = shownSecretName(name);
      const owner: PackageFileOwner = { kind: 'pipeline', name: shownName };
      blockers.push({
        code: 'SUSPECTED_SECRET',
        subject: shownName,
        relativePath: AUTOMATION_PIPELINE_TREE_ENTRY_PATH,
        message:
          yamlRule === 'unreadable'
            ? packageFileUncheckedMessage(
                owner,
                AUTOMATION_PIPELINE_TREE_ENTRY_PATH,
              )
            : packageFileSecretMessage(
                owner,
                AUTOMATION_PIPELINE_TREE_ENTRY_PATH,
                yamlRule,
              ),
      });
      continue;
    }
    context.blobs.set(pipelineContentHash, bytes);
    if (pipeline.sourcePath) {
      try {
        const stat = await fs.stat(pipeline.sourcePath);
        context.sourceStats.push({
          path: path.resolve(pipeline.sourcePath),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256: pipelineContentHash,
        });
      } catch {
        // Analyzed from content the host already read; nothing to watch.
      }
    }
    const assetResourceIds: string[] = [];
    for (const asset of input.fileAssets ?? []) {
      if (asset.pipelineKey !== key) continue;
      const resource = await collectFileAsset(
        asset,
        shownSecretName(name),
        homedir,
        context,
        collected.withheldFiles,
      );
      if (!resource) continue;
      assetResourceIds.push(resource.id);
      collected.resources.push({ resource });
    }
    collected.resources.push({
      resource: {
        id: resourceId,
        kind: 'automation_pipeline',
        displayName: name,
        sourceLabel:
          pipeline.source === 'user' ? 'Your pipelines' : 'Project pipelines',
        sourceVisibility: 'local',
        invocationKeys: [],
        dependencyResourceIds: assetResourceIds,
        pipelineKey: key,
        pipelineContentHash,
        trees: [
          {
            provider: 'claude',
            runtimeKind: 'automation_pipeline',
            rootName: key,
            entries: [
              {
                path: AUTOMATION_PIPELINE_TREE_ENTRY_PATH,
                sha256: pipelineContentHash,
                size: bytes.byteLength,
                mode: 'read',
              },
            ],
          },
        ],
      },
      bindingKey: pipeline.bindingKey,
    });
  }
  return collected;
}

/** Dismissals in first-seen order, one per kind and token. */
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

function blockerIdentity(blocker: PipelinePackageAnalysisBlocker): string {
  return [
    blocker.code,
    blocker.origin ?? '',
    blocker.subject ?? '',
    blocker.relativePath ?? '',
    blocker.subject || blocker.relativePath ? '' : blocker.message,
    blocker.dismissal ? `dismissible:${blocker.dismissal.provider}` : 'fixed',
  ].join('\0');
}

/**
 * The package analyzer. Every subject reaches it as neutral input: the content
 * the manifest is keyed to, the capabilities it requests, the prompt text it
 * executes, and the requirements its host already knows about. A pipeline is
 * translated into that input by `buildPipelineCapabilityPackageSources`.
 *
 * Unconfirmed requests and prompt sources are best effort: what they find is
 * packaged only when it adds no blocker to the analysis of the confirmed
 * input alone. Otherwise that confirmed analysis is the result, so an
 * unconfirmed provider can never block a share.
 *
 * The fallback is all or nothing: one new blocker drops every unconfirmed
 * find, including clean ones, because blockers aren't attributed to the
 * sources that reached them. It also analyzes twice, collecting member files
 * again, but only when unconfirmed input is present and blockers exist.
 */
export async function analyzeCapabilityPackage(
  original: AnalyzeCapabilityPackageInput,
): Promise<CapabilityPackageAnalysisInternal> {
  const input = agentCodexRequestsBesideClaudeCopy(original);
  const promptSources = input.promptSources ?? [];
  const hasUnconfirmed =
    input.requests.some((request) => request.unconfirmed) ||
    promptSources.some((source) => source.unconfirmed) ||
    (input.definitionResources ?? []).some(
      (definition) =>
        (definition.requestKeys ?? []).some((request) => request.unconfirmed) ||
        (definition.promptTexts ?? []).some((text) => text.unconfirmed),
    );
  const withUnconfirmed = await analyzeCapabilityPackageOnce(input);
  if (!hasUnconfirmed || withUnconfirmed.summary.blockers.length === 0) {
    return withUnconfirmed;
  }
  const confirmed = await analyzeCapabilityPackageOnce({
    ...input,
    requests: input.requests.filter((request) => !request.unconfirmed),
    promptSources: promptSources.filter((source) => !source.unconfirmed),
    ...(input.definitionResources
      ? {
          definitionResources: input.definitionResources.map((definition) => ({
            ...definition,
            requestKeys: (definition.requestKeys ?? []).filter(
              (request) => !request.unconfirmed,
            ),
            promptTexts: (definition.promptTexts ?? []).filter(
              (text) => !text.unconfirmed,
            ),
          })),
        }
      : {}),
  });
  const confirmedBlockers = new Set(
    confirmed.summary.blockers.map(blockerIdentity),
  );
  return withUnconfirmed.summary.blockers.every((blocker) =>
    confirmedBlockers.has(blockerIdentity(blocker)),
  )
    ? withUnconfirmed
    : confirmed;
}

async function analyzeCapabilityPackageOnce(
  input: AnalyzeCapabilityPackageInput,
): Promise<CapabilityPackageAnalysisInternal> {
  const promptSources = input.promptSources ?? [];
  const blockers: PendingBlocker[] = [];
  const suppressedInvocations = new Map<
    string,
    {
      provider: 'claude' | 'codex';
      token: string;
      /** The token appeared in a prompt source, not only via a dependency. */
      direct: boolean;
      occurrences: Array<{ jobId: string; stepId: string }>;
      resourceKeys: Set<string>;
    }
  >();
  const bindings = new Map<string, Set<string>>();
  const optionalBindings = new Map<string, Set<string>>();
  const selected = new Map<string, ResolvedInvocable>();
  const matchedRequestIds = new Set<string>();
  for (const request of input.requests) {
    const requestId = `${request.provider}\0${request.key}`;
    const candidateIds = new Set(
      input.capabilityInventoryEntryIdsByKey?.[request.key] ?? [],
    );
    const candidates = input.invocableInventory.entries.filter(
      (entry) =>
        candidateIds.has(entry.id) && entry.provider === request.provider,
    );
    for (const entry of candidates) {
      matchedRequestIds.add(requestId);
      const resolved: ResolvedInvocable = { origin: 'inventory', entry };
      const key = logicalEntryKey(resolved);
      selected.set(key, resolved);
      const targetBindings = request.required ? bindings : optionalBindings;
      const ids = targetBindings.get(request.bindingKey) ?? new Set<string>();
      ids.add(key);
      targetBindings.set(request.bindingKey, ids);
    }
  }
  const requiredRequests = new Map(
    input.requests
      .filter((request) => request.required && !request.unconfirmed)
      .map((request) => [`${request.provider}\0${request.key}`, request]),
  );
  const pipelineReferenceCollector =
    input.pipelineInventory !== undefined ||
    input.pipelineRequests !== undefined ||
    input.automationPipelines !== undefined
      ? createAutomationPipelineReferenceCollector({
          inventory: input.pipelineInventory ?? [],
          requests: input.pipelineRequests,
          selections: input.pipelineSelections,
          dismissedReferences: input.dismissedReferences,
        })
      : undefined;
  for (const [requestId, request] of Array.from(requiredRequests)) {
    if (!matchedRequestIds.has(requestId)) {
      blockers.push({
        code: 'MISSING_DEPENDENCY_SOURCE',
        message: `Required ${request.provider} structured dependency ${request.key} could not be resolved.`,
        subject: request.key,
      });
    }
  }
  for (const promptSource of promptSources) {
    const location = promptSourceLocation(promptSource);
    const bindingKey = promptSourceBindingKey(promptSource);
    if (promptSource.pipelineReferences) {
      pipelineReferenceCollector?.addPromptText(promptSource.text, location);
    }
    for (const token of extractInvocationTokens(promptSource.text)) {
      const invocation = token.value;
      const provider = invocation.startsWith('$')
        ? 'codex'
        : promptSource.provider;
      const decision = classifyInvocation(
        input,
        token,
        provider,
        'prompt',
        !promptSource.unconfirmed,
      );
      if (decision.kind === 'ignored') {
        if (decision.dismissed) {
          const dismissalKey = invocationDismissalKey(provider, invocation);
          const dismissed = suppressedInvocations.get(dismissalKey) ?? {
            provider,
            token: invocation,
            direct: false,
            occurrences: [],
            resourceKeys: new Set<string>(),
          };
          // A step-less subject contributes no location, but the token was
          // still dismissed here rather than reached transitively, so the note
          // must stay attributed as direct.
          dismissed.direct = true;
          if (location) dismissed.occurrences.push(location);
          suppressedInvocations.set(dismissalKey, dismissed);
        }
        continue;
      }
      if (decision.kind === 'unresolved') {
        const secretRule = labelSecretRule(invocation, sharedTextLabelCheck);
        blockers.push({
          code: 'UNRESOLVED_INVOCATION',
          message:
            secretRule === null
              ? `Required invocation ${invocation} could not be resolved.`
              : `A required invocation that looks like a secret (${sharedSkillSecretRuleLabel(secretRule)}) could not be resolved.`,
          subject: secretRule === null ? invocation : REDACTED_INVOCATION,
          origin: 'direct',
          provider,
          ...location,
          ...(decision.dismissible
            ? { dismissal: { provider, token: invocation } }
            : {}),
        });
        continue;
      }
      if (decision.kind === 'ambiguous') {
        blockers.push({
          code: 'AMBIGUOUS_INVOCATION',
          message: `Required invocation ${invocation} is ambiguous.`,
          subject: invocation,
          origin: 'direct',
          provider,
          ...location,
        });
        continue;
      }
      const key = logicalEntryKey(decision.target);
      selected.set(key, decision.target);
      const ids = bindings.get(bindingKey) ?? new Set<string>();
      ids.add(key);
      bindings.set(bindingKey, ids);
    }
  }
  // Portable definitions. Each document is validated before anything it
  // needs is resolved, so an invalid definition contributes no dependency.
  // Inputs are processed in resource-id order, which keeps blocker order and
  // resource selection independent of caller ordering.
  const definitions: Array<{
    input: CapabilityPackageDefinitionResourceInput;
    id: string;
    references: string[];
    directKeys: Set<string>;
  }> = [];
  const definitionIds = new Set<string>();
  for (const definition of [...(input.definitionResources ?? [])]
    .map((candidate) => ({
      candidate,
      id: capabilityPackageDefinitionResourceId(
        candidate.kind,
        candidate.identity,
      ),
    }))
    .sort((left, right) => compareCodeUnits(left.id, right.id))) {
    const { candidate, id } = definition;
    // A definition's name and identity travel in the package, so one that
    // looks like a secret blocks before anything else reads it (CAN-7476).
    const nameRule =
      labelSecretRule(candidate.displayName, sharedTextLabelCheck) ??
      labelSecretRule(candidate.identity, sharedTextLabelCheck) ??
      (candidate.sourceLabel === undefined
        ? null
        : labelSecretRule(candidate.sourceLabel, sharedTextLabelCheck));
    if (nameRule !== null) {
      blockers.push({
        code: 'SUSPECTED_SECRET',
        message: `${DEFINITION_KIND_LABEL[candidate.kind]} has a name that looks like it contains a secret (${sharedSkillSecretRuleLabel(nameRule)}). Rename it, then share again.`,
        subject: REDACTED_NAME,
      });
      continue;
    }
    // Never reached with a secret-shaped name above; kept so no blocker
    // below can show one (CAN-7476).
    const shownName = shownSecretName(candidate.displayName);
    const shownIdentity = shownSecretName(candidate.identity);
    if (definitionIds.has(id)) {
      blockers.push({
        code: 'INVALID_PACKAGE',
        message: `${shownName} is listed more than once.`,
        subject: shownIdentity,
      });
      continue;
    }
    definitionIds.add(id);
    // Shared, so a real value in placeholder brackets is refused (CAN-7226).
    const parsed = parseSharedContainerDefinitionDocument(candidate.document, {
      placeholderContents: 'checked',
    });
    const credentialError = parsed.ok
      ? undefined
      : parsed.errors.find(
          (error) => sharedContainerCredentialErrorField(error) !== null,
        );
    if (credentialError !== undefined) {
      blockers.push({
        code: 'SUSPECTED_SECRET',
        message:
          `${shownName} may contain a credential in ${sharedContainerCredentialErrorField(credentialError) ?? 'a field'}. ${sharedContainerCredentialErrorNextStep(credentialError) ?? ''}`.trimEnd(),
        subject: shownIdentity,
      });
      continue;
    }
    if (!parsed.ok || parsed.value.kind !== candidate.kind) {
      blockers.push({
        code: 'INVALID_PACKAGE',
        message: `${shownName} is not a valid portable definition${
          parsed.ok ? '.' : `: ${parsed.errors.join('; ')}`
        }`,
        subject: shownIdentity,
      });
      continue;
    }
    const directKeys = new Set<string>();
    for (const request of candidate.requestKeys ?? []) {
      const candidates = definitionRequestCandidates(input, request);
      if (candidates.length === 0) {
        if (request.required && !request.unconfirmed)
          blockers.push({
            code: 'MISSING_DEPENDENCY_SOURCE',
            message: `Required ${request.provider} dependency ${request.key} of ${shownName} could not be resolved.`,
            subject: request.key,
          });
        continue;
      }
      for (const entry of candidates) {
        const resolved: ResolvedInvocable = { origin: 'inventory', entry };
        const key = logicalEntryKey(resolved);
        selected.set(key, resolved);
        directKeys.add(key);
      }
    }
    for (const promptText of candidate.promptTexts ?? []) {
      for (const token of extractInvocationTokens(promptText.text)) {
        const invocation = token.value;
        const provider = invocation.startsWith('$')
          ? 'codex'
          : promptText.provider;
        const decision = classifyInvocation(
          input,
          token,
          provider,
          'prompt',
          !promptText.unconfirmed,
        );
        if (decision.kind === 'ignored') {
          if (decision.dismissed) {
            const dismissalKey = invocationDismissalKey(provider, invocation);
            const dismissed = suppressedInvocations.get(dismissalKey) ?? {
              provider,
              token: invocation,
              direct: false,
              occurrences: [],
              resourceKeys: new Set<string>(),
            };
            dismissed.direct = true;
            suppressedInvocations.set(dismissalKey, dismissed);
          }
          continue;
        }
        if (decision.kind === 'unresolved') {
          const secretRule = labelSecretRule(invocation, sharedTextLabelCheck);
          blockers.push({
            code: 'UNRESOLVED_INVOCATION',
            message:
              secretRule === null
                ? `Required invocation ${invocation} in ${shownName} could not be resolved.`
                : `A required invocation in ${shownName} that looks like a secret (${sharedSkillSecretRuleLabel(secretRule)}) could not be resolved.`,
            subject: secretRule === null ? invocation : REDACTED_INVOCATION,
            origin: 'direct',
            provider,
            ...(decision.dismissible
              ? { dismissal: { provider, token: invocation } }
              : {}),
          });
          continue;
        }
        if (decision.kind === 'ambiguous') {
          blockers.push({
            code: 'AMBIGUOUS_INVOCATION',
            message: `Required invocation ${invocation} in ${shownName} is ambiguous.`,
            subject: invocation,
            origin: 'direct',
            provider,
          });
          continue;
        }
        const key = logicalEntryKey(decision.target);
        selected.set(key, decision.target);
        directKeys.add(key);
      }
    }
    definitions.push({
      input: candidate,
      id,
      references: parsed.value.references,
      directKeys,
    });
  }
  const blobs = new Map<string, Uint8Array>();
  // Keyed by root and path: two members, or both providers, can reach one file.
  const withheldMemberFiles = new Map<
    string,
    CapabilityPackageWithheldMemberFile
  >();
  /** A packaged member git could not check: the summary says so. */
  let gitIgnoreUnchecked = false;
  /** The first refusal a cloud copy's shared check made, for the publish. */
  let secretRefusal: string | undefined;
  const sourceStats: CapabilityPackageAnalysisInternal['sourceStats'] = [];
  const sourceDirectories: CapabilityPackageAnalysisInternal['sourceDirectories'] =
    [];
  const collectionBudget: CollectionBudget = {
    files: 0,
    bytes: 0,
    exhausted: false,
  };
  const portableResources: Array<{
    input: CapabilityPackagePortableResourceInput;
    id: string;
    files: PipelinePackageFileEntry[];
  }> = [];
  for (const resource of input.portableResources ?? []) {
    const collected = await collectMemberFiles(
      resource.descriptor,
      'claude',
      blockers,
      blobs,
      sourceStats,
      sourceDirectories,
      collectionBudget,
      { memberContent: portableMemberContent(resource) },
    );
    portableResources.push({
      input: resource,
      // Keyed by the authored ref, so a literal child keeps the id it had
      // before evaluated keys existed.
      id: createHash('sha256')
        .update(
          `${resource.kind}\0${resource.invocationKeys[0] ?? ''}\0${resource.bindingKey}${
            resource.idScope === undefined ? '' : `\0${resource.idScope}`
          }`,
        )
        .digest('hex')
        .slice(0, 24),
      files: collected.entries,
    });
  }
  const pipelineReferences = pipelineReferenceCollector?.finish();
  blockers.push(...(pipelineReferences?.blockers ?? []));
  const automationPipelines = pipelineReferenceCollector
    ? await collectAutomationPipelines(
        input,
        pipelineReferences?.pipelines ?? [],
        {
          blockers,
          blobs,
          sourceStats,
          sourceDirectories,
          budget: collectionBudget,
          cloudCopy: input.cloudCopy !== undefined,
        },
      )
    : undefined;
  // Child pipelines and actions a definition carries. Their ids include the
  // owning definition's id: two definitions can name the same relative child
  // path while meaning different files.
  const portableIdsByDefinitionId = new Map<string, string[]>();
  for (const definition of definitions) {
    const ids: string[] = [];
    for (const resource of definition.input.portableResources ?? []) {
      const id = createHash('sha256')
        .update(
          `${resource.kind}\0${resource.invocationKeys[0] ?? ''}\0${definition.input.bindingKey}\0${definition.id}`,
        )
        .digest('hex')
        .slice(0, 24);
      if (ids.includes(id)) continue;
      ids.push(id);
      const collected = await collectMemberFiles(
        resource.descriptor,
        'claude',
        blockers,
        blobs,
        sourceStats,
        sourceDirectories,
        collectionBudget,
        { memberContent: portableMemberContent(resource) },
      );
      portableResources.push({
        input: { ...resource, bindingKey: definition.input.bindingKey },
        id,
        files: collected.entries,
      });
    }
    portableIdsByDefinitionId.set(definition.id, ids);
  }
  for (const directoryPath of input.repoLocalInvocables?.scannedDirectories ??
    []) {
    try {
      const children = await fs.readdir(directoryPath, { withFileTypes: true });
      sourceDirectories.push({
        path: directoryPath,
        entries: children
          .map((child) =>
            [
              child.name,
              child.isDirectory()
                ? 'directory'
                : child.isFile()
                  ? 'file'
                  : child.isSymbolicLink()
                    ? 'symlink'
                    : 'other',
            ].join('\0'),
          )
          .sort(),
      });
    } catch {
      sourceDirectories.push({
        path: directoryPath,
        entries: [],
        missing: true,
      });
    }
  }
  const discoveredText: string[] = [];
  const collectedByKey = new Map<
    string,
    { target: ResolvedInvocable; files: PipelinePackageFileEntry[] }
  >();
  const dependencyKeys = new Map<string, Set<string>>();
  const pending = Array.from(selected.keys());
  for (let pendingIndex = 0; pendingIndex < pending.length; pendingIndex += 1) {
    const key = pending[pendingIndex];
    if (!key || collectedByKey.has(key)) continue;
    const target = selected.get(key);
    if (!target) continue;
    const { entry } = target;
    const descriptor = sourceDescriptor(input, target);
    if (!descriptor) {
      blockers.push({
        code: 'MISSING_DEPENDENCY_SOURCE',
        message: `The source for ${shownSecretName(entry.displayName)} is unavailable.`,
        subject: entry.invocationKey,
      });
      continue;
    }
    const provider = resolvedProvider(target);
    const cloudCopy = input.cloudCopy;
    const gitAnswer =
      cloudCopy === undefined || descriptor.sourceVisibility === 'builtin'
        ? undefined
        : await cloudCopy.gitIgnored(descriptor);
    // Unchecked whenever git couldn't answer for the member's own folder,
    // even though nested repositories it couldn't answer for are withheld.
    if (gitAnswer === null || gitAnswer?.checked === false)
      gitIgnoreUnchecked = true;
    const isIgnored = gitAnswer?.isIgnored;
    // A share and a cloud copy both read members with the shared check
    // (CAN-7476). Only a cloud copy withholds; a share blocks instead.
    const sharedProfile = {
      refuse: (message: string): void => {
        secretRefusal ??= message;
      },
    };
    const memberBlockers: PendingBlocker[] = [];
    const collected =
      descriptor.sourceVisibility === 'builtin'
        ? { entries: [], texts: [] }
        : await collectMemberFiles(
            descriptor,
            provider,
            memberBlockers,
            blobs,
            sourceStats,
            sourceDirectories,
            collectionBudget,
            cloudCopy === undefined
              ? { sharedProfile }
              : {
                  withhold: ({ relativePath, reason }): void => {
                    withheldMemberFiles.set(
                      `${descriptor.rootName}\0${relativePath}`,
                      { rootName: descriptor.rootName, relativePath, reason },
                    );
                  },
                  ...(isIgnored === undefined ? {} : { isIgnored }),
                  sharedProfile,
                },
          );
    // A member path that looks like a secret never reaches a blocker, which
    // a share's dialog and Remote Control show (CAN-7476).
    blockers.push(...memberBlockers.map(withSecretPathsRedacted));
    discoveredText.push(...collected.texts);
    collectedByKey.set(key, { target, files: collected.entries });
    const dependencies = dependencyKeys.get(key) ?? new Set<string>();
    dependencyKeys.set(key, dependencies);
    const transitiveInvocations = new Map<
      string,
      {
        token: InvocationTokenContext;
        requiresResolution: boolean;
        origin: 'body' | 'frontmatter';
      }
    >();
    for (const text of collected.texts) {
      for (const token of extractInvocationTokens(text)) {
        const invocation = token.value;
        // Unqualified body tokens are indistinguishable from shell variables and
        // path fragments. Follow them when inventory proves they are invocations;
        // only unresolved, explicitly qualified references are blockers.
        const requiresResolution = invocation.includes(':');
        const previous = transitiveInvocations.get(invocation);
        transitiveInvocations.set(invocation, {
          token:
            previous && !isPathShapedInvocationToken(previous.token)
              ? previous.token
              : token,
          requiresResolution:
            (previous?.requiresResolution ?? false) || requiresResolution,
          origin: previous?.origin ?? 'body',
        });
      }
      for (const invocation of frontmatterInvocationStrings(
        text,
        provider,
        target.origin === 'inventory' &&
          target.entry.enableRef.kind === 'plugin'
          ? target.entry.enableRef.pluginName
          : undefined,
      )) {
        // Frontmatter declarations are structured invocation references, so a
        // missing inventory match must remain visible even when unqualified.
        transitiveInvocations.set(invocation, {
          token: { value: invocation, before: '', after: '' },
          requiresResolution: true,
          origin: 'frontmatter',
        });
      }
    }
    for (const [invocation, reference] of Array.from(
      transitiveInvocations.entries(),
    )) {
      const provider = invocation.startsWith('$')
        ? 'codex'
        : resolvedProvider(target);
      const decision = classifyInvocation(
        input,
        reference.token,
        provider,
        reference.origin,
        reference.requiresResolution,
      );
      if (decision.kind === 'ignored') {
        if (decision.dismissed) {
          const dismissalKey = invocationDismissalKey(provider, invocation);
          const dismissed = suppressedInvocations.get(dismissalKey) ?? {
            provider,
            token: invocation,
            direct: false,
            occurrences: [] as Array<{ jobId: string; stepId: string }>,
            resourceKeys: new Set<string>(),
          };
          dismissed.resourceKeys.add(key);
          suppressedInvocations.set(dismissalKey, dismissed);
        }
        continue;
      }
      if (decision.kind === 'unresolved') {
        const secretRule = labelSecretRule(invocation, sharedTextLabelCheck);
        blockers.push({
          code: 'UNRESOLVED_INVOCATION',
          message:
            secretRule === null
              ? `Transitive invocation ${invocation} could not be resolved.`
              : `A transitive invocation that looks like a secret (${sharedSkillSecretRuleLabel(secretRule)}) could not be resolved.`,
          subject: secretRule === null ? invocation : REDACTED_INVOCATION,
          origin: 'transitive',
          provider,
          occurrenceResourceKeys: [key],
          ...(decision.dismissible
            ? { dismissal: { provider, token: invocation } }
            : {}),
        });
        continue;
      }
      if (decision.kind === 'ambiguous') {
        blockers.push({
          code: 'AMBIGUOUS_INVOCATION',
          message: `Transitive invocation ${invocation} is ambiguous.`,
          subject: invocation,
          origin: 'transitive',
          provider,
          occurrenceResourceKeys: [key],
        });
        continue;
      }
      const dependencyKey = logicalEntryKey(decision.target);
      dependencies.add(dependencyKey);
      if (!selected.has(dependencyKey)) {
        selected.set(dependencyKey, decision.target);
        pending.push(dependencyKey);
      }
    }
  }
  const occurrencesByResourceKey = new Map<
    string,
    Map<string, { jobId: string; stepId: string }>
  >();
  for (const targetBindings of [bindings, optionalBindings]) {
    for (const [stepKey, rootKeys] of Array.from(targetBindings.entries())) {
      const [jobId, stepId] = stepKey.split('\0');
      if (!jobId || !stepId) continue;
      const closure = new Set<string>(rootKeys);
      const pendingDependencies: string[] = Array.from(rootKeys);
      while (pendingDependencies.length > 0) {
        const resourceKey = pendingDependencies.pop();
        if (!resourceKey) continue;
        for (const dependencyKey of Array.from(
          dependencyKeys.get(resourceKey) ?? [],
        )) {
          if (closure.has(dependencyKey)) continue;
          closure.add(dependencyKey);
          pendingDependencies.push(dependencyKey);
        }
      }
      for (const resourceKey of Array.from(closure)) {
        const occurrences =
          occurrencesByResourceKey.get(resourceKey) ??
          new Map<string, { jobId: string; stepId: string }>();
        occurrences.set(stepKey, { jobId, stepId });
        occurrencesByResourceKey.set(resourceKey, occurrences);
      }
    }
  }
  const occurrencesForResourceKey = (
    resourceKey: string,
  ): Array<{ jobId: string; stepId: string }> =>
    Array.from(occurrencesByResourceKey.get(resourceKey)?.values() ?? []);
  const resourceIdByKey = new Map(
    Array.from(collectedByKey.keys()).map((key) => [
      key,
      createHash('sha256').update(key).digest('hex').slice(0, 24),
    ]),
  );
  const resources: PipelinePackageResource[] = [];
  for (const [key, collected] of Array.from(collectedByKey.entries())) {
    const { entry } = collected.target;
    // A Cursor chat's inherited home-folder row has no package source: it is
    // the user's own file, not a Canopy resource a pipeline can carry.
    if (entry.kind === 'inherited_skill' || entry.kind === 'inherited_command')
      continue;
    const descriptor = sourceDescriptor(input, collected.target);
    const id = resourceIdByKey.get(key);
    if (!descriptor || !id) continue;
    resources.push({
      id,
      ...('enableRef' in entry &&
      (entry.enableRef.kind === 'plugin' || entry.enableRef.kind === 'skill')
        ? { installedItemRef: entry.enableRef }
        : {}),
      kind: entry.kind === 'skill' ? 'standalone_skill' : entry.kind,
      displayName: entry.displayName,
      sourceLabel: entry.sourceLabel ?? descriptor.rootName,
      sourceVisibility: descriptor.sourceVisibility,
      invocationKeys: [entry.invocationKey],
      dependencyResourceIds: Array.from(dependencyKeys.get(key) ?? [])
        .filter((dependencyKey) => collectedByKey.has(dependencyKey))
        .map((dependencyKey) => resourceIdByKey.get(dependencyKey))
        .filter((dependencyId): dependencyId is string =>
          Boolean(dependencyId),
        ),
      trees:
        descriptor.sourceVisibility === 'builtin'
          ? []
          : [
              {
                provider: resolvedProvider(collected.target),
                runtimeKind: descriptor.runtimeKind,
                rootName: descriptor.rootName,
                entries: collected.files,
              },
            ],
    });
  }
  for (const portable of portableResources) {
    const { descriptor } = portable.input;
    resources.push({
      id: portable.id,
      kind: portable.input.kind,
      displayName: portable.input.displayName,
      sourceLabel: descriptor.rootName,
      sourceVisibility: descriptor.sourceVisibility,
      invocationKeys: Array.from(new Set(portable.input.invocationKeys)),
      dependencyResourceIds: [],
      trees: [
        {
          provider: 'claude',
          runtimeKind: descriptor.runtimeKind,
          rootName: descriptor.rootName,
          entries: portable.files,
        },
      ],
    });
  }
  // Definition resources, after every other resource so their files reserve
  // budget only once skills and portable files have.
  const emittedResourceIds = new Set(resources.map((resource) => resource.id));
  const emittedDefinitions = definitions.filter((definition) => {
    const size = definition.input.document.byteLength;
    if (
      !reserveCollectionFile(collectionBudget, blockers, {
        subject: `${definition.input.displayName}/${SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH}`,
        relativePath: SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH,
        size,
      })
    )
      return false;
    emittedResourceIds.add(definition.id);
    return true;
  });
  const definitionsByIdentity = new Map<string, string[]>();
  for (const definition of emittedDefinitions) {
    const ids = definitionsByIdentity.get(definition.input.identity) ?? [];
    ids.push(definition.id);
    definitionsByIdentity.set(definition.input.identity, ids);
  }
  const definitionDependencies = new Map<string, Set<string>>();
  for (const definition of emittedDefinitions) {
    const dependencies = new Set<string>();
    for (const identity of definition.input.dependsOnIdentities ?? []) {
      const matches = (definitionsByIdentity.get(identity) ?? []).filter(
        (id) => id !== definition.id,
      );
      if (matches.length === 1 && matches[0]) {
        dependencies.add(matches[0]);
        continue;
      }
      blockers.push(
        matches.length === 0
          ? {
              code: 'MISSING_DEPENDENCY_SOURCE',
              message: `${definition.input.displayName} depends on a definition that is not packaged.`,
              subject: identity,
            }
          : {
              code: 'INVALID_PACKAGE',
              message: `${definition.input.displayName} depends on an ambiguous definition.`,
              subject: identity,
            },
      );
    }
    definitionDependencies.set(definition.id, dependencies);
  }
  const directKeysByDefinitionId = new Map(
    emittedDefinitions.map((definition) => [
      definition.id,
      definition.directKeys,
    ]),
  );
  const definitionClosure = (definitionId: string): string[] => {
    const closure = new Set<string>();
    const visitedDefinitions = new Set<string>([definitionId]);
    const pendingDefinitions = [definitionId];
    const capabilityKeys = new Set<string>();
    while (pendingDefinitions.length > 0) {
      const current = pendingDefinitions.pop();
      if (current === undefined) continue;
      for (const key of Array.from(
        directKeysByDefinitionId.get(current) ?? [],
      )) {
        capabilityKeys.add(key);
      }
      for (const dependency of Array.from(
        definitionDependencies.get(current) ?? [],
      )) {
        if (dependency !== definitionId) closure.add(dependency);
        if (visitedDefinitions.has(dependency)) continue;
        visitedDefinitions.add(dependency);
        pendingDefinitions.push(dependency);
      }
    }
    for (const portableId of portableIdsByDefinitionId.get(definitionId) ?? [])
      closure.add(portableId);
    for (const dependency of Array.from(visitedDefinitions)) {
      if (dependency === definitionId) continue;
      for (const portableId of portableIdsByDefinitionId.get(dependency) ?? [])
        closure.add(portableId);
    }
    const pendingKeys = Array.from(capabilityKeys);
    while (pendingKeys.length > 0) {
      const key = pendingKeys.pop();
      if (key === undefined) continue;
      for (const dependencyKey of Array.from(dependencyKeys.get(key) ?? [])) {
        if (capabilityKeys.has(dependencyKey)) continue;
        capabilityKeys.add(dependencyKey);
        pendingKeys.push(dependencyKey);
      }
    }
    for (const key of Array.from(capabilityKeys)) {
      const resourceId = resourceIdByKey.get(key);
      if (
        resourceId !== undefined &&
        collectedByKey.has(key) &&
        emittedResourceIds.has(resourceId)
      )
        closure.add(resourceId);
    }
    return Array.from(closure).sort(compareCodeUnits);
  };
  const definitionClosures = new Map<string, string[]>();
  for (const definition of emittedDefinitions) {
    const closure = definitionClosure(definition.id);
    definitionClosures.set(definition.id, closure);
    for (const reference of definition.references) {
      if (!closure.includes(reference))
        blockers.push({
          code: 'INVALID_PACKAGE',
          message: `${definition.input.displayName} references a resource that is not one of its packaged dependencies.`,
          subject: reference,
        });
    }
    const sha256 = createHash('sha256')
      .update(definition.input.document)
      .digest('hex');
    blobs.set(sha256, definition.input.document);
    resources.push({
      id: definition.id,
      kind: definition.input.kind,
      displayName: definition.input.displayName,
      sourceLabel: definition.input.sourceLabel ?? definition.input.displayName,
      sourceVisibility: definition.input.sourceVisibility ?? 'local',
      invocationKeys: [],
      dependencyResourceIds: closure,
      trees: [
        {
          provider: 'claude',
          runtimeKind: 'standalone_skill',
          rootName: definition.id,
          entries: [
            {
              path: SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH,
              sha256,
              size: definition.input.document.byteLength,
              mode: 'read',
            },
          ],
        },
      ],
    });
  }
  if (definitions.length > 0)
    resources.sort((left, right) => compareCodeUnits(left.id, right.id));
  const environmentRequirements: PipelinePackageEnvironmentRequirement[] = [];
  for (const requirement of input.environmentRequirements ?? []) {
    if (
      environmentRequirements.some((existing) => existing.id === requirement.id)
    )
      continue;
    environmentRequirements.push({
      ...requirement,
      affectedSteps: requirement.affectedSteps.map((step) => ({ ...step })),
    });
  }
  if (
    discoveredText.some((text) => /(?:^|\s)gh(?:\s|$)/m.test(text)) &&
    !environmentRequirements.some(
      (requirement) =>
        requirement.kind === 'connector' && requirement.id === 'github',
    )
  ) {
    environmentRequirements.push({
      id: 'github',
      kind: 'connector',
      displayName: 'GitHub authentication',
      required: true,
      // The subject binding key deliberately has no job id, so a step-less
      // share lists the requirement with no location rather than a bogus one.
      affectedSteps: Array.from(bindings.keys()).flatMap((stepKey) => {
        const [jobId, stepId] = stepKey.split('\0');
        return jobId && stepId ? [{ jobId, stepId }] : [];
      }),
      setupHint: 'Connect GitHub in Settings.',
    });
  }
  // A token that looks like a secret can't be dismissed, and is never
  // emitted as a publisher note or a dismissal either (CAN-7476).
  const dismissedInvocationValues = Array.from(
    suppressedInvocations.values(),
  ).filter(
    ({ token }) => labelSecretRule(token, sharedTextLabelCheck) === null,
  );
  const publisherNotesWithSources = dismissedInvocationValues.map(
    (dismissed) => {
      const note: PipelinePackagePublisherNote = {
        id: `not-a-command-${createHash('sha256')
          .update(`${dismissed.provider}\0${dismissed.token}`)
          .digest('hex')
          .slice(0, 20)}`,
        kind: 'not_a_command',
        label: dismissed.token,
        affectedSteps: Array.from(
          new Map(
            [
              ...dismissed.occurrences,
              ...Array.from(dismissed.resourceKeys).flatMap(
                occurrencesForResourceKey,
              ),
            ].map((occurrence) => [
              `${occurrence.jobId}\0${occurrence.stepId}`,
              occurrence,
            ]),
          ).values(),
        ),
      };
      return { dismissed, note };
    },
  );
  const publisherNotes = publisherNotesWithSources.map(({ note }) => note);
  const publisherNoteSources = Object.fromEntries(
    publisherNotesWithSources.map(({ dismissed, note }) => {
      return [
        note.id,
        {
          direct: dismissed.direct,
          resourceIds: Array.from(dismissed.resourceKeys)
            .map((key) => resourceIdByKey.get(key))
            .filter((id): id is string => id !== undefined),
        },
      ];
    }),
  );
  const manifestBindings = new Map<string, Set<string>>();
  for (const [bindingKey, keys] of Array.from(bindings.entries())) {
    const closure = new Set(keys);
    const pendingDependencies = Array.from(keys);
    while (pendingDependencies.length > 0) {
      const key = pendingDependencies.pop();
      if (!key) continue;
      for (const dependencyKey of Array.from(dependencyKeys.get(key) ?? [])) {
        if (closure.has(dependencyKey)) continue;
        closure.add(dependencyKey);
        pendingDependencies.push(dependencyKey);
      }
    }
    manifestBindings.set(
      bindingKey,
      new Set(
        Array.from(closure)
          .filter((key) => collectedByKey.has(key))
          .map((key) => resourceIdByKey.get(key))
          .filter((id): id is string => Boolean(id)),
      ),
    );
  }
  for (const portable of portableResources) {
    const ids = manifestBindings.get(portable.input.bindingKey) ?? new Set();
    ids.add(portable.id);
    manifestBindings.set(portable.input.bindingKey, ids);
  }
  for (const { resource, bindingKey } of automationPipelines?.resources ?? []) {
    resources.push(resource);
    if (bindingKey === undefined) continue;
    const ids = manifestBindings.get(bindingKey) ?? new Set<string>();
    ids.add(resource.id);
    manifestBindings.set(bindingKey, ids);
  }
  for (const definition of emittedDefinitions) {
    const ids = manifestBindings.get(definition.input.bindingKey) ?? new Set();
    ids.add(definition.id);
    for (const dependencyId of definitionClosures.get(definition.id) ?? [])
      ids.add(dependencyId);
    manifestBindings.set(definition.input.bindingKey, ids);
  }
  const manifest: PipelinePackageManifestV1 = {
    version: 1,
    pipelineContentHash: hashPipelinePackageYaml(input.rawContent),
    resources,
    bindings: Array.from(manifestBindings.entries()).map(
      ([bindingKey, resourceIds]) =>
        capabilityPackageBindingFromKey(
          bindingKey,
          definitions.length > 0
            ? Array.from(resourceIds).sort(compareCodeUnits)
            : Array.from(resourceIds),
        ),
    ),
    environmentRequirements,
    ...(publisherNotes.length > 0 ? { publisherNotes } : {}),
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
  const validation = validatePipelinePackageManifest(manifest);
  if (!validation.ok)
    blockers.push(
      ...validation.errors.map((message) => ({
        code: 'INVALID_PACKAGE' as const,
        message,
      })),
    );
  blockers.push(
    ...(input.hostBlockers ?? []).map((blocker) => ({
      ...blocker,
      occurrences: blocker.occurrences.map((step) => ({ ...step })),
    })),
  );
  const expiresAt = new Date(Date.now() + ANALYSIS_TTL_MS).toISOString();
  const dismissedReferences = uniqueReferenceDismissals([
    ...(input.dismissedReferences ?? []).filter(
      (dismissal) => dismissal.kind !== 'pipeline_reference',
    ),
    ...(pipelineReferences?.dismissedReferences ?? []),
  ]).map((reference) => ({ ...reference }));
  const withheldMemberList = [...withheldMemberFiles.values()];
  const nameBlockers = blockSecretShapedNames(
    manifest,
    {
      ...(automationPipelines ?? {}),
      withheldMemberFiles: withheldMemberList,
      dismissedReferences,
    },
    blockers.flatMap((blocker) => [
      blocker,
      ...(blocker.occurrences ?? []),
      ...(blocker.occurrenceResourceKeys ?? []).flatMap(
        occurrencesForResourceKey,
      ),
    ]),
  );
  blockers.push(...nameBlockers);
  if (nameBlockers[0] !== undefined) secretRefusal ??= nameBlockers[0].message;
  const finalizedBlockers = finalizeBlockers(
    blockers.map(withSecretPathsRedacted),
    occurrencesForResourceKey,
  );
  // A blocker's location names a job and step, which come from the
  // pipeline's keys; the final check blocked on any that looks like a secret.
  const hideSteps = (located: { jobId?: string; stepId?: string }): void => {
    for (const field of ['jobId', 'stepId'] as const) {
      const value = located[field];
      if (value !== undefined)
        located[field] = displayableLabel(
          value,
          REDACTED_NAME,
          sharedTextLabelCheck,
        );
    }
  };
  for (const blocker of finalizedBlockers) {
    hideSteps(blocker);
    blocker.occurrences = blocker.occurrences.map((step) => {
      const shown = { ...step };
      hideSteps(shown);
      return shown;
    });
  }
  return {
    summary: {
      analysisId: randomUUID(),
      state: finalizedBlockers.length === 0 ? 'ready' : 'blocked',
      pipelineContentHash: manifest.pipelineContentHash,
      manifest,
      blockers: finalizedBlockers,
      dismissedInvocations: dismissedInvocationValues.map(
        ({ provider, token }) => ({ provider, token }),
      ),
      ...(dismissedReferences.length > 0 ? { dismissedReferences } : {}),
      ...(automationPipelines
        ? { packagedPipelines: automationPipelines.packagedPipelines }
        : {}),
      ...(automationPipelines && automationPipelines.withheldFiles.length > 0
        ? { withheldFiles: automationPipelines.withheldFiles }
        : {}),
      ...(withheldMemberList.length > 0
        ? {
            withheldMemberFiles: withheldMemberList.sort(
              (a, b) =>
                a.rootName.localeCompare(b.rootName) ||
                a.relativePath.localeCompare(b.relativePath),
            ),
          }
        : {}),
      ...(input.cloudCopy === undefined
        ? {}
        : {
            gitIgnoreCheck: gitIgnoreUnchecked ? 'unavailable' : 'checked',
          }),
      ...(input.repoLocalInvocables
        ? {
            repoLocalScope: {
              entryCount: input.repoLocalInvocables.entries.length,
              scannedDirectoryCount:
                input.repoLocalInvocables.scannedDirectories.length,
            },
          }
        : {}),
      expiresAt,
    },
    optionalBindings: Array.from(optionalBindings.entries()).map(
      ([bindingKey, keys]) =>
        capabilityPackageBindingFromKey(
          bindingKey,
          Array.from(keys)
            .filter((key) => collectedByKey.has(key))
            .map((key) => resourceIdByKey.get(key))
            .filter((id): id is string => Boolean(id)),
        ),
    ),
    ...(publisherNotes.length > 0 ? { publisherNoteSources } : {}),
    blobs,
    sourceStats,
    sourceDirectories,
    ...(secretRefusal === undefined
      ? {}
      : { secretRefusal: withoutSecretDetails(secretRefusal) }),
  };
}

/**
 * A pipeline analyzed as a capability package: its steps, prompts, and
 * `dependencies:` manifest become neutral analyzer input.
 */
export async function analyzePipelinePackage(
  input: AnalyzePipelinePackageInput,
): Promise<CapabilityPackageAnalysisInternal> {
  const {
    rawPipeline,
    pipeline,
    providerByStep,
    additionalRequests = [],
    additionalPromptSources = [],
    additionalEnvironmentRequirements = [],
    ...shared
  } = input;
  const sources = buildPipelineCapabilityPackageSources(
    pipeline,
    providerByStep,
  );
  return analyzeCapabilityPackage({
    ...shared,
    rawContent: rawPipeline,
    requests: [...sources.requests, ...additionalRequests],
    promptSources: [...sources.promptSources, ...additionalPromptSources],
    environmentRequirements: [
      ...sources.environmentRequirements,
      ...additionalEnvironmentRequirements,
    ],
  });
}

function stepVariants(
  providers: PipelinePackageStepProviders | undefined,
): readonly PipelinePackageStepVariant[] {
  if (providers === undefined) return [];
  return typeof providers === 'string' ? [{ provider: providers }] : providers;
}

/**
 * Requests for the skills and plugins a pipeline's plugin collections take on
 * this machine: the collection preferences outside the YAML, such as the local
 * selections a converted chat automation keeps in `chat_plugins`. Each `key`
 * names an inventory capability, and each request binds to a step that uses
 * the collection, under every provider the step can run with, as a YAML
 * default's request does. They are required: the run that uses them has them.
 */
export function pluginCollectionSelectionRequests(
  pipeline: Pipeline,
  providerByStep: Record<string, PipelinePackageStepProviders>,
  collections: ReadonlyArray<{
    collectionId: string;
    keys: readonly string[];
  }>,
): CapabilityPackageRequest[] {
  return collections.flatMap(({ collectionId, keys }) =>
    affectedStepsForCollection(pipeline, collectionId).flatMap(
      ({ jobId, stepId }) => {
        const unconfirmedByProvider = new Map<
          PipelinePackageProvider,
          boolean
        >();
        for (const variant of stepVariants(
          providerByStep[`${jobId}.${stepId}`],
        )) {
          unconfirmedByProvider.set(
            variant.provider,
            (unconfirmedByProvider.get(variant.provider) ?? true) &&
              variant.unconfirmed === true,
          );
        }
        return Array.from(new Set(keys)).flatMap((key) =>
          Array.from(
            unconfirmedByProvider,
            ([provider, unconfirmed]): CapabilityPackageRequest => ({
              key,
              provider,
              required: true,
              bindingKey: `${jobId}\0${stepId}`,
              ...(unconfirmed ? { unconfirmed } : {}),
            }),
          ),
        );
      },
    ),
  );
}

/** The analyzer input a pipeline contributes: requests, prompts, requirements. */
export function buildPipelineCapabilityPackageSources(
  pipeline: Pipeline,
  providerByStep: Record<string, PipelinePackageStepProviders>,
): {
  requests: CapabilityPackageRequest[];
  promptSources: CapabilityPackagePromptSource[];
  environmentRequirements: PipelinePackageEnvironmentRequirement[];
} {
  // A step that can run under several providers needs its structured
  // capabilities under each of them.
  const requests = structuredCapabilities(pipeline).flatMap((capability) =>
    capability.affectedSteps.flatMap((affectedStep) => {
      // A provider is confirmed when any variant confirms it.
      const unconfirmedByProvider = new Map<PipelinePackageProvider, boolean>();
      for (const variant of stepVariants(
        providerByStep[`${affectedStep.jobId}.${affectedStep.stepId}`],
      )) {
        unconfirmedByProvider.set(
          variant.provider,
          (unconfirmedByProvider.get(variant.provider) ?? true) &&
            variant.unconfirmed === true,
        );
      }
      return Array.from(
        unconfirmedByProvider,
        ([provider, unconfirmed]): CapabilityPackageRequest => ({
          key: capability.key,
          provider,
          required: capability.required,
          bindingKey: `${affectedStep.jobId}\0${affectedStep.stepId}`,
          ...(unconfirmed ? { unconfirmed } : {}),
        }),
      );
    }),
  );
  const promptSources = Object.entries(pipeline.jobs).flatMap(
    ([jobId, job]) => {
      const stepIds = canonicalStepIds(jobId, job.steps);
      return job.steps.flatMap((step, index) => {
        const stepId = stepIds[index];
        if (!stepId) return [];
        // Only agent steps have a configured provider, and a step without one
        // has no prompt the analyzer can attribute to an inventory. A variant
        // with a known input selection scans the prompt as it would render,
        // so a command only another provider's variant runs is not reported
        // under this one.
        const text = stepPromptText(pipeline, step);
        const sources = new Map<string, CapabilityPackagePromptSource>();
        for (const variant of stepVariants(
          providerByStep[`${jobId}.${stepId}`],
        )) {
          const variantText =
            variant.inputs || variant.absentInputs
              ? interpolateKnownInputs(
                  text,
                  variant.inputs ?? {},
                  variant.absentInputs,
                )
              : text;
          const key = `${variant.provider}\0${variantText}`;
          const existing = sources.get(key);
          // Confirmed by any variant that renders the same text.
          const unconfirmed =
            (existing ? existing.unconfirmed === true : true) &&
            variant.unconfirmed === true;
          sources.set(key, {
            jobId,
            stepId,
            provider: variant.provider,
            text: variantText,
            ...(unconfirmed ? { unconfirmed } : {}),
          });
        }
        return Array.from(sources.values());
      });
    },
  );
  return {
    requests,
    promptSources,
    environmentRequirements: declaredEnvironmentRequirements(pipeline),
  };
}

export async function pipelinePackageAnalysisIsStale(
  analysis: CapabilityPackageAnalysisInternal,
): Promise<boolean> {
  for (const directory of analysis.sourceDirectories) {
    if (directory.missing) {
      try {
        await fs.lstat(directory.path);
        return true;
      } catch {
        continue;
      }
    }
    try {
      const children = await fs.readdir(directory.path, {
        withFileTypes: true,
      });
      const entries = children
        .map((child) =>
          [
            child.name,
            child.isDirectory()
              ? 'directory'
              : child.isFile()
                ? 'file'
                : child.isSymbolicLink()
                  ? 'symlink'
                  : 'other',
          ].join('\0'),
        )
        .sort();
      if (
        entries.length !== directory.entries.length ||
        entries.some((entry, index) => entry !== directory.entries[index])
      ) {
        return true;
      }
    } catch {
      return true;
    }
  }
  for (const source of analysis.sourceStats) {
    try {
      const stat = await fs.stat(source.path);
      if (stat.size !== source.size || stat.mtimeMs !== source.mtimeMs)
        return true;
      const sha256 = createHash('sha256')
        .update(await fs.readFile(source.path))
        .digest('hex');
      if (sha256 !== source.sha256) return true;
    } catch {
      return true;
    }
  }
  return false;
}
