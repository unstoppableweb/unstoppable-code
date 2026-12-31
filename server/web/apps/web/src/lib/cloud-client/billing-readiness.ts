import {
  resolveBillingReadiness,
  type BillingReadiness,
  type BillingReadinessFact,
} from '@canopy/app-state/provider-choice';
import { ownSourcesCanFundOf, type SendFundingRead } from './send-funding';

export type WebBillingTarget =
  | { readonly kind: 'guest' }
  | { readonly kind: 'remote-control' }
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly organizationId: string;
      readonly workspaceLocalId: string | null;
    }
  | { readonly kind: 'unknown' };

export interface WebOwnerFundingRead {
  readonly workspaceLocalId: string;
  readonly read: SendFundingRead | null;
}

export interface WebBillingReadinessInput {
  readonly hydrated: boolean;
  readonly target: WebBillingTarget;
  readonly walletCredits: number | null;
  readonly personalFunding: SendFundingRead | null;
  readonly ownerFunding: WebOwnerFundingRead | null;
}

export interface WebBillingReadiness extends BillingReadiness {
  readonly facts: readonly BillingReadinessFact[];
  readonly contactAdmin: boolean;
  readonly ownSourcesCanFund: boolean;
}

const UNKNOWN: WebBillingReadiness = {
  state: 'unknown',
  readyIds: [],
  facts: [],
  contactAdmin: false,
  ownSourcesCanFund: false,
};

function personalFacts(
  walletCredits: number | null,
  funding: SendFundingRead | null,
): BillingReadinessFact[] {
  const funded = funding?.funded === true;
  const credits: BillingReadinessFact = {
    id: 'credits',
    state:
      funded || (walletCredits !== null && walletCredits > 0)
        ? 'ready'
        : walletCredits === null && funding === null
          ? 'unknown'
          : 'unavailable',
  };
  if (funding === null) {
    return [
      credits,
      { id: 'provider-key', state: 'unknown' },
      { id: 'gateway', state: 'unknown' },
    ];
  }
  const canFund = ownSourcesCanFundOf(funding);
  const connected = funding.ownKeyCompute?.connected;
  const keyReady =
    canFund && (connected?.anthropic === true || connected?.openai === true);
  const gatewayReady = canFund && connected?.gateway === true;
  return [
    credits,
    { id: 'provider-key', state: keyReady ? 'ready' : 'unavailable' },
    { id: 'gateway', state: gatewayReady ? 'ready' : 'unavailable' },
  ];
}

export function resolveWebBillingReadiness(
  input: WebBillingReadinessInput,
): WebBillingReadiness {
  if (!input.hydrated) return UNKNOWN;
  const { target } = input;
  if (target.kind === 'personal') {
    const facts = personalFacts(input.walletCredits, input.personalFunding);
    return {
      ...resolveBillingReadiness(facts),
      facts,
      contactAdmin: false,
      ownSourcesCanFund:
        input.personalFunding !== null &&
        ownSourcesCanFundOf(input.personalFunding),
    };
  }
  if (target.kind === 'organization') {
    const answer = input.ownerFunding;
    if (
      target.workspaceLocalId === null ||
      answer === null ||
      answer.workspaceLocalId !== target.workspaceLocalId ||
      answer.read === null
    )
      return UNKNOWN;
    const { read } = answer;
    const facts: BillingReadinessFact[] = [
      { id: 'credits', state: read.funded ? 'ready' : 'unavailable' },
    ];
    return {
      ...resolveBillingReadiness(facts),
      facts,
      contactAdmin: !read.funded && !read.canPurchase,
      ownSourcesCanFund: false,
    };
  }
  return UNKNOWN;
}

export function webBillingGateScopeKey(
  accountKey: string | null,
  target: WebBillingTarget,
): string | null {
  if (accountKey === null) return null;
  if (target.kind === 'personal') return `${accountKey}|personal`;
  if (target.kind === 'organization')
    return `${accountKey}|org:${target.organizationId}`;
  return null;
}
