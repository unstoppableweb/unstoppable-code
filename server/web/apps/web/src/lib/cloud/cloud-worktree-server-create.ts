export interface CloudWorktreeFirstMessageOrigin {
  readonly kind: 'external_agent';
  readonly connectionExternalId: string;
  readonly userId: number;
  readonly clientName: string;
  readonly clientVerified: boolean;
  readonly requestId: string;
}

export interface CloudWorktreeServerCreateOptions {
  readonly requireConversationV2: true;
  readonly firstMessageOrigin?: CloudWorktreeFirstMessageOrigin;
  readonly expectedRootHeadSha?: string;
}
