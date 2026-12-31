import type {
  CommandHookAction,
  ChatHookAction,
  PipelineHookSource,
  PipelineHookAction,
  HookAction,
  HookValue,
  HookOverrides,
  HookInputMap,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';
import type { AgentModelConfig } from './types';
import { normalizeConfiguredPrompt } from '@canopy/protocol/configured-prompt-references';
import { APPROVAL_MODES } from '@canopy/execution-engine/types/approvals';
import {
  isChatTabPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';

export { isChatTabPluginSelections, normalizePluginSelections };
import { isThinkingLevel } from '@canopy/execution-engine/thinking';
import {
  codexSpeedFastMode,
  isCodexSpeed,
  readCodexSpeedRecord,
  withCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  getShareablePluginRefKey,
  normalizeShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import {
  compareIndexedNames,
  parseWorkspaceRepoScopedValue,
  titleCaseIdentifier,
} from './lib/scoped-config-utils';
import { BRAND } from '@canopy/brand/current';
import { brandEnvCandidates } from '@canopy/execution-engine/brand/env';
import { normalizeCommandShellDefinition } from './scripts';
import {
  HOOK_TRIGGER_DISPLAY_LABELS,
  hookTriggerIndex,
  isHookTriggerName,
  PR_HOOK_TRIGGERS,
  WORKTREE_HOOK_TRIGGERS,
  type HookScope,
  type HookTriggerName,
} from '@canopy/protocol/hook-triggers';

export type { HookScope, HookTriggerName };
export { isHookTriggerName };

export type {
  CommandHookAction,
  ChatHookAction,
  PipelineHookSource,
  PipelineHookAction,
  HookAction,
  HookValue,
  HookOverrides,
  HookInputMap,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';

export interface HookEnvVarDefinition {
  name: string;
  description: string;
}

const HOOK_ENV_SUFFIX_DEFINITIONS: HookEnvVarDefinition[] = [
  {
    name: 'WORKTREE_DATA_DIR',
    description: `Path to ${BRAND.displayName} data for the current worktree.`,
  },
  {
    name: 'WORKSPACE_ID',
    description: 'Project id for the current hook target.',
  },
  {
    name: 'WORKTREE_NAME',
    description: 'Animal-name id of the current worktree.',
  },
  {
    name: 'WORKTREE_PRECOMMIT_FAILURE_ERROR',
    description: `Underlying error text from a failed ${BRAND.displayName}-managed git commit.`,
  },
  {
    name: 'WORKTREE_PRECOMMIT_FAILURE_COMMIT_MESSAGE',
    description: `Commit message from the failed ${BRAND.displayName}-managed git commit attempt.`,
  },
  {
    name: 'WORKSPACE_CHILD_REPO_ID',
    description: 'Child repo id for project child-repo hooks when available.',
  },
  {
    name: 'PR_CURRENT_FILE',
    description: 'Path to the current PR snapshot JSON for this hook run.',
  },
  {
    name: 'PR_PREV_FILE',
    description: 'Path to the previous PR snapshot JSON when one exists.',
  },
  {
    name: 'PR_BRANCH',
    description: 'PR head branch name.',
  },
  {
    name: 'PR_BASE_BRANCH',
    description: 'PR base branch name.',
  },
  {
    name: 'PR_REPO_NAME',
    description: 'Repository name for the PR.',
  },
  {
    name: 'PR_REPO_OWNER',
    description: 'Repository owner or organization for the PR.',
  },
  {
    name: 'PR_NUMBER',
    description: 'Human-visible PR number.',
  },
  {
    name: 'PR_ID',
    description: 'Alias for the human-visible PR number.',
  },
  {
    name: 'PR_URL',
    description: 'GitHub URL for the PR.',
  },
  {
    name: 'PR_QUEUE_ENTRY_ID',
    description:
      'Merge queue entry id: the new entry when the PR enters the queue, the entry it left when removed.',
  },
  {
    name: 'PR_QUEUE_REMOVAL_REASON',
    description:
      'GitHub reason the PR was removed from the merge queue, such as failed_checks. Empty when GitHub reported none.',
  },
];

export const HOOK_ENV_VAR_DEFINITIONS: HookEnvVarDefinition[] =
  HOOK_ENV_SUFFIX_DEFINITIONS.flatMap((definition) =>
    brandEnvCandidates(definition.name).map((name, index) => ({
      name,
      description:
        index === 0
          ? definition.description
          : `${definition.description} Legacy compatibility alias.`,
    })),
  );

export const HOOK_ENV_VISIBLE_VAR_DEFINITIONS: HookEnvVarDefinition[] =
  HOOK_ENV_SUFFIX_DEFINITIONS.map((definition) => ({
    name: brandEnvCandidates(definition.name)[0] ?? definition.name,
    description: definition.description,
  }));

const SUPPORTED_HOOK_ENV_VAR_NAMES = new Set(
  HOOK_ENV_VAR_DEFINITIONS.map((definition) => definition.name),
);

const SUPPORTED_HOOK_PROMPT_VAR_NAMES = new Set<string>([
  ...Array.from(SUPPORTED_HOOK_ENV_VAR_NAMES),
  'CONDUCTOR_WORKSPACE_NAME',
]);

export const SUPPORTED_PR_HOOK_TRIGGERS = [
  ...PR_HOOK_TRIGGERS,
] satisfies readonly [HookTriggerName, ...HookTriggerName[]];

export const SUPPORTED_WORKTREE_HOOK_TRIGGERS = [
  ...WORKTREE_HOOK_TRIGGERS,
] satisfies readonly [HookTriggerName, ...HookTriggerName[]];

export const SUPPORTED_HOOK_TRIGGERS = [
  ...SUPPORTED_WORKTREE_HOOK_TRIGGERS,
  ...SUPPORTED_PR_HOOK_TRIGGERS,
] satisfies readonly [HookTriggerName, ...HookTriggerName[]];

export function compareTriggerNames(left: string, right: string): number {
  return compareIndexedNames(left, right, hookTriggerIndex);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeTriggerName(
  value: string | undefined,
): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeLenientHookPlugins(
  value: unknown,
): ShareablePluginRef[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const seen = new Set<string>();
  const normalized: ShareablePluginRef[] = [];

  for (const rawEntry of value) {
    try {
      const ref = normalizeShareablePluginRef(rawEntry);
      const key = getShareablePluginRefKey(ref);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      normalized.push(ref);
    } catch {}
  }

  return normalized.length > 0 ? normalized : undefined;
}

export function normalizeHookValue(
  value: HookAction[] | null | undefined,
): HookAction[] | null | undefined {
  if (value === null) {
    return null;
  }
  if (value === undefined) {
    return undefined;
  }
  const valid = value.flatMap((action): HookAction[] => {
    if (action.type === 'command') {
      if (typeof action.command !== 'string') {
        return [];
      }

      const command = action.command.trim();
      if (command.length === 0) {
        return [];
      }
      const normalized: CommandHookAction = { type: 'command', command };
      const shell = normalizeCommandShellDefinition(action.shell);
      if (shell !== undefined) {
        normalized.shell = shell;
      }
      if (action.interactive === true) {
        normalized.interactive = true;
      }
      return [normalized];
    }

    if (action.type === 'chat') {
      if (typeof action.prompt !== 'string') {
        return [];
      }

      const prompt = action.prompt.trim();
      if (prompt.length === 0) {
        return [];
      }

      const normalized: ChatHookAction = {
        type: 'chat',
        prompt,
      };
      if (action.promptReferences !== undefined) {
        try {
          const configured = normalizeConfiguredPrompt(
            action.prompt,
            action.promptReferences,
          );
          normalized.promptReferences = configured.promptReferences;
        } catch {
          return [];
        }
      }
      if (typeof action.planMode === 'boolean') {
        normalized.planMode = action.planMode;
      }

      if (action.localPluginSelectionOverlay === true) {
        normalized.localPluginSelectionOverlay = true;
      }
      if (typeof action.localPluginSelectionOverlayKey === 'string') {
        const overlayKey = action.localPluginSelectionOverlayKey.trim();
        if (overlayKey.length > 0) {
          normalized.localPluginSelectionOverlayKey = overlayKey;
        }
      }

      if (typeof action.model === 'string') {
        const model = action.model.trim();
        if (model.length > 0) {
          normalized.model = model;
        }
      }

      const modelConfig: AgentModelConfig = {};
      if (
        typeof action.modelConfig?.thinkingLevel === 'string' &&
        isThinkingLevel(action.modelConfig.thinkingLevel)
      ) {
        modelConfig.thinkingLevel = action.modelConfig.thinkingLevel;
      } else if (
        typeof action.thinking === 'string' &&
        isThinkingLevel(action.thinking)
      ) {
        modelConfig.thinkingLevel = action.thinking;
      }
      const chatSpeed: unknown = action.modelConfig?.speed;
      if (isCodexSpeed(chatSpeed)) {
        modelConfig.speed = chatSpeed;
        modelConfig.fastMode = codexSpeedFastMode(chatSpeed);
      } else if (typeof action.modelConfig?.fastMode === 'boolean') {
        modelConfig.fastMode = action.modelConfig.fastMode;
      } else if (typeof action.codexFastMode === 'boolean') {
        modelConfig.fastMode = action.codexFastMode;
      }
      if (Object.keys(modelConfig).length > 0) {
        normalized.modelConfig = modelConfig;
      }

      if (
        typeof action.approvalMode === 'string' &&
        APPROVAL_MODES.includes(action.approvalMode)
      ) {
        normalized.approvalMode = action.approvalMode;
      }

      if (typeof action['if-command'] === 'string') {
        const ifCommand = action['if-command'].trim();
        if (ifCommand.length > 0) {
          normalized['if-command'] = ifCommand;
        }
      }

      const normalizedPlugins = normalizeLenientHookPlugins(action.plugins);
      if (normalizedPlugins) {
        normalized.plugins = normalizedPlugins;
      }

      if (isChatTabPluginSelections(action.pluginSelections)) {
        const pluginSelections = normalizePluginSelections(
          action.pluginSelections,
        );
        if (
          pluginSelections.collectionIds.length > 0 ||
          pluginSelections.skillRefs.length > 0 ||
          pluginSelections.pluginRefs.length > 0 ||
          (pluginSelections.mcpServerRefs?.length ?? 0) > 0
        ) {
          normalized.pluginSelections = pluginSelections;
        }
      }

      if (action.allowChatConcurrency === true) {
        normalized.allowChatConcurrency = true;
      }

      if (action.autoArchive === true) {
        normalized.autoArchive = true;
      }

      if (typeof action.executionContext === 'string')
        normalized.executionContext = action.executionContext;
      if (action.localExecutionContextOverlay === true)
        normalized.localExecutionContextOverlay = true;

      return [normalized];
    }

    if (action.type === 'pipeline') {
      if (!isPipelineHookSource(action.source)) {
        return [];
      }

      if (typeof action.id !== 'string') {
        return [];
      }
      const id = action.id.trim();
      if (id.length === 0) {
        return [];
      }

      const normalized: PipelineHookAction = {
        type: 'pipeline',
        source: action.source,
        id,
      };

      if (typeof action.executionContext === 'string')
        normalized.executionContext = action.executionContext;
      if (action.localExecutionContextOverlay === true)
        normalized.localExecutionContextOverlay = true;
      const normalizedInputs = normalizePipelineHookInputs(action.inputs);
      if (normalizedInputs) {
        normalized.inputs = normalizedInputs;
      }

      const pipelineSpeed = readCodexSpeedRecord(
        action.modelConfig,
        action.codexFastMode,
      );
      if (pipelineSpeed === 'ultrafast') {
        normalized.modelConfig = withCodexSpeed(undefined, pipelineSpeed);
      } else if (pipelineSpeed !== undefined) {
        normalized.modelConfig = {
          fastMode: codexSpeedFastMode(pipelineSpeed),
        };
      }

      if (action.allowPipelineConcurrency === true) {
        normalized.allowPipelineConcurrency = true;
      }

      return [normalized];
    }

    return [];
  });
  return valid.length > 0 ? valid : undefined;
}

export function pipelineHookUnsupportedSpeedError(
  action: Pick<PipelineHookAction, 'modelConfig' | 'codexFastMode'>,
): string | undefined {
  return readCodexSpeedRecord(action.modelConfig, action.codexFastMode) ===
    'ultrafast'
    ? 'Workflow hooks do not support Ultra fast. Choose Regular or Fast.'
    : undefined;
}

export function getChatHookActionOverlayKey(action: ChatHookAction): string {
  return `chat:${action.prompt.trim()}`;
}

const PIPELINE_HOOK_SOURCES: readonly PipelineHookSource[] = [
  'bundled',
  'local',
  'project',
  'curated',
];

function isPipelineHookSource(value: unknown): value is PipelineHookSource {
  return (
    typeof value === 'string' &&
    PIPELINE_HOOK_SOURCES.some((source) => source === value)
  );
}

function normalizePipelineHookInputs(
  value: unknown,
): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const entries: Array<[string, string]> = [];
  for (const [rawKey, rawValue] of Object.entries(value)) {
    if (typeof rawKey !== 'string') {
      continue;
    }
    const key = rawKey.trim();
    if (key.length === 0) {
      continue;
    }
    if (typeof rawValue !== 'string') {
      continue;
    }
    entries.push([key, rawValue]);
  }

  if (entries.length === 0) {
    return undefined;
  }

  entries.sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey));
  return Object.fromEntries(entries);
}

export function normalizeHookInputMap(
  hooks: HookInputMap | HookOverrides | undefined,
): HookOverrides | undefined {
  if (!hooks) {
    return undefined;
  }

  const normalizedEntries: Array<[string, HookValue]> = [];
  for (const [rawName, rawValue] of Object.entries(hooks)) {
    const triggerName = normalizeTriggerName(rawName);
    if (!triggerName) {
      continue;
    }
    const hookValue = normalizeHookValue(rawValue);
    if (hookValue === undefined) {
      continue;
    }
    normalizedEntries.push([triggerName, hookValue]);
  }

  normalizedEntries.sort((left, right) => {
    return compareTriggerNames(left[0], right[0]);
  });

  if (normalizedEntries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(normalizedEntries);
}

export function createHookKey(
  scope: HookScope,
  triggerName: string,
  repoId?: string,
): string {
  if (scope === 'workspace-root') {
    return `workspace-root:${triggerName}`;
  }

  if (scope === 'workspace-repo') {
    if (!repoId) {
      throw new Error('repoId is required for workspace-repo hook keys');
    }
    return `workspace-repo:${repoId}:${triggerName}`;
  }

  return `project:${triggerName}`;
}

export function parseHookKey(
  hookKey: string,
): { scope: HookScope; triggerName: string; repoId?: string } | null {
  if (hookKey.startsWith('project:')) {
    const triggerName = hookKey.slice('project:'.length);
    if (triggerName.length === 0) {
      return null;
    }
    return {
      scope: 'project',
      triggerName,
    };
  }

  if (hookKey.startsWith('workspace-root:')) {
    const triggerName = hookKey.slice('workspace-root:'.length);
    if (triggerName.length === 0) {
      return null;
    }
    return {
      scope: 'workspace-root',
      triggerName,
    };
  }

  if (hookKey.startsWith('workspace-repo:')) {
    const parsed = parseWorkspaceRepoScopedValue(hookKey, 'workspace-repo:');
    if (!parsed) {
      return null;
    }
    return {
      scope: 'workspace-repo',
      repoId: parsed.repoId,
      triggerName: parsed.scopedValue,
    };
  }

  return null;
}

export interface RunnableHookEntry {
  triggerName: string;
  actions: HookAction[];
}

export function listRunnableHooks(
  hooks: HookOverrides | undefined,
): RunnableHookEntry[] {
  if (!hooks) {
    return [];
  }

  const entries: RunnableHookEntry[] = [];
  for (const [triggerName, hookValue] of Object.entries(hooks)) {
    if (!Array.isArray(hookValue) || hookValue.length === 0) {
      continue;
    }
    entries.push({
      triggerName,
      actions: hookValue,
    });
  }

  entries.sort((left, right) =>
    compareTriggerNames(left.triggerName, right.triggerName),
  );
  return entries;
}

export function getHookTriggerDisplayName(triggerName: string): string {
  if (isHookTriggerName(triggerName)) {
    return HOOK_TRIGGER_DISPLAY_LABELS[triggerName];
  }

  return titleCaseIdentifier(triggerName);
}

export function getHookActionLabel(action: HookAction): string {
  if (action.type === 'command') {
    return action.command;
  }

  if (action.type === 'pipeline') {
    return `Workflow: ${action.source}/${action.id}`;
  }

  const [firstLine = action.prompt] = action.prompt
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return action['if-command']
    ? `Chat: ${firstLine} [if-command]`
    : `Chat: ${firstLine}`;
}

export function createCommandHookEnvVarToken(name: string): string {
  return `$${name}`;
}

export function createPromptHookEnvVarToken(name: string): string {
  return `{{${name}}}`;
}

export function interpolateHookTemplate(
  value: string,
  env: Record<string, string | undefined>,
): string {
  return value.replace(
    /\{\{\s*([A-Z0-9_]+)\s*\}\}/g,
    (match: string, variableName: string): string => {
      if (!SUPPORTED_HOOK_PROMPT_VAR_NAMES.has(variableName)) {
        return match;
      }

      return env[variableName] ?? '';
    },
  );
}

export function interpolateHookPrompt(
  prompt: string,
  env: Record<string, string | undefined>,
): string {
  return interpolateHookTemplate(prompt, env);
}
