import type { CoreWorkspaceHooksUpdateParams } from '@canopy/protocol/canopy-core';
import type {
  HookAction,
  HookInputMap,
} from '../../workspace/workspace-config-types';
import {
  ScriptHookSettingsRefusedError,
  type WorkspaceHooksChange,
} from './settings';

type WireHookMap = NonNullable<
  Extract<
    CoreWorkspaceHooksUpdateParams['change'],
    { kind: 'replace' }
  >['hooks']
>;

export type StoredHookActionGuard = (action: unknown) => action is HookAction;

/**
 * A wire hook map as the desktop stores it. An action the stored read would
 * drop is refused before any key is used, as Electron main's host refuses it.
 */
function hookMap(
  map: WireHookMap | undefined,
  isStoredHookAction: StoredHookActionGuard,
): HookInputMap | undefined {
  if (map === undefined) return undefined;
  const hooks: HookInputMap = {};
  for (const [trigger, actions] of Object.entries(map)) {
    if (actions === null) {
      hooks[trigger] = null;
      continue;
    }
    const stored: HookAction[] = [];
    for (const action of actions) {
      if (!isStoredHookAction(action))
        throw new ScriptHookSettingsRefusedError(
          'invalid-request',
          'A hook action is not valid.',
        );
      stored.push(action);
    }
    hooks[trigger] = stored;
  }
  return hooks;
}

export function hooksChange(
  change: CoreWorkspaceHooksUpdateParams['change'],
  isStoredHookAction: StoredHookActionGuard,
): WorkspaceHooksChange {
  return change.kind === 'replace'
    ? { kind: 'replace', hooks: hookMap(change.hooks, isStoredHookAction) }
    : {
        kind: 'repositories',
        repos: change.repos.map((repo) => ({
          repoId: repo.repoId,
          hooks: hookMap(repo.hooks, isStoredHookAction),
        })),
      };
}
