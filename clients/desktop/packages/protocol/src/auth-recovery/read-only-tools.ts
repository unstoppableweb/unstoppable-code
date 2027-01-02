export const AUTO_RESUME_READ_ONLY_TOOL_VERBS: readonly string[] = [
  'check',
  'count',
  'describe',
  'explain',
  'fetch',
  'find',
  'get',
  'inspect',
  'list',
  'lookup',
  'preview',
  'query',
  'read',
  'retrieve',
  'search',
  'show',
  'summarize',
  'view',
];

export const AUTO_RESUME_COMPOUND_MARKER_TOKENS: readonly string[] = [
  'and',
  'or',
  'then',
  'plus',
  'away',
  'back',
  'down',
  'in',
  'off',
  'out',
  'up',
];

export const AUTO_RESUME_MUTATION_TOKENS: readonly string[] = [
  'ack',
  'acknowledge',
  'add',
  'apply',
  'approve',
  'archive',
  'assign',
  'cancel',
  'charge',
  'claim',
  'clear',
  'close',
  'commit',
  'confirm',
  'create',
  'delete',
  'deploy',
  'dismiss',
  'draft',
  'duplicate',
  'edit',
  'escalate',
  'execute',
  'export',
  'forward',
  'grant',
  'import',
  'install',
  'invite',
  'label',
  'mark',
  'merge',
  'move',
  'patch',
  'pay',
  'post',
  'promote',
  'provision',
  'publish',
  'purchase',
  'purge',
  'put',
  'react',
  'refund',
  'remove',
  'rename',
  'reply',
  'replace',
  'reset',
  'restore',
  'revert',
  'revoke',
  'run',
  'save',
  'schedule',
  'send',
  'set',
  'share',
  'start',
  'stop',
  'submit',
  'sync',
  'terminate',
  'transfer',
  'trash',
  'trigger',
  'uninstall',
  'unlabel',
  'unlink',
  'unshare',
  'update',
  'upload',
  'write',
];

function normalizeToolSegment(tool: string): string[] {
  return tool
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

export function isReadOnlyToolName(tool: string): boolean {
  const tokens = normalizeToolSegment(tool);
  const first = tokens[0];
  if (first === undefined) return false;
  if (!AUTO_RESUME_READ_ONLY_TOOL_VERBS.includes(first)) return false;
  if (
    tokens.some((token) => AUTO_RESUME_COMPOUND_MARKER_TOKENS.includes(token))
  ) {
    return false;
  }
  return !tokens.some((token) => AUTO_RESUME_MUTATION_TOKENS.includes(token));
}
