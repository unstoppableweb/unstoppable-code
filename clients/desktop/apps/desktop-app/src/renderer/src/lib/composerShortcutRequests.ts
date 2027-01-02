import type { ComposerAction } from './composerCommands';

export const OPEN_WORKSPACE_PICKER_EVENT = 'canopy:open-workspace-picker';
export const OPEN_MODEL_PICKER_EVENT = 'canopy:open-model-picker';
export const CYCLE_EFFORT_LEVEL_EVENT = 'canopy:cycle-effort-level';
export const DICTATION_PRESS_EVENT = 'canopy:dictation-press';
export const DICTATION_RELEASE_EVENT = 'canopy:dictation-release';

export interface ComposerChatScope {
  scope: 'chat';
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ComposerHomeScope {
  scope: 'home';
  composerId?: string;
}

export type ComposerShortcutScope = ComposerChatScope | ComposerHomeScope;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isComposerHomeScope(value: unknown): boolean {
  return isRecord(value) && value.scope === 'home';
}

export function isComposerChatScope(
  value: unknown,
  target: Omit<ComposerChatScope, 'scope'>,
): boolean {
  return (
    isRecord(value) &&
    value.scope === 'chat' &&
    value.projectId === target.projectId &&
    value.worktreeId === target.worktreeId &&
    value.chatId === target.chatId
  );
}

function dispatch(eventName: string, detail: ComposerShortcutScope): boolean {
  const event = new CustomEvent(eventName, { cancelable: true, detail });
  document.dispatchEvent(event);
  return event.defaultPrevented;
}

export function requestWorkspacePickerOpen(): boolean {
  return dispatch(OPEN_WORKSPACE_PICKER_EVENT, { scope: 'home' });
}

export function requestModelPickerOpen(scope: ComposerShortcutScope): boolean {
  return dispatch(OPEN_MODEL_PICKER_EVENT, scope);
}

export function requestEffortLevelCycle(scope: ComposerShortcutScope): boolean {
  return dispatch(CYCLE_EFFORT_LEVEL_EVENT, scope);
}

export function requestDictationPress(scope: ComposerShortcutScope): boolean {
  return dispatch(DICTATION_PRESS_EVENT, scope);
}

export function requestDictationRelease(
  scope: ComposerShortcutScope,
  heldMs: number,
): void {
  document.dispatchEvent(
    new CustomEvent(DICTATION_RELEASE_EVENT, {
      detail: { ...scope, heldMs },
    }),
  );
}

export function readDictationHeldMs(detail: unknown): number {
  return isRecord(detail) && typeof detail.heldMs === 'number'
    ? detail.heldMs
    : 0;
}

export const PROMPT_STASH_EVENT = 'canopy:prompt-stash';

export function requestPromptStash(scope: ComposerChatScope): boolean {
  return dispatch(PROMPT_STASH_EVENT, scope);
}

export const COMPOSER_ACTION_EVENT = 'canopy:composer-action';
export function requestComposerAction(
  scope: ComposerShortcutScope,
  action: ComposerAction,
): boolean {
  const event = new CustomEvent(COMPOSER_ACTION_EVENT, {
    cancelable: true,
    detail: { ...scope, action },
  });
  document.dispatchEvent(event);
  return event.defaultPrevented;
}
