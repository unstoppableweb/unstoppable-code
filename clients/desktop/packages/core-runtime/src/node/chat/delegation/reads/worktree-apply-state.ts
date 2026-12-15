import type { ManagedDelegationWorktreeSummary } from '@canopy/protocol/delegation';
import type { StoredDelegation } from '../broker';
import { legacyPrefixView } from '../record-v3';

export function delegationApplyState(
  record: StoredDelegation,
): ManagedDelegationWorktreeSummary['applyState'] {
  if (record.workspaceDiscarded) return 'discarded';
  const commands = [
    ...(legacyPrefixView(record).controls ?? []),
    ...(record.control ? [record.control] : []),
  ].filter(
    (command) =>
      command.operation === 'apply' || command.operation === 'discard',
  );
  const latest = commands[commands.length - 1];
  if (latest?.operation === 'discard' && latest.status === 'completed')
    return 'discarded';
  if (latest?.operation === 'apply' && latest.status === 'failed')
    return 'apply_failed';
  if (
    (latest?.operation === 'apply' && latest.status === 'completed') ||
    (record.appliedFiles?.length ?? 0) > 0 ||
    commands.some(
      (command) =>
        command.operation === 'apply' && command.status === 'completed',
    )
  )
    return 'applied';
  return 'not_applied';
}
