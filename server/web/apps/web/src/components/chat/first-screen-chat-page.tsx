'use client';

import { useEffect, type JSX } from 'react';
import { setBrowserAgentSecretRequests } from '@/lib/cloud-client/agent-secret-requests';
import { FirstScreenProvider } from '@/components/first-screen/first-screen';
import type { FirstScreenSource } from '@/lib/first-screen/first-screen-payload';
import { ChatPage, type ChatPageProps } from './chat-page';

export function FirstScreenChatPage({
  firstScreen = null,
  agentSecretRequestsEnabled = false,
  ...props
}: ChatPageProps & {
  readonly firstScreen?: FirstScreenSource;
  readonly agentSecretRequestsEnabled?: boolean;
}): JSX.Element {
  useEffect(() => {
    setBrowserAgentSecretRequests(agentSecretRequestsEnabled);
  }, [agentSecretRequestsEnabled]);
  return (
    <FirstScreenProvider payload={firstScreen} account={props.account ?? {}}>
      <ChatPage {...props} />
    </FirstScreenProvider>
  );
}
