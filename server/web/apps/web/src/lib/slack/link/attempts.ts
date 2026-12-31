export const SLACK_LINK_ATTEMPT_TTL_MS = 10 * 60 * 1000;
export const SLACK_LINK_ATTEMPT_TTL_SECONDS = SLACK_LINK_ATTEMPT_TTL_MS / 1000;

export interface NewSlackLinkAttempt {
  readonly stateHash: string;
  readonly nonceHash: string;
  readonly userId: number;
  readonly sessionId: string;
  readonly brand: string;
  readonly frontendOrigin: string;
  readonly redirectUri: string;
  readonly agentRemoteIdentityId: number;
  readonly expiresAt: Date;
}

export interface SlackLinkAttemptRecord extends NewSlackLinkAttempt {
  readonly id: number;
  readonly consumedAt: Date | null;
}

export type CreateSlackLinkAttemptResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'too_many_attempts' };
