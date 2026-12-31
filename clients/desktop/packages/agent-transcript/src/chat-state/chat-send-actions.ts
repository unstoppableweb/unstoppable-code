export type AgentSendAcceptanceFacts = {
  acceptedInputId: string;
  disposition: 'started' | 'queued';
  queuedMessageId?: string;
  acceptedAt: string;
};
