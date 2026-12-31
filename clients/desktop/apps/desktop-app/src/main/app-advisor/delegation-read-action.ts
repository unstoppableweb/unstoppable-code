import type { AppAdvisorAction } from '@canopy/desktop-shared/types';

export type DelegationReadAction = Extract<
  AppAdvisorAction,
  {
    type:
      | 'delegation.tree'
      | 'delegation.roots'
      | 'delegation.transcript'
      | 'delegation.worktree_summary'
      | 'delegation.read_changes';
  }
>;

export function isDelegationReadAction(
  action: AppAdvisorAction,
): action is DelegationReadAction {
  return [
    'delegation.tree',
    'delegation.roots',
    'delegation.transcript',
    'delegation.worktree_summary',
    'delegation.read_changes',
  ].includes(action.type);
}
