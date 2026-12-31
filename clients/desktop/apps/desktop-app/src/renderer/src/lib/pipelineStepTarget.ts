import type { PipelineRunTarget } from '@canopy/execution-engine/types/pipeline';

export type StepTargetScope = 'inherit' | 'global' | 'directory' | 'worktree';

export interface StepTargetFormState {
  scope: StepTargetScope;
  path: string;
  workspaceId: string;
  worktreeId: string;
}

export const TARGET_SCOPE_OPTIONS: readonly {
  readonly value: StepTargetScope;
  readonly label: string;
}[] = [
  { value: 'inherit', label: 'Inherit' },
  { value: 'global', label: 'Global' },
  { value: 'directory', label: 'Directory' },
  { value: 'worktree', label: 'Worktree' },
];

export function parseStepTargetScope(
  value: string,
): StepTargetScope | undefined {
  return TARGET_SCOPE_OPTIONS.find((option) => option.value === value)?.value;
}

export const EMPTY_TARGET_FORM: StepTargetFormState = {
  scope: 'inherit',
  path: '',
  workspaceId: '',
  worktreeId: '',
};

export function readStepTargetForm(
  target: PipelineRunTarget | undefined,
): StepTargetFormState {
  if (!target) {
    return { ...EMPTY_TARGET_FORM };
  }
  switch (target.scope) {
    case 'inherit':
      return { ...EMPTY_TARGET_FORM, scope: 'inherit' };
    case 'global':
      return { ...EMPTY_TARGET_FORM, scope: 'global' };
    case 'directory':
      return {
        ...EMPTY_TARGET_FORM,
        scope: 'directory',
        path: target.path ?? '',
      };
    case 'worktree': {
      return {
        ...EMPTY_TARGET_FORM,
        scope: 'worktree',
        workspaceId: target.workspace_id,
        worktreeId: target.worktree.id,
      };
    }
  }
}

export function buildStepTargetFromForm(
  form: StepTargetFormState,
): PipelineRunTarget {
  switch (form.scope) {
    case 'inherit':
      return { scope: 'inherit' };
    case 'global':
      return { scope: 'global' };
    case 'directory':
      return form.path !== ''
        ? { scope: 'directory', path: form.path }
        : { scope: 'directory' };
    case 'worktree':
      return {
        scope: 'worktree',
        workspace_id: form.workspaceId,
        worktree: { id: form.worktreeId },
      };
  }
}

export function withStepTarget<T extends { target?: PipelineRunTarget }>(
  step: T,
  target: PipelineRunTarget,
): T {
  return { ...step, target };
}
