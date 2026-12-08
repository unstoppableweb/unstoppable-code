/** The host queue's acceptance decision for one agent send. */
export type AgentSendAcceptanceFacts = {
  acceptedInputId: string;
  disposition: 'started' | 'queued';
  queuedMessageId?: string;
  acceptedAt: string;
};
