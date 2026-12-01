'use client';

import { useEffect, type JSX } from 'react';
import { setBrowserAgentSecretRequests } from '@/lib/cloud-client/agent-secret-requests';
import { FirstScreenProvider } from '@/components/first-screen/first-screen';
import type { FirstScreenSource } from '@/lib/first-screen/first-screen-payload';
import { ChatPage, type ChatPageProps } from './chat-page';

/**
 * The chat surface with its first-screen data (CAN-3751): the rows, model
 * catalog and selected project's controls the server read for it. The surface
 * renders once: while the reads are on their way only what needs them waits,
 * so the composer takes text from the first paint and keeps it as they arrive.
 */
export function FirstScreenChatPage({
  firstScreen = null,
  agentSecretRequestsEnabled = false,
  ...props
}: ChatPageProps & {
  readonly firstScreen?: FirstScreenSource;
  /** Agent secret requests are on for this signed-in person. */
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
