import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';

export function sessionRestartInfoMessage(
  tab: Readonly<
    Pick<PersistedChatTab, 'role' | 'sdkSessionId' | 'providerType' | 'model'>
  >,
  patch: { readonly sdkSessionId?: string | null },
  identity: () => { id: string; timestamp: number },
  getProviderForModel: (model: string) => AgentProviderType | undefined,
): PersistedChatMessage | null {
  if (
    patch.sdkSessionId !== null ||
    tab.role !== 'primary' ||
    !tab.sdkSessionId
  )
    return null;
  const provider =
    tab.providerType ??
    (tab.model ? getProviderForModel(tab.model) : undefined);
  const { id, timestamp } = identity();
  return {
    id,
    role: 'system',
    timestamp,
    blocks: [
      {
        type: 'session_restart_info',
        timestamp,
        ...(provider === undefined ? {} : { provider }),
      },
    ],
  };
}
