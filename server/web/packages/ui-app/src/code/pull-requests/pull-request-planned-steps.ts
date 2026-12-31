import type {
  RemoteControlPrActionPayload,
  RemoteControlWorktreePrActionsState,
} from '@canopy/protocol/remote-control/shell';

type RemoteControlActionsRepo =
  RemoteControlWorktreePrActionsState['repos'][number];

export type RemoteControlPullRequestStep = 'pull' | 'commit' | 'push';

export function remoteControlPlannedSteps(
  payload: RemoteControlPrActionPayload,
  repo: RemoteControlActionsRepo | null,
): readonly (RemoteControlPullRequestStep | 'create')[] {
  switch (payload.action) {
    case 'commit':
      return [
        ...(payload.pullFirst === true ? (['pull'] as const) : []),
        'commit',
        ...(payload.push === true ? (['push'] as const) : []),
      ];
    case 'push':
    case 'pull':
      return [payload.action];
    case 'create_auto': {
      if ((repo?.behind ?? 0) > 0) {
        return repo?.dirty === true
          ? ['pull', 'commit', 'push', 'create']
          : ['pull', 'push', 'create'];
      }
      if (repo?.dirty === true) return ['commit', 'push', 'create'];
      const pushed = repo?.published === true && (repo.ahead ?? 0) === 0;
      return pushed ? ['create'] : ['push', 'create'];
    }
    default:
      return [];
  }
}
