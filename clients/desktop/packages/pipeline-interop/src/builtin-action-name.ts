export const BUNDLED_ACTION_NAMES: ReadonlySet<string> = new Set([
  'agent-loop',
  'agent-prompt',
  'agent-resume',
  'browser-actions',
  'coder',
  'comms-setup',
  'complexity-assessor',
  'condenser',
  'context-discovery',
  'create-bot-entry',
  'create-project-entry',
  'create-worktree',
  'discover-review-tracks',
  'discovery',
  'find-tickets',
  'gather-linear-context',
  'git-commit-push',
  'git-workspace-details',
  'github-create-pr',
  'github-fetch-branch-pr',
  'github-post-review-comment',
  'github-publish-review',
  'greenfield-detection',
  'hello-world-js',
  'hello-world-py',
  'hello-world-ts',
  'historical-context',
  'http-request',
  'memory',
  'memory-read',
  'memory-write',
  'move-to-group',
  'notify',
  'parallel-agents',
  'phase-compaction',
  'pipeline-report',
  'plan-path-validation',
  'plan-validation',
  'plan-with-review',
  'planner',
  'qa-fixer',
  'qa-reviewer',
  'quality-gate',
  'read-linear-ticket',
  'read-ticket',
  'request-input',
  'requirements-from-task',
  'requirements-interactive',
  'router',
  'run-pipeline',
  'send-agent-message',
  'spec-critic',
  'spec-gatherer',
  'spec-quick',
  'spec-researcher',
  'spec-validation',
  'spec-writer',
  'wait-for-agent-reply',
]);

const BUILTIN_SCOPE = /^\s*builtin\s*[\\/]/i;
const EXACT_BUILTIN_ACTION = /^builtin\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;

export function builtinActionName(uses: string): string | null | undefined {
  if (!BUILTIN_SCOPE.test(uses)) return undefined;
  return EXACT_BUILTIN_ACTION.exec(uses)?.[1] ?? null;
}

export function isUnmatchedBuiltinAction(uses: string): boolean {
  const name = builtinActionName(uses);
  return (
    name === null || (name !== undefined && !BUNDLED_ACTION_NAMES.has(name))
  );
}

export function unmatchedBuiltinActionMessage(uses: string): string {
  return `"${uses}" doesn't match the name of a bundled action. The spelling must match exactly, as in builtin/run-pipeline.`;
}
