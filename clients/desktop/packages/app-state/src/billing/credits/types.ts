export interface CreditsWorkScope {
  readonly kind: 'work';
  readonly projectId: string;
  readonly worktreeId?: string;
  readonly chatId?: string;
}

export type CreditsScopeRequest =
  | { readonly kind: 'navigation' }
  | CreditsWorkScope;

export interface CreditsChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type CreditsCheckFeedbackKind = 'uncovered' | 'check-failed';

export interface CreditsBalanceReading {
  readonly credits: number;
  readonly source: string;
  readonly email: string;
}

export type CreditsAccountIdentity =
  | { readonly kind: 'account'; readonly key: string }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'unreadable' };

export type CreditsAccountIdentityReader =
  () => Promise<CreditsAccountIdentity>;
