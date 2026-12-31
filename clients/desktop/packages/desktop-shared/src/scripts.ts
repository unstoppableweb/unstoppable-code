import { BRAND } from '@canopy/brand/current';
import { brandEnvCandidates } from '@canopy/execution-engine/brand/env';
import {
  compareScriptNames,
  isLifecycleScriptName,
  isScriptDefinition,
  type CommandShellDefinition,
  type ScriptDefinition,
  type ScriptDevServerPattern,
  type ScriptLifecyclePhase,
  type ScriptOverrides,
} from '@canopy/protocol/scripts';

export * from '@canopy/protocol/scripts';
export {
  createScriptKey,
  parseScriptKey,
} from '@canopy/execution-engine/lib/script-keys';

export interface ScriptEnvVarDefinition {
  name: string;
  description: string;
}

export interface RunnableScriptEntry {
  name: string;
  command: string;
  lifecycle: ScriptLifecyclePhase | 'custom';
  timeoutSeconds?: number | null;
  devServerPattern?: ScriptDevServerPattern;
  shell?: CommandShellDefinition;
  interactive?: boolean;
}

const SCRIPT_ENV_SUFFIX_DEFINITIONS: ScriptEnvVarDefinition[] = [
  {
    name: 'WORKSPACE_ID',
    description: 'Project id for the current script target.',
  },
  {
    name: 'WORKTREE_NAME',
    description: 'Animal-name id of the current worktree.',
  },
  {
    name: 'WORKTREE_DATA_DIR',
    description: `Path to ${BRAND.displayName} data for the current worktree.`,
  },
  {
    name: 'WORKSPACE_CHILD_REPO_ID',
    description: 'Child repo id for project child-repo scripts when available.',
  },
];

export const SCRIPT_ENV_VAR_DEFINITIONS: ScriptEnvVarDefinition[] =
  SCRIPT_ENV_SUFFIX_DEFINITIONS.flatMap((definition) =>
    brandEnvCandidates(definition.name).map((name, index) => ({
      name,
      description:
        index === 0
          ? definition.description
          : `${definition.description} Legacy compatibility alias.`,
    })),
  );

export const SCRIPT_ENV_VISIBLE_VAR_DEFINITIONS: ScriptEnvVarDefinition[] =
  SCRIPT_ENV_SUFFIX_DEFINITIONS.map((definition) => ({
    name: brandEnvCandidates(definition.name)[0] ?? definition.name,
    description: definition.description,
  }));

export function shouldRefreshDiscoveryAfterScriptLifecycle(
  lifecycle: ScriptLifecyclePhase | 'custom',
): boolean {
  return (
    lifecycle === 'before-setup' ||
    lifecycle === 'setup' ||
    lifecycle === 'after-setup'
  );
}

export function normalizeScriptValue(
  value: string | null | undefined,
): string | null | undefined {
  if (value === null) {
    return null;
  }
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function getScriptDefinition(
  scripts: ScriptOverrides | undefined,
  scriptName: string,
): ScriptDefinition | undefined {
  const value = scripts?.[scriptName];
  if (typeof value === 'string') {
    return { command: value };
  }
  if (isScriptDefinition(value)) {
    return value;
  }
  return undefined;
}

export function getScriptCommand(
  scripts: ScriptOverrides | undefined,
  scriptName: string,
): string | undefined {
  const value = scripts?.[scriptName];
  if (typeof value === 'string') {
    return value;
  }
  if (isScriptDefinition(value)) {
    return value.command;
  }
  return undefined;
}

export function getScriptTimeoutSeconds(
  scripts: ScriptOverrides | undefined,
  scriptName: string,
): number | null | undefined {
  const value = scripts?.[scriptName];
  if (isScriptDefinition(value)) {
    return value.timeoutSeconds;
  }
  return undefined;
}

export function getScriptDevServerPattern(
  scripts: ScriptOverrides | undefined,
  scriptName: string,
): ScriptDevServerPattern | undefined {
  const value = scripts?.[scriptName];
  if (isScriptDefinition(value)) {
    return value.devServerPattern;
  }
  return undefined;
}

export function getScriptShellDefinition(
  scripts: ScriptOverrides | undefined,
  scriptName: string,
): CommandShellDefinition | undefined {
  const value = scripts?.[scriptName];
  if (isScriptDefinition(value)) {
    return value.shell;
  }
  return undefined;
}

export function getScriptInteractive(
  scripts: ScriptOverrides | undefined,
  scriptName: string,
): boolean {
  const value = scripts?.[scriptName];
  return isScriptDefinition(value) && value.interactive === true;
}

export function listRunnableScripts(
  scripts: ScriptOverrides | undefined,
): RunnableScriptEntry[] {
  if (!scripts) {
    return [];
  }

  const runnableEntries: RunnableScriptEntry[] = [];
  for (const [scriptName, scriptValue] of Object.entries(scripts)) {
    let command: string | undefined;
    let timeoutSeconds: number | null | undefined;
    let devServerPattern: ScriptDevServerPattern | undefined;
    let shell: CommandShellDefinition | undefined;
    let interactive: boolean | undefined;
    if (typeof scriptValue === 'string') {
      command = scriptValue;
    } else if (isScriptDefinition(scriptValue)) {
      command = scriptValue.command;
      timeoutSeconds = scriptValue.timeoutSeconds;
      devServerPattern = scriptValue.devServerPattern;
      shell = scriptValue.shell;
      interactive = scriptValue.interactive;
    } else {
      continue;
    }
    if (!command) {
      continue;
    }
    const entry: RunnableScriptEntry = {
      name: scriptName,
      command,
      lifecycle: isLifecycleScriptName(scriptName) ? scriptName : 'custom',
    };
    if (timeoutSeconds !== undefined) {
      entry.timeoutSeconds = timeoutSeconds;
    }
    if (devServerPattern !== undefined) {
      entry.devServerPattern = devServerPattern;
    }
    if (shell !== undefined) {
      entry.shell = shell;
    }
    if (interactive === true) {
      entry.interactive = true;
    }
    runnableEntries.push(entry);
  }

  runnableEntries.sort((left, right) =>
    compareScriptNames(left.name, right.name),
  );
  return runnableEntries;
}

export function createScriptEnvVarToken(name: string): string {
  return `$${name}`;
}
