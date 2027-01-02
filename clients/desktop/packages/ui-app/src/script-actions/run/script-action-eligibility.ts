import type { CanopyCapabilities } from '@canopy/app-core';
import type { ScriptAction } from '@canopy/protocol/script-actions';
import { SINGLE_REPOSITORY_TARGET_ID } from '../typeahead/invocation';

export type ScriptActionRunVia = 'pin' | 'shortcut';

export type ScriptActionRunErrorCode =
  | 'unsupported'
  | 'inactive'
  | 'not-found'
  | 'stale'
  | 'not-approved'
  | 'unavailable'
  | 'shortcut-conflict'
  | 'status-unavailable';

const DEFAULT_MESSAGES: Record<ScriptActionRunErrorCode, string> = {
  unsupported: "Scripts can't run in a terminal here.",
  inactive: 'Open this worktree to run its scripts.',
  'not-found': 'This script is no longer available.',
  stale: 'This script changed. Review it, then run it again.',
  'not-approved': 'Review this script before running it.',
  unavailable: "This script can't run here.",
  'shortcut-conflict': 'This shortcut is already used.',
  'status-unavailable':
    "Couldn't check whether this script is still running. Try again.",
};

export class ScriptActionRunError extends Error {
  readonly code: ScriptActionRunErrorCode;
  declare readonly cause: unknown;

  constructor(
    code: ScriptActionRunErrorCode,
    message?: string,
    cause?: unknown,
  ) {
    super(message ?? DEFAULT_MESSAGES[code]);
    this.name = 'ScriptActionRunError';
    this.code = code;
    this.cause = cause;
  }
}

export function scriptActionExecutionSupported(
  capabilities: Pick<CanopyCapabilities, 'scriptActions' | 'terminalPty'>,
): boolean {
  return (
    capabilities.scriptActions === true && capabilities.terminalPty === true
  );
}

export function scriptActionRunBlock(
  action: ScriptAction,
  via: ScriptActionRunVia,
): ScriptActionRunError | null {
  if (action.status !== 'approved')
    return new ScriptActionRunError('not-approved');
  if (action.unavailableReason !== undefined)
    return new ScriptActionRunError('unavailable', action.unavailableReason);
  if (via === 'shortcut' && action.shortcutConflict !== undefined)
    return new ScriptActionRunError(
      'shortcut-conflict',
      action.shortcutConflict,
    );
  return null;
}

export function isRunnablePinnedScriptAction(action: ScriptAction): boolean {
  return action.pinned && scriptActionRunBlock(action, 'pin') === null;
}

export interface ResolvedScriptActionTarget {
  readonly selectedRepoId?: string;
  readonly relativeCwd: string | null;
  readonly targetKey: string;
}

export function resolveScriptActionTarget(
  action: Pick<ScriptAction, 'target' | 'packagePath'>,
  selectedRepoId: string | null | undefined,
): ResolvedScriptActionTarget {
  const relativeCwd =
    action.packagePath === null || action.packagePath === ''
      ? null
      : action.packagePath;
  const target = action.target;
  if (target.kind === 'repository')
    return {
      ...(target.repoId === SINGLE_REPOSITORY_TARGET_ID
        ? {}
        : { selectedRepoId: target.repoId }),
      relativeCwd,
      targetKey: `repository:${target.repoId}`,
    };
  if (
    target.kind === 'selected-repository' &&
    typeof selectedRepoId === 'string' &&
    selectedRepoId !== ''
  )
    return {
      selectedRepoId,
      relativeCwd,
      targetKey: `selected:${selectedRepoId}`,
    };
  return {
    relativeCwd,
    targetKey:
      target.kind === 'workspace-root' ? 'workspace-root' : 'selected:',
  };
}
