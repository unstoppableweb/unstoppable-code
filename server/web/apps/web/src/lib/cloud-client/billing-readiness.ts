// ---------------------------------------------------------------------------
// Web billing readiness: can this person start a cloud chat for the selected
// owner at all? The billing setup gate replaces the New Task composer only on
// a confirmed `none` (see `resolveBillingGate`). Pure, so the web golden
// covers the rule; `use-web-billing-readiness.ts` supplies the reads.
//
// `unknown` never gates. Every network read that has not answered, or failed,
// leaves its fact `unknown`, so the gate never appears offline, during server
// render, or for a target whose read belongs to another owner.
// ---------------------------------------------------------------------------

import {
  resolveBillingReadiness,
  type BillingReadiness,
  type BillingReadinessFact,
} from '@canopy/app-state/provider-choice';
import { ownSourcesCanFundOf, type SendFundingRead } from './send-funding';

/** Whose work the next New Task send would bill. */
export type WebBillingTarget =
  /** Signed out or a guest credential: the guest gate owns the funnel. */
  | { readonly kind: 'guest' }
  /** A paired desktop's project: that desktop's own refusal covers it. */
  | { readonly kind: 'remote-control' }
  /** Personal cloud work: a Personal project, or none yet while new work is Personal. */
  | { readonly kind: 'personal' }
  /**
   * An organization's cloud work. `workspaceLocalId` is the selected project,
   * or `null` when none is chosen (there is no scoped read then).
   */
  | {
      readonly kind: 'organization';
      readonly organizationId: string;
      readonly workspaceLocalId: string | null;
    }
  /** Not read yet, or a project whose owner is not known: never gates. */
  | { readonly kind: 'unknown' };

/** A scoped funding read, tagged with the target it answered for. */
export interface WebOwnerFundingRead {
  readonly workspaceLocalId: string;
  /** `null` when the read failed or timed out. */
  readonly read: SendFundingRead | null;
}

export interface WebBillingReadinessInput {
  /** False during server render and hydration: readiness is `unknown`. */
  readonly hydrated: boolean;
  readonly target: WebBillingTarget;
  /** The personal wallet's raw balance; `null` until a read answers. */
  readonly walletCredits: number | null;
  /**
   * The account's unscoped (Personal) funding read; `null` until it answers.
   * Unscoped reads answer for the Personal owner, so it settles keys and the
   * gateway with or without a selected Personal project.
   */
  readonly personalFunding: SendFundingRead | null;
  /** The selected organization project's scoped read, if any has answered. */
  readonly ownerFunding: WebOwnerFundingRead | null;
}

export interface WebBillingReadiness extends BillingReadiness {
  readonly facts: readonly BillingReadinessFact[];
  /**
   * Nobody here can fund this organization's work: its pool is empty and the
   * viewer can't buy. The gate says "Contact your admin" instead of rows.
   */
  readonly contactAdmin: boolean;
  /**
   * The own-key allowance can fund a send now, so connecting a key or the
   * gateway clears the gate. False drops those rows from the panel.
   */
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
  // Either read can prove credits; a ready answer from one is never undone
  // by the other (a stale figure keeps the gate away, never shows it).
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
  // An own key or gateway pays only under the own-key allowance.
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

/**
 * Readiness for the New Task gate:
 *
 * - Personal: the wallet, plus the account's Personal funding read for the
 *   own keys and gateway. Either read pending keeps it `unknown`.
 * - Organization: that owner's scoped `funded` only, never the personal
 *   wallet. No project chosen, a failed read, or a read for another project
 *   is `unknown`. Unfunded with no purchase right is `contactAdmin`.
 * - Guests, paired desktops and unread owners: `unknown` (no gate).
 */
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

/**
 * The gate latch's scope: the account plus the target owner, so a `none` for
 * Personal never carries to an organization (or another account) whose reads
 * are still pending. `null` while there is no account or owner.
 */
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
