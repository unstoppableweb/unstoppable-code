import type { PipelinePackageDismissalScope } from '@canopy/protocol/canopy-core';

export function pipelinePackageDismissalScopeKey(
  scope: PipelinePackageDismissalScope,
): string {
  if ('worktree' in scope) {
    const { projectId, worktreeId, repoId } = scope.worktree;
    const prefix = `worktree:${projectId}:${worktreeId}:${repoId ?? ''}:`;
    if ('pipeline' in scope) {
      const inner =
        'pipelineId' in scope.pipeline
          ? scope.pipeline.pipelineId
          : scope.pipeline.draftHash;
      return `${prefix}${inner}`;
    }
    if ('automation' in scope) {
      const inner =
        'automationId' in scope.automation
          ? `automation:${scope.automation.automationId}`
          : scope.automation.draftHash;
      return `${prefix}${inner}`;
    }
    return `${prefix}skill:${scope.skill.sourceId}:${scope.skill.skillName}`;
  }
  if ('pipelineId' in scope) return scope.pipelineId;
  if ('draftHash' in scope) return scope.draftHash;
  if ('automationId' in scope) return `automation:${scope.automationId}`;
  if ('skill' in scope)
    return `skill:${scope.skill.sourceId}:${scope.skill.skillName}`;
  return `${scope.subject.kind}:${scope.subject.id}`;
}
