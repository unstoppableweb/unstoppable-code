import type {
  SharedAutomationAction,
  SharedAutomationDocument,
  SharedAutomationInstallSource,
  SharedAutomationModelConfig,
  SharedAutomationPipelineDependency,
  SharedAutomationTrigger,
} from '@canopy/protocol/automations';
import {
  formatAgentRouteModelId,
  isValidSharedAgentModelId,
  parseAgentRouteModelId,
} from '@canopy/protocol/agents';
import {
  SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
  SHARED_AUTOMATION_API_VERSION,
  SHARED_AUTOMATION_PIPELINE_TARGET_API_VERSION,
  canonicalizeSharedAutomationPrompt,
  projectKindToTargetContext,
  validateSharedAutomationDocument,
} from '@canopy/protocol/automations';
import { getShareablePluginRefKey } from '@canopy/protocol/plugins';
import type { ConfiguredPromptReference } from '@canopy/protocol/configured-prompt-references';
import {
  isAccountMcpInstanceConfigId,
  type McpServerRef,
} from '@canopy/protocol/mcp-servers';
import { stableHash, stableStringify } from './stable-hash';
import { legacyAccountMcpConnectionId } from './effective-plugin-selections';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  resolveAutomationTargetRequirement,
  type AutomationPipelineResolution,
} from '@canopy/pipeline-interop/automation-target';
import {
  automationTargetBindingChanged,
  type AutomationSessionTargetKind,
} from './automation-target';
import {
  pipelineAutomationTaskId,
  pipelineAutomationWorkspaceId,
  resolveAutomationPipelineTarget,
  PIPELINE_TARGET_GLOBAL_PROJECT_PIPELINE_ERROR,
  PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR,
} from './automation-pipeline-target';
import {
  buildSharedPipelineId,
  type PipelineShareInstallPin,
} from '@canopy/protocol/pipelines';
import { CANOPY_CLOUD_SERVER_ID } from '../constants/canopy-cloud';
import {
  completeSharedWorkflowInputs,
  sharedPipelineInputKinds,
} from './shared-workflow-inputs';
import type {
  AgentModelConfig,
  AutomationAction,
  AutomationCreateRequest,
  AutomationExistingPipelineInstall,
  AutomationInstalledFromMetadata,
  AutomationInstalledPipelineDependency,
  AutomationTrigger,
  AutomationUpdateRequest,
  ChatTabPluginSelections,
  ScheduledActivity,
} from '../types';

export function automationConfigurationRevision(
  activity: Pick<
    ScheduledActivity,
    | 'name'
    | 'enabled'
    | 'schedule'
    | 'action'
    | 'ifCommand'
    | 'dependencies'
    | 'targetRequirement'
    | 'installedFrom'
  >,
): string {
  return stableHash({
    name: activity.name,
    enabled: activity.enabled,
    schedule: activity.schedule,
    action: activity.action,
    ifCommand: activity.ifCommand,
    dependencies: activity.dependencies,
    targetRequirement: activity.targetRequirement,
    installedFrom: activity.installedFrom,
  });
}

export function matchingWorkflowPreferenceIds<T extends { id: string }>(
  oldValues: readonly T[] = [],
  newValues: readonly T[] = [],
): string[] {
  return newValues.flatMap((value) =>
    oldValues.some(
      (old) =>
        old.id === value.id && stableStringify(old) === stableStringify(value),
    )
      ? [value.id]
      : [],
  );
}

export const AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE =
  'The installed workflow has local changes, so this update was not applied. Your local changes were preserved.';

export const SHARED_AUTOMATION_NEWER_VERSION_MESSAGE =
  'This share needs a newer version of the app. Update the app and try again.';

const PIPELINES_NOT_INSTALLED_MESSAGE =
  'Install the pipelines this schedule uses before installing it.';

export function automationSendAsRefreshCandidates(
  action: SharedAutomationAction,
  existing: AutomationAction | undefined,
  bindings: Pick<
    InstallSharedAutomationBindings,
    'pluginSelections' | 'workspaceId' | 'coworkWorkspaceId'
  >,
): McpServerRef[] {
  if (
    !existing ||
    action.type === 'worktree_pipeline' ||
    action.type !== existing.type ||
    !('pluginSelections' in existing) ||
    (existing.type === 'worktree_prompt' &&
      existing.workspaceId !== bindings.workspaceId) ||
    (existing.type === 'standalone_prompt' &&
      existing.chatProjectId !== bindings.coworkWorkspaceId)
  ) {
    return [];
  }
  const pluginKeys = (
    selections: ChatTabPluginSelections | undefined,
  ): string =>
    JSON.stringify(
      (selections?.pluginRefs ?? [])
        .map(({ marketplaceId, pluginName }) =>
          JSON.stringify([marketplaceId, pluginName]),
        )
        .sort(),
    );
  const mentionKeys = (
    references: readonly ConfiguredPromptReference[] | undefined,
  ): string =>
    JSON.stringify(
      [
        ...new Set(
          (references ?? []).flatMap((reference) => {
            if (reference.kind !== 'plugin') return [];
            const { plugin } = reference;
            return [
              plugin.kind === 'portable'
                ? getShareablePluginRefKey(plugin.ref)
                : JSON.stringify([plugin.marketplaceId, plugin.pluginName]),
            ];
          }),
        ),
      ].sort(),
    );
  if (
    pluginKeys(existing.pluginSelections) !==
      pluginKeys(bindings.pluginSelections) ||
    mentionKeys(existing.promptReferences) !==
      mentionKeys(action.promptReferences)
  )
    return [];
  return (existing.pluginSelections?.mcpServerRefs ?? []).filter(
    (ref) =>
      ref.owner === undefined &&
      (ref.configId === 'default' ||
        isAccountMcpInstanceConfigId(ref.configId) ||
        legacyAccountMcpConnectionId(ref.serverId) !== undefined),
  );
}

export interface InstallSharedAutomationBindings {
  agent?: { remoteId: string; contentHash: string; localAgentId: string };
  targetKind?: AutomationSessionTargetKind;
  pipelineResolution?: AutomationPipelineResolution;
  workspaceId?: string;
  taskId?: string;
  repoIds?: string[];
  coworkWorkspaceId?: string;
  pipelineId?: string;
  pipelineSource?: 'user' | 'project' | 'curated' | 'shared';
  projectPipelineFilename?: string;
  verifiedSharedPipelineInstallPin?: PipelineShareInstallPin;
  bundledPipelineLocalId?: string;
  pipelineDependencies?: AutomationInstalledPipelineDependency[];
  localPipelineContentHashes?: Readonly<Record<string, string | null>>;
  existingBranch?: string;
  inputs?: Record<string, string>;
  pluginSelections?: ChatTabPluginSelections;
  approvedRunCondition?: string;
}

export type BuildInstallAutomationRequestResult =
  | { ok: true; request: AutomationCreateRequest }
  | { ok: false; error: string };

export type BuildApplyUpdateRequestResult =
  | {
      ok: true;
      request: AutomationUpdateRequest;
      keptEnabled: boolean;
      droppedPipelineDependencies: AutomationInstalledPipelineDependency[];
    }
  | { ok: false; error: string };

type PipelineMappingResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function promptPipelineDependencies(
  action: SharedAutomationAction,
): SharedAutomationPipelineDependency[] {
  return action.type === 'worktree_pipeline'
    ? []
    : (action.pipelineDependencies ?? []);
}

function packagedPipelineHashes(
  automation: SharedAutomationDocument,
): Map<string, string> {
  const hashes = new Map<string, string>();
  const action = automation.action;
  if (action.type === 'worktree_pipeline') {
    if (action.pipeline.source === 'packaged') {
      hashes.set(action.pipeline.key, action.pipeline.pipelineContentHash);
    }
    return hashes;
  }
  for (const dependency of promptPipelineDependencies(action)) {
    if (dependency.pipeline.source === 'packaged') {
      hashes.set(dependency.key, dependency.pipeline.pipelineContentHash);
    }
  }
  return hashes;
}

function packagedPipelineLocalIds(
  automation: SharedAutomationDocument,
  bindings: InstallSharedAutomationBindings,
): PipelineMappingResult<Map<string, string>> {
  const installed = new Map(
    (bindings.pipelineDependencies ?? []).map((entry) => [entry.key, entry]),
  );
  const localIds = new Map<string, string>();
  for (const [key, pipelineContentHash] of Array.from(
    packagedPipelineHashes(automation),
  )) {
    const entry = installed.get(key);
    const localPipelineId =
      entry?.localPipelineId ??
      (key === SHARED_AUTOMATION_ACTION_PIPELINE_KEY
        ? bindings.bundledPipelineLocalId
        : undefined);
    if (localPipelineId === undefined) {
      return { ok: false, error: PIPELINES_NOT_INSTALLED_MESSAGE };
    }
    if (
      entry !== undefined &&
      entry.pipelineContentHash !== pipelineContentHash
    ) {
      return {
        ok: false,
        error:
          'An installed pipeline does not match this share. Refresh and try again.',
      };
    }
    localIds.set(key, localPipelineId);
  }
  return { ok: true, value: localIds };
}

export function rewriteSharedAutomationPromptPipelines(
  prompt: string,
  dependencies: readonly SharedAutomationPipelineDependency[] | undefined,
  localPipelineIds: ReadonlyMap<string, string>,
  promptReferences?: readonly ConfiguredPromptReference[],
): PipelineMappingResult<string> {
  const canonicalPrompt = canonicalizeSharedAutomationPrompt(prompt);
  const edits: Array<{ textStart: number; text: string; replacement: string }> =
    [];
  for (const dependency of dependencies ?? []) {
    if (dependency.promptSpans.length === 0) continue;
    const localPipelineId = localPipelineIds.get(dependency.key);
    if (localPipelineId === undefined) {
      return { ok: false, error: PIPELINES_NOT_INSTALLED_MESSAGE };
    }
    const replacement = localPipelineId.toLowerCase();
    for (const span of dependency.promptSpans) {
      if (replacement.length !== span.text.length) {
        return {
          ok: false,
          error: `The prompt's mention of the "${dependency.pipeline.name ?? dependency.key}" pipeline could not be updated to its local ID.`,
        };
      }
      edits.push({ textStart: span.textStart, text: span.text, replacement });
    }
  }
  edits.sort((left, right) => right.textStart - left.textStart);
  let rewritten = canonicalPrompt;
  let previousStart = Number.POSITIVE_INFINITY;
  for (const edit of edits) {
    const end = edit.textStart + edit.text.length;
    if (
      end > previousStart ||
      rewritten.slice(edit.textStart, end) !== edit.text ||
      (promptReferences ?? []).some(
        (reference) =>
          edit.textStart < reference.textStart + reference.displayText.length &&
          reference.textStart < end,
      )
    ) {
      return {
        ok: false,
        error:
          'The prompt no longer matches its pipeline mentions. Ask the author to share it again.',
      };
    }
    rewritten = `${rewritten.slice(0, edit.textStart)}${edit.replacement}${rewritten.slice(end)}`;
    previousStart = edit.textStart;
  }
  return { ok: true, value: rewritten };
}

function mappedPrompt(
  action: Exclude<SharedAutomationAction, { type: 'worktree_pipeline' }>,
  localPipelineIds: ReadonlyMap<string, string>,
): PipelineMappingResult<string> {
  return rewriteSharedAutomationPromptPipelines(
    action.prompt,
    action.pipelineDependencies,
    localPipelineIds,
    action.promptReferences,
  );
}

function packagedPipelineProvenance(
  automation: SharedAutomationDocument,
  localPipelineIds: ReadonlyMap<string, string>,
): Pick<
  AutomationInstalledFromMetadata,
  | 'bundledPipelineLocalId'
  | 'bundledPipelineContentHash'
  | 'pipelineDependencies'
> {
  const action = automation.action;
  if (action.type === 'worktree_pipeline') {
    const localPipelineId =
      action.pipeline.source === 'packaged'
        ? localPipelineIds.get(action.pipeline.key)
        : undefined;
    return action.pipeline.source === 'packaged' &&
      localPipelineId !== undefined
      ? {
          bundledPipelineLocalId: localPipelineId,
          bundledPipelineContentHash: action.pipeline.pipelineContentHash,
        }
      : {};
  }
  const pipelineDependencies: AutomationInstalledPipelineDependency[] = [];
  for (const dependency of promptPipelineDependencies(action)) {
    const localPipelineId = localPipelineIds.get(dependency.key);
    if (
      dependency.pipeline.source !== 'packaged' ||
      localPipelineId === undefined
    )
      continue;
    pipelineDependencies.push({
      key: dependency.key,
      localPipelineId,
      pipelineContentHash: dependency.pipeline.pipelineContentHash,
    });
  }
  return pipelineDependencies.length > 0 ? { pipelineDependencies } : {};
}

export function isInstalledSharedDefinition(
  installedFrom: AutomationInstalledFromMetadata | undefined,
  pipelineId: string,
): boolean {
  return (
    installedFrom?.bundledPipelineLocalId === pipelineId ||
    (installedFrom?.pipelineDependencies ?? []).some(
      (dependency) => dependency.localPipelineId === pipelineId,
    )
  );
}

export function sharedUpdateRollbackAction(
  activity: Pick<
    ScheduledActivity,
    'action' | 'installedFrom' | 'ownedPipeline'
  >,
): AutomationAction {
  const stored = activity.ownedPipeline?.storedAction;
  return stored !== undefined &&
    stored.type === 'worktree_pipeline' &&
    isInstalledSharedDefinition(activity.installedFrom, stored.pipelineId)
    ? stored
    : activity.action;
}

function recordedPipelineInstalls(
  installedFrom: AutomationInstalledFromMetadata | undefined,
  automation: SharedAutomationDocument,
): AutomationInstalledPipelineDependency[] {
  const recorded = [...(installedFrom?.pipelineDependencies ?? [])];
  if (installedFrom?.bundledPipelineLocalId !== undefined) {
    const incoming = packagedPipelineHashes(automation).get(
      SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
    );
    const pipelineContentHash =
      installedFrom.bundledPipelineContentHash ?? incoming;
    if (pipelineContentHash !== undefined) {
      recorded.push({
        key: SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
        localPipelineId: installedFrom.bundledPipelineLocalId,
        pipelineContentHash,
      });
    }
  }
  return recorded;
}

function documentPipelineKeys(
  automation: SharedAutomationDocument,
): Set<string> {
  const keys = new Set(packagedPipelineHashes(automation).keys());
  if (
    automation.action.type === 'worktree_pipeline' &&
    automation.action.pipeline.source === 'inline'
  ) {
    keys.add(SHARED_AUTOMATION_ACTION_PIPELINE_KEY);
  }
  return keys;
}

export interface AutomationPipelineUpdatePlan {
  existingPipelines: AutomationExistingPipelineInstall[];
  dropped: AutomationInstalledPipelineDependency[];
}

export function planAutomationPipelineUpdate(
  installedFrom: AutomationInstalledFromMetadata | undefined,
  automation: SharedAutomationDocument,
  localPipelineContentHashes?: Readonly<Record<string, string | null>>,
): PipelineMappingResult<AutomationPipelineUpdatePlan> {
  const packaged = packagedPipelineHashes(automation);
  const listed = documentPipelineKeys(automation);
  const existingPipelines: AutomationExistingPipelineInstall[] = [];
  const dropped: AutomationInstalledPipelineDependency[] = [];
  for (const record of recordedPipelineInstalls(installedFrom, automation)) {
    if (!listed.has(record.key)) {
      dropped.push(record);
      continue;
    }
    if (!packaged.has(record.key)) continue;
    const current = localPipelineContentHashes?.[record.localPipelineId];
    if (current === null) continue;
    if (current !== undefined && current !== record.pipelineContentHash) {
      return { ok: false, error: AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE };
    }
    existingPipelines.push({
      key: record.key,
      localPipelineId: record.localPipelineId,
      expectedContentHash: record.pipelineContentHash,
    });
  }
  return { ok: true, value: { existingPipelines, dropped } };
}

function approvedIfCommand(
  bindings: InstallSharedAutomationBindings,
): { ifCommand: string } | Record<string, never> {
  const command = bindings.approvedRunCondition?.trim();
  return command ? { ifCommand: command } : {};
}

export function shareApprovedRunCondition(
  existing: Pick<ScheduledActivity, 'ifCommand' | 'installedFrom'>,
): string | null {
  const gate = existing.ifCommand?.trim() ?? '';
  const approved = existing.installedFrom?.approvedRunCondition?.trim() ?? '';
  return gate !== '' && gate === approved ? gate : null;
}

function mapTrigger(trigger: SharedAutomationTrigger): AutomationTrigger {
  return trigger.kind === 'cron'
    ? { kind: 'cron', expression: trigger.expression, timezone: 'local' }
    : { kind: 'one_time', runAt: trigger.runAt, timezone: 'local' };
}

function splitModelConfig(
  config: SharedAutomationModelConfig | undefined,
  bindings: InstallSharedAutomationBindings,
): {
  model?: string;
  modelConfig?: AgentModelConfig;
} {
  if (!config) return {};
  const route = config.model ? parseAgentRouteModelId(config.model) : null;
  const model =
    route && config.agent && bindings.agent
      ? formatAgentRouteModelId(bindings.agent.localAgentId, route.baseModel)
      : config.model;
  const modelConfig: AgentModelConfig = {
    ...(config.thinkingLevel !== undefined
      ? { thinkingLevel: config.thinkingLevel }
      : {}),
    ...(config.speed !== undefined
      ? { speed: config.speed, fastMode: config.speed === 'fast' }
      : config.fastMode !== undefined
        ? { fastMode: config.fastMode }
        : {}),
  };
  return {
    ...(model !== undefined ? { model } : {}),
    ...(Object.keys(modelConfig).length > 0 ? { modelConfig } : {}),
  };
}

export function localPromptModelFields(
  config: SharedAutomationModelConfig | undefined,
): { model?: string; modelConfig?: AgentModelConfig } {
  return splitModelConfig(config, {});
}

function validateInputs(
  inputs: Record<string, string> | undefined,
  inputKeys: readonly string[],
): string | null {
  if (!inputs) return null;
  for (const key of Object.keys(inputs)) {
    if (!inputKeys.includes(key)) {
      return `Input "${key}" is not part of this shared workflow.`;
    }
  }
  return null;
}

function installPinsEqual(
  expected: PipelineShareInstallPin | undefined,
  verified: PipelineShareInstallPin | undefined,
): boolean {
  return (
    expected !== undefined &&
    verified !== undefined &&
    expected.pipelineContentHash === verified.pipelineContentHash &&
    expected.distributionMode === verified.distributionMode &&
    expected.packageDigest === verified.packageDigest
  );
}

function pipelineVerificationError(name: string | undefined): string {
  return `The pinned version of "${name ?? 'this workflow'}" could not be verified. Refresh and try again.`;
}

function mapAction(
  action: SharedAutomationAction,
  bindings: InstallSharedAutomationBindings,
  localPipelineIds: ReadonlyMap<string, string>,
): { ok: true; action: AutomationAction } | { ok: false; error: string } {
  if ('modelConfig' in action && action.modelConfig?.agent) {
    const reference = action.modelConfig.agent;
    if (
      !bindings.agent ||
      bindings.agent.remoteId !== reference.remoteId ||
      bindings.agent.contentHash !== reference.contentHash ||
      !isValidSharedAgentModelId(bindings.agent.localAgentId)
    ) {
      return {
        ok: false,
        error:
          'Install the shared Agent this workflow uses before installing the workflow.',
      };
    }
  }
  if (
    'promptReferences' in action &&
    action.promptReferences?.some(
      (ref) =>
        ref.kind === 'file' &&
        ref.root.kind === 'repo' &&
        !bindings.repoIds?.includes(ref.root.repoId),
    )
  ) {
    return {
      ok: false,
      error:
        'A referenced repository is unavailable in the selected project. Choose a project with the same repository IDs.',
    };
  }
  if (action.type === 'app_advisor_prompt') {
    const prompt = mappedPrompt(action, localPipelineIds);
    if (!prompt.ok) return prompt;
    return {
      ok: true,
      action: {
        type: 'app_advisor_prompt',
        prompt: prompt.value,
        ...(action.promptReferences
          ? { promptReferences: action.promptReferences }
          : {}),
        ...splitModelConfig(action.modelConfig, bindings),
        ...(bindings.pluginSelections
          ? { pluginSelections: bindings.pluginSelections }
          : {}),
      },
    };
  }

  if (action.type === 'standalone_prompt') {
    if (!bindings.coworkWorkspaceId) {
      return {
        ok: false,
        error: 'Choose a Cowork project for this workflow before installing.',
      };
    }
    const prompt = mappedPrompt(action, localPipelineIds);
    if (!prompt.ok) return prompt;
    return {
      ok: true,
      action: {
        type: 'standalone_prompt',
        chatProjectId: bindings.coworkWorkspaceId,
        prompt: prompt.value,
        ...(action.promptReferences
          ? { promptReferences: action.promptReferences }
          : {}),
        ...splitModelConfig(action.modelConfig, bindings),
        ...(bindings.pluginSelections
          ? { pluginSelections: bindings.pluginSelections }
          : {}),
      },
    };
  }

  if (action.type === 'worktree_pipeline')
    return mapPipelineAction(action, bindings, localPipelineIds);

  if (!bindings.workspaceId) {
    return {
      ok: false,
      error: 'Choose a project for this workflow before installing.',
    };
  }

  const prompt = mappedPrompt(action, localPipelineIds);
  if (!prompt.ok) return prompt;
  return {
    ok: true,
    action: {
      type: 'worktree_prompt',
      workspaceId: bindings.workspaceId,
      ...(bindings.existingBranch !== undefined
        ? { existingBranch: bindings.existingBranch }
        : {}),
      prompt: prompt.value,
      ...(action.promptReferences
        ? { promptReferences: action.promptReferences }
        : {}),
      ...splitModelConfig(action.modelConfig, bindings),
      ...(action.planMode !== undefined ? { planMode: action.planMode } : {}),
      ...(action.interfaceMode !== undefined
        ? { interfaceMode: action.interfaceMode }
        : {}),
      ...(bindings.pluginSelections
        ? { pluginSelections: bindings.pluginSelections }
        : {}),
    },
  };
}

type PipelineAutomationLocation = Pick<
  Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  'workspaceId' | 'target'
>;

function mapPipelineLocation(
  kind: Extract<
    SharedAutomationAction,
    { type: 'worktree_pipeline' }
  >['target']['kind'],
  bindings: InstallSharedAutomationBindings,
):
  | { ok: true; location: PipelineAutomationLocation }
  | { ok: false; error: string } {
  if (kind === 'global')
    return { ok: true, location: { target: { kind: 'global' } } };
  const workspaceId = bindings.workspaceId;
  if (!workspaceId)
    return {
      ok: false,
      error: 'Choose a project for this workflow before installing.',
    };
  switch (kind) {
    case 'workspace':
      return { ok: true, location: { workspaceId } };
    case 'new_worktree':
      return bindings.targetKind === 'cowork'
        ? { ok: false, error: PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR }
        : {
            ok: true,
            location: { workspaceId, target: { kind: 'new_worktree' } },
          };
    case 'task':
      return bindings.taskId
        ? {
            ok: true,
            location: {
              workspaceId,
              target: { kind: 'task', taskId: bindings.taskId },
            },
          }
        : { ok: false, error: 'Pick a task to run the workflow in.' };
    case 'project':
      return {
        ok: true,
        location: { workspaceId, target: { kind: 'project' } },
      };
  }
}

function mapPipelineAction(
  action: Extract<SharedAutomationAction, { type: 'worktree_pipeline' }>,
  bindings: InstallSharedAutomationBindings,
  localPipelineIds: ReadonlyMap<string, string>,
): { ok: true; action: AutomationAction } | { ok: false; error: string } {
  const mappedLocation = mapPipelineLocation(action.target.kind, bindings);
  if (!mappedLocation.ok) return mappedLocation;
  const location = mappedLocation.location;
  const global = location.target?.kind === 'global';

  const inputsError = validateInputs(bindings.inputs, action.inputKeys);
  if (inputsError) {
    return { ok: false, error: inputsError };
  }
  const completed = completeSharedWorkflowInputs(
    sharedPipelineInputKinds(action),
    bindings.inputs,
  );
  if (!completed.ok) return completed;
  const inputs =
    Object.keys(completed.inputs).length > 0 ? completed.inputs : undefined;

  if (action.pipeline.source === 'bundled') {
    return {
      ok: true,
      action: {
        type: 'worktree_pipeline',
        ...location,
        pipelineId: action.pipeline.pipelineId,
        pipelineSource: 'bundled',
        ...(action.pipeline.name !== undefined
          ? { pipelineName: action.pipeline.name }
          : {}),
        ...(inputs ? { inputs } : {}),
      },
    };
  }

  if (action.pipeline.source === 'inline') {
    if (!bindings.bundledPipelineLocalId) {
      return {
        ok: false,
        error:
          'Install the bundled workflow definition before installing this schedule.',
      };
    }
    return {
      ok: true,
      action: {
        type: 'worktree_pipeline',
        ...location,
        pipelineId: bindings.bundledPipelineLocalId,
        pipelineSource: 'user',
        ...(action.pipeline.name !== undefined
          ? { pipelineName: action.pipeline.name }
          : {}),
        ...(inputs ? { inputs } : {}),
      },
    };
  }

  if (action.pipeline.source === 'packaged') {
    const localPipelineId = localPipelineIds.get(action.pipeline.key);
    if (localPipelineId === undefined) {
      return { ok: false, error: PIPELINES_NOT_INSTALLED_MESSAGE };
    }
    return {
      ok: true,
      action: {
        type: 'worktree_pipeline',
        ...location,
        pipelineId: localPipelineId,
        pipelineSource: 'user',
        ...(action.pipeline.name !== undefined
          ? { pipelineName: action.pipeline.name }
          : {}),
        ...(inputs ? { inputs } : {}),
      },
    };
  }

  if (action.pipeline.source === 'shared') {
    if (
      action.pipeline.installPin === undefined ||
      !installPinsEqual(
        action.pipeline.installPin,
        bindings.verifiedSharedPipelineInstallPin,
      )
    ) {
      return {
        ok: false,
        error: pipelineVerificationError(action.pipeline.name),
      };
    }
    return {
      ok: true,
      action: {
        type: 'worktree_pipeline',
        ...location,
        pipelineId: buildSharedPipelineId(
          CANOPY_CLOUD_SERVER_ID,
          action.pipeline.remoteId,
        ),
        pipelineSource: 'shared',
        ...(action.pipeline.name !== undefined
          ? { pipelineName: action.pipeline.name }
          : {}),
        sharedPipeline: {
          serverId: CANOPY_CLOUD_SERVER_ID,
          remoteId: action.pipeline.remoteId,
          installPin: action.pipeline.installPin,
        },
        ...(inputs ? { inputs } : {}),
      },
    };
  }

  if (!bindings.pipelineId) {
    const subject = action.pipeline.name ?? action.pipeline.source;
    return {
      ok: false,
      error:
        action.pipeline.source === 'curated'
          ? `Import or choose the "${subject}" workflow before installing.`
          : 'Choose a workflow for this schedule before installing.',
    };
  }

  const pipelineSource =
    action.pipeline.source === 'curated' ? 'curated' : bindings.pipelineSource;
  if (
    pipelineSource !== 'user' &&
    pipelineSource !== 'project' &&
    pipelineSource !== 'curated'
  ) {
    return {
      ok: false,
      error: 'Choose a workflow for this schedule before installing.',
    };
  }
  if (global && pipelineSource === 'project')
    return { ok: false, error: PIPELINE_TARGET_GLOBAL_PROJECT_PIPELINE_ERROR };
  return {
    ok: true,
    action: {
      type: 'worktree_pipeline',
      ...location,
      pipelineId: bindings.pipelineId,
      pipelineSource,
      ...(pipelineSource === 'project' && bindings.projectPipelineFilename
        ? { projectPipelineFilename: bindings.projectPipelineFilename }
        : {}),
      ...(action.pipeline.name !== undefined
        ? { pipelineName: action.pipeline.name }
        : {}),
      ...(inputs ? { inputs } : {}),
    },
  };
}

export function buildInstallAutomationRequest(
  detail: SharedAutomationInstallSource,
  bindings: InstallSharedAutomationBindings,
  installedAt: string,
  origin?: { sourceKind: 'public' | 'curated' },
): BuildInstallAutomationRequestResult {
  const versionError = unsupportedVersionError(detail);
  if (versionError) return { ok: false, error: versionError };
  const localPipelineIds = packagedPipelineLocalIds(
    detail.automation,
    bindings,
  );
  if (!localPipelineIds.ok) return localPipelineIds;
  const mapped = mapAction(
    detail.automation.action,
    bindings,
    localPipelineIds.value,
  );
  if (!mapped.ok) return mapped;
  const compatibilityError = validateInstallCompatibility(detail, bindings);
  if (compatibilityError) return { ok: false, error: compatibilityError };
  const approved = approvedIfCommand(bindings).ifCommand;
  return {
    ok: true,
    request: {
      name: detail.automation.name,
      schedule: mapTrigger(detail.automation.trigger),
      action: mapped.action,
      ...(detail.automation.targetRequirement
        ? { targetRequirement: detail.automation.targetRequirement }
        : {}),
      ...(approved !== undefined ? { ifCommand: approved } : {}),
      enabled: false,
      installedFrom: {
        remoteId: detail.id,
        contentHash: detail.contentHash,
        installedAt,
        ...(origin !== undefined ? { sourceKind: origin.sourceKind } : {}),
        ...(approved !== undefined ? { approvedRunCondition: approved } : {}),
        ...(detail.automation.action.type === 'worktree_pipeline' &&
        detail.automation.action.pipeline.source === 'inline' &&
        bindings.bundledPipelineLocalId !== undefined
          ? {
              bundledPipelineLocalId: bindings.bundledPipelineLocalId,
              bundledPipelineContentHash:
                detail.automation.action.pipeline.pipelineContentHash,
            }
          : {}),
        ...packagedPipelineProvenance(
          detail.automation,
          localPipelineIds.value,
        ),
        ...(detail.automation.capabilityPackage
          ? { capabilityPackage: detail.automation.capabilityPackage }
          : {}),
      },
    },
  };
}

function unsupportedVersionError(
  detail: SharedAutomationInstallSource,
): string | null {
  const version: unknown = detail.automation.version;
  return typeof version === 'number' &&
    Number.isInteger(version) &&
    version >= SHARED_AUTOMATION_API_VERSION &&
    version <= SHARED_AUTOMATION_PIPELINE_TARGET_API_VERSION
    ? null
    : SHARED_AUTOMATION_NEWER_VERSION_MESSAGE;
}

function validateInstallCompatibility(
  detail: SharedAutomationInstallSource,
  bindings: InstallSharedAutomationBindings,
): string | null {
  const validated = validateSharedAutomationDocument(detail.automation);
  if (!validated.ok) return validated.error;
  const action = detail.automation.action;
  const requirement = detail.automation.targetRequirement;
  const destination =
    action.type === 'worktree_pipeline' && action.target.kind !== 'workspace'
      ? action.target.kind
      : undefined;
  const resolved = resolveAutomationTargetRequirement(
    action.type,
    requirement,
    bindings.pipelineResolution,
    destination,
  );
  if (resolved.status === 'error') return resolved.error;
  if (resolved.status !== 'resolved')
    return 'Verify the selected workflow before installing this schedule.';
  if (destination === 'global') return null;
  const context =
    action.type === 'app_advisor_prompt'
      ? 'app_advisor'
      : projectKindToTargetContext(bindings.targetKind);
  if (!context || !resolved.contexts.includes(context))
    return 'Choose a compatible target before installing this workflow.';

  return null;
}

function triggersEqual(
  local: ScheduledActivity['schedule'],
  shared: SharedAutomationTrigger,
): boolean {
  if (local.kind === 'cron' && shared.kind === 'cron') {
    return local.expression === shared.expression;
  }
  if (local.kind === 'one_time' && shared.kind === 'one_time') {
    return local.runAt === shared.runAt;
  }
  return false;
}

function preserveLocalCustomizations(
  mapped: AutomationAction,
  existing: AutomationAction,
): AutomationAction {
  if (
    mapped.type === 'worktree_prompt' &&
    existing.type === 'worktree_prompt' &&
    mapped.workspaceId === existing.workspaceId &&
    mapped.existingWorktreeId === existing.existingWorktreeId
  ) {
    return {
      ...mapped,
      ...(existing.sidebarGroupName?.trim()
        ? { sidebarGroupName: existing.sidebarGroupName.trim() }
        : {}),
      ...(mapped.existingBranch === undefined &&
      mapped.baseBranch === undefined &&
      mapped.existingWorktreeId === undefined &&
      existing.baseWorktreeId !== undefined
        ? { baseWorktreeId: existing.baseWorktreeId }
        : {}),
    };
  }
  if (
    mapped.type === 'app_advisor_prompt' &&
    existing.type === 'app_advisor_prompt' &&
    mapped.workEntryId === existing.workEntryId
  ) {
    return {
      ...mapped,
      ...(existing.sidebarGroupName?.trim()
        ? { sidebarGroupName: existing.sidebarGroupName.trim() }
        : {}),
    };
  }
  if (
    mapped.type === 'standalone_prompt' &&
    existing.type === 'standalone_prompt' &&
    mapped.chatProjectId === existing.chatProjectId &&
    mapped.workEntryId === existing.workEntryId
  ) {
    return {
      ...mapped,
      ...(existing.sidebarGroupName?.trim()
        ? { sidebarGroupName: existing.sidebarGroupName.trim() }
        : {}),
    };
  }
  if (
    mapped.type === 'worktree_pipeline' &&
    existing.type === 'worktree_pipeline' &&
    pipelineAutomationWorkspaceId(mapped) ===
      pipelineAutomationWorkspaceId(existing)
  ) {
    const destination = resolveAutomationPipelineTarget(mapped);
    const keepsBaseWorktree = destination?.kind === 'new_worktree';
    const keepsRepo = destination !== null && destination.kind !== 'global';
    return {
      ...mapped,
      ...(keepsBaseWorktree && existing.baseWorktreeId !== undefined
        ? { baseWorktreeId: existing.baseWorktreeId }
        : {}),
      ...(keepsRepo && existing.repoId !== undefined
        ? { repoId: existing.repoId }
        : {}),
      ...(existing.modelAliasPreferences !== undefined
        ? { modelAliasPreferences: existing.modelAliasPreferences }
        : {}),
      ...(existing.pluginCollectionPreferences !== undefined
        ? { pluginCollectionPreferences: existing.pluginCollectionPreferences }
        : {}),
      ...(existing.modelConfig !== undefined
        ? { modelConfig: existing.modelConfig }
        : {}),
    };
  }
  return mapped;
}

function withRecordedPipelineBindings(
  bindings: InstallSharedAutomationBindings,
  recorded: readonly AutomationInstalledPipelineDependency[],
  automation: SharedAutomationDocument,
): InstallSharedAutomationBindings {
  const hashes = packagedPipelineHashes(automation);
  const bound = new Set(
    (bindings.pipelineDependencies ?? []).map((entry) => entry.key),
  );
  const filled = recorded.filter(
    (record) =>
      !bound.has(record.key) &&
      hashes.get(record.key) === record.pipelineContentHash &&
      bindings.localPipelineContentHashes?.[record.localPipelineId] !== null,
  );
  return filled.length === 0
    ? bindings
    : {
        ...bindings,
        pipelineDependencies: [
          ...(bindings.pipelineDependencies ?? []),
          ...filled,
        ],
      };
}

function projectInputChanged(
  sharedAction: SharedAutomationAction,
  existing: AutomationAction,
  applied: AutomationAction,
): boolean {
  if (
    sharedAction.type !== 'worktree_pipeline' ||
    existing.type !== 'worktree_pipeline' ||
    applied.type !== 'worktree_pipeline'
  )
    return false;
  return Object.entries(sharedPipelineInputKinds(sharedAction)).some(
    ([key, kind]) =>
      kind.kind === 'project' &&
      existing.inputs?.[key] !== applied.inputs?.[key],
  );
}

export function buildApplyUpdateRequest(
  detail: SharedAutomationInstallSource,
  existing: ScheduledActivity,
  bindings: InstallSharedAutomationBindings,
  appliedAt: string,
  origin?: { sourceKind: 'public' | 'curated' },
): BuildApplyUpdateRequestResult {
  const versionError = unsupportedVersionError(detail);
  if (versionError) return { ok: false, error: versionError };
  const pipelinePlan = planAutomationPipelineUpdate(
    existing.installedFrom,
    detail.automation,
    bindings.localPipelineContentHashes,
  );
  if (!pipelinePlan.ok) return pipelinePlan;
  const sharedAction = detail.automation.action;
  const withBundledPipeline =
    sharedAction.type === 'worktree_pipeline' &&
    sharedAction.pipeline.source === 'inline' &&
    bindings.bundledPipelineLocalId === undefined &&
    existing.installedFrom?.bundledPipelineLocalId !== undefined
      ? {
          ...bindings,
          bundledPipelineLocalId: existing.installedFrom.bundledPipelineLocalId,
        }
      : bindings;
  const existingAction =
    sharedAction.type === 'worktree_pipeline' &&
    existing.ownedPipeline !== undefined
      ? existing.ownedPipeline.storedAction
      : existing.action;
  const existingTaskId =
    existingAction.type === 'worktree_pipeline'
      ? pipelineAutomationTaskId(existingAction)
      : undefined;
  const effectiveBindings =
    sharedAction.type === 'worktree_pipeline' &&
    sharedAction.target.kind === 'task' &&
    withBundledPipeline.taskId === undefined &&
    existingTaskId !== undefined &&
    existingAction.type === 'worktree_pipeline' &&
    withBundledPipeline.workspaceId ===
      pipelineAutomationWorkspaceId(existingAction)
      ? { ...withBundledPipeline, taskId: existingTaskId }
      : withBundledPipeline;
  const localPipelineIds = packagedPipelineLocalIds(
    detail.automation,
    withRecordedPipelineBindings(
      effectiveBindings,
      recordedPipelineInstalls(existing.installedFrom, detail.automation),
      detail.automation,
    ),
  );
  if (!localPipelineIds.ok) return localPipelineIds;
  const retainedRefs =
    effectiveBindings.pluginSelections?.mcpServerRefs === undefined
      ? automationSendAsRefreshCandidates(
          sharedAction,
          existingAction,
          effectiveBindings,
        ).filter((ref) => isAccountMcpInstanceConfigId(ref.configId))
      : [];
  const mapped = mapAction(
    sharedAction,
    retainedRefs.length > 0
      ? {
          ...effectiveBindings,
          pluginSelections: {
            ...(effectiveBindings.pluginSelections ?? emptyPluginSelections()),
            mcpServerRefs: retainedRefs,
          },
        }
      : effectiveBindings,
    localPipelineIds.value,
  );
  if (!mapped.ok) {
    return mapped;
  }
  const compatibilityError = validateInstallCompatibility(detail, bindings);
  if (compatibilityError) return { ok: false, error: compatibilityError };
  const appliedAction = preserveLocalCustomizations(
    mapped.action,
    existingAction,
  );
  const approved = approvedIfCommand(bindings).ifCommand;
  const currentGate = existing.ifCommand?.trim() ?? '';
  const sharedGate = shareApprovedRunCondition(existing);
  const clearsSharedGate =
    approved === undefined &&
    sharedGate !== null &&
    !detail.automation.hasRunCondition;
  const keptEnabled =
    triggersEqual(existing.schedule, detail.automation.trigger) &&
    !automationTargetBindingChanged(existingAction, appliedAction) &&
    !projectInputChanged(sharedAction, existingAction, appliedAction) &&
    (approved === undefined || approved === currentGate) &&
    existing.enabled;
  const preservedInstalledFrom = { ...existing.installedFrom };
  delete preservedInstalledFrom.bundledPipelineLocalId;
  delete preservedInstalledFrom.bundledPipelineContentHash;
  delete preservedInstalledFrom.pipelineDependencies;
  delete preservedInstalledFrom.approvedRunCondition;
  const approvedRunCondition =
    approved ?? (clearsSharedGate ? undefined : (sharedGate ?? undefined));
  return {
    ok: true,
    keptEnabled,
    droppedPipelineDependencies: pipelinePlan.value.dropped,
    request: {
      id: existing.id,
      name: detail.automation.name,
      schedule: mapTrigger(detail.automation.trigger),
      action: appliedAction,
      targetRequirement: detail.automation.targetRequirement ?? null,
      ...(approved !== undefined
        ? { ifCommand: approved }
        : clearsSharedGate
          ? { ifCommand: '' }
          : {}),
      enabled: keptEnabled,
      installedFrom: {
        ...preservedInstalledFrom,
        remoteId: detail.id,
        contentHash: detail.contentHash,
        installedAt: existing.installedFrom?.installedAt ?? appliedAt,
        ...(origin !== undefined ? { sourceKind: origin.sourceKind } : {}),
        ...(approvedRunCondition !== undefined ? { approvedRunCondition } : {}),
        ...(detail.automation.action.type === 'worktree_pipeline' &&
        detail.automation.action.pipeline.source === 'inline' &&
        effectiveBindings.bundledPipelineLocalId !== undefined
          ? {
              bundledPipelineLocalId: effectiveBindings.bundledPipelineLocalId,
              bundledPipelineContentHash:
                detail.automation.action.pipeline.pipelineContentHash,
            }
          : {}),
        ...packagedPipelineProvenance(
          detail.automation,
          localPipelineIds.value,
        ),
        capabilityPackage: detail.automation.capabilityPackage,
      },
    },
  };
}
