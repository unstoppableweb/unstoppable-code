import type { WorkOwner } from '@canopy/protocol/llm-gateway';

export interface ClaudeWorkerSignInWork {
  readonly projectId?: string;
  readonly ownerAtStage?: WorkOwner | null;
  readonly providerEnv?: Readonly<Record<string, string>>;
  ownerChanged?: true;
}

export class ClaudeWorkerSignInRefusedError extends Error {
  constructor(
    readonly reason:
      | 'sign_in_required'
      | 'sign_in_unchecked'
      | 'sign_in_unsupported',
    readonly detail?: string,
  ) {
    super('The Claude sign-in does not allow this worker.');
    this.name = 'ClaudeWorkerSignInRefusedError';
  }
}
