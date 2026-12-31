import { setCanopyToolAutoArchive } from '@canopy/execution-engine/node/canopy-tools/auto-archive';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { activeAgentCoreOperations } from './active-agent-core-operations';

export function setAutoArchiveThroughCore(
  chat: { projectId: string; worktreeId: string; chatId: string },
  enabled: boolean,
  call: { invocationId?: string } = {},
): Promise<void> {
  return setCanopyToolAutoArchive(
    activeAgentCoreOperations('autoArchive'),
    {
      clientInstanceId: 'desktop-main',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    },
    chat,
    enabled,
    call,
  );
}
