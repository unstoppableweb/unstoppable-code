import {
  settingsOnlyInOldFile,
  type UserEnvironmentFolders,
} from '@canopy/core-runtime/node/user-environment';
import { openCodeTurnWithholds } from '@canopy/core-runtime/node/agent/host-requests';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import {
  isClaudeFolderVariable,
  isClaudePluginFolders,
  isLentClaudeVariable,
  takesNoVariables,
  turnGetsVariables,
} from '@canopy/core-runtime/user-environment';
import { claudeFolderInSettings } from './claude-folder';

type SettingsEnvironment = Pick<
  UserEnvironmentInjectorPort,
  'prime' | 'resolve'
>;

export type OpenCodeSettingsReader = () => Promise<
  Readonly<Record<string, unknown>>
>;

interface BoundSettings {
  readonly settings: SettingsEnvironment;
  readonly folders: UserEnvironmentFolders;
  readonly openCodeSettings?: OpenCodeSettingsReader;
  onlyInOldFile: boolean | 'unread';
  openCodeWithholds?: (name: string) => boolean;
}

export interface SettingsTurn {
  readonly workspaceId: string;
  readonly agent: string | null;
  readonly givenNone: boolean;
  readonly appLends?: boolean;
  readonly inNamedFolder?: boolean;
}

let bound: BoundSettings | undefined;

export function bindSettingsEnvironment(
  settings: SettingsEnvironment,
  folders: UserEnvironmentFolders,
  openCodeSettings?: OpenCodeSettingsReader,
): () => void {
  const binding: BoundSettings = {
    settings,
    folders,
    ...(openCodeSettings && { openCodeSettings }),
    onlyInOldFile: 'unread',
  };
  bound = binding;
  void refreshSettingsEnvironment();
  return () => {
    if (bound === binding) bound = undefined;
  };
}

export async function refreshSettingsEnvironment(): Promise<void> {
  const binding = bound;
  if (!binding) return;
  binding.onlyInOldFile = await settingsOnlyInOldFile(binding.folders).catch(
    () => 'unread' as const,
  );
  const openCode = await binding.openCodeSettings?.().catch(() => undefined);
  if (openCode) binding.openCodeWithholds = openCodeTurnWithholds(openCode);
  else delete binding.openCodeWithholds;
  await binding.settings.prime().catch(() => undefined);
}

function getsVariables(
  agent: string | null,
  names: readonly string[],
): boolean {
  if (agent !== 'opencode' || names.length === 0)
    return turnGetsVariables(agent, names);
  const withholds = bound?.openCodeWithholds;
  return withholds !== undefined && !names.some(withholds);
}

function savedVariables(
  workspaceId: string,
): Readonly<Record<string, string>> | undefined {
  if (!bound) return {};
  if (bound.onlyInOldFile) return undefined;
  try {
    const { applied } = bound.settings.resolve({
      runtime: 'agent',
      workspaceId,
    });
    return applied;
  } catch {
    return undefined;
  }
}

const savedNames = (workspaceId: string): readonly string[] | undefined => {
  const saved = savedVariables(workspaceId);
  return saved && Object.keys(saved);
};

export const savedClaudeFolder = (workspaceId: string): string | undefined =>
  claudeFolderInSettings(savedVariables(workspaceId) ?? {});

export function needsLentVariables({
  workspaceId,
  agent,
}: Pick<SettingsTurn, 'workspaceId' | 'agent'>): boolean {
  return (
    agent === 'claude' &&
    savedNames(workspaceId)?.some(isLentClaudeVariable) === true
  );
}

export function turnMissesVariables({
  workspaceId,
  agent,
  givenNone,
  appLends = false,
  inNamedFolder = false,
}: SettingsTurn): boolean {
  if (takesNoVariables(agent)) return false;
  if (bound?.onlyInOldFile) return true;
  const saved = savedVariables(workspaceId);
  if (saved === undefined) return true;
  const names = Object.keys(saved);
  if (givenNone) return names.length > 0;
  if (agent === 'codex') return false;
  const placed = inNamedFolder || claudeFolderInSettings(saved) === undefined;
  return !getsVariables(
    agent,
    agent === 'claude'
      ? names.filter(
          (name) =>
            !(appLends && isLentClaudeVariable(name)) &&
            !(placed && isClaudeFolderVariable(name)) &&
            !isClaudePluginFolders(name),
        )
      : names,
  );
}

export function turnVariablesUnread({
  workspaceId,
  agent,
}: Pick<SettingsTurn, 'workspaceId' | 'agent'>): boolean {
  if (!bound || takesNoVariables(agent)) return false;
  if (bound.onlyInOldFile) return bound.onlyInOldFile === 'unread';
  const names = savedNames(workspaceId);
  return (
    names === undefined ||
    (agent === 'opencode' &&
      names.length > 0 &&
      bound.openCodeSettings !== undefined &&
      bound.openCodeWithholds === undefined)
  );
}

export async function readTurnVariables({
  workspaceId,
  agent,
}: Pick<SettingsTurn, 'workspaceId' | 'agent'>): Promise<
  'given' | 'withheld' | 'unreadable'
> {
  await refreshSettingsEnvironment();
  const names = savedNames(workspaceId);
  if (names === undefined) return 'unreadable';
  return getsVariables(agent, names) ? 'given' : 'withheld';
}
