import { delegationBrand as BRAND } from './delegation-host-ports';
import type { AgentDelegationResult } from '@canopy/protocol/delegation';

export function isWatchDelegatesCompatibilityName(
  name: string,
  harness:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode',
  toolsNamespace = BRAND.tools.namespace,
): boolean {
  void harness;
  const namespaces = [toolsNamespace, ['cano', 'py'].join('')];
  return (
    name === 'WatchDelegates' ||
    namespaces.some(
      (namespace) =>
        name === `mcp__${namespace}__WatchDelegates` ||
        name === `${namespace}_watch_delegates`,
    )
  );
}

export function watchDelegatesCompatibilityResult(
  input: unknown,
): AgentDelegationResult<{
  readonly watcherId: 'delegation-notices-automatic';
  readonly mode: 'any' | 'all';
  readonly deadlineAt: 0;
  readonly targets: readonly [];
  readonly message: string;
}> {
  const mode =
    typeof input === 'object' &&
    input !== null &&
    'mode' in input &&
    input.mode === 'all'
      ? 'all'
      : 'any';
  return {
    ok: true,
    value: {
      watcherId: 'delegation-notices-automatic',
      mode,
      deadlineAt: 0,
      targets: [],
      message:
        'Delegate completion notices now arrive automatically; no watch is needed.',
    },
  };
}
