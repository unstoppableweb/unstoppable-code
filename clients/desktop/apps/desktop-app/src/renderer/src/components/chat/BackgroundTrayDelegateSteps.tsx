import { memo, useEffect, useMemo } from 'react';
import { delegateAgentStatus } from '@canopy/ui-app';
import { publishChatBackgroundAgentLive } from '@/stores/chatBackgroundWorkStore';
import { agentSteps } from './background-tray-agents';
import { useDelegatedAgentTranscript } from './delegated-agent-transcript';
import type { DisplayBlock } from './types';

type DelegatedAgentDisplayBlock = Extract<
  DisplayBlock,
  { type: 'delegated_agent_call' }
>;

export const BackgroundTrayDelegateSteps = memo(
  function BackgroundTrayDelegateSteps({
    chatKey,
    block,
  }: {
    readonly chatKey: string;
    readonly block: DelegatedAgentDisplayBlock;
  }): null {
    const transcript = useDelegatedAgentTranscript(block);
    const steps = useMemo(
      () => agentSteps(transcript.subBlocks),
      [transcript.subBlocks],
    );
    const status = delegateAgentStatus(transcript);
    const agentId = `managed:${block.delegationId}`;
    useEffect(() => {
      publishChatBackgroundAgentLive(chatKey, agentId, { steps, status });
    }, [agentId, chatKey, status, steps]);
    useEffect(
      () => (): void => publishChatBackgroundAgentLive(chatKey, agentId, null),
      [agentId, chatKey],
    );
    return null;
  },
);
