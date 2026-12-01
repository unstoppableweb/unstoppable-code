import type { RemoteGetResult } from '@canopy/protocol/portable-tasks';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ServerAuthorizedToolContext } from '../../types';
import type { ResolvedRemote } from '../../remotes/types';
import { remoteRegistryReadMetadata, remoteSummary } from './common';

export async function runConnectedHostGet(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<RemoteGetResult>> {
  return {
    ok: true,
    output: {
      remote: remoteSummary(context, remote),
      ...remoteRegistryReadMetadata(),
    },
    text: 'Host details loaded.',
  };
}
