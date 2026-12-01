// ---------------------------------------------------------------------------
// Review approval readiness: whether the signed-in person's passing code
// reviews can approve pull requests in one repository under its run owner's
// policy, and, when they can't only because they haven't linked GitHub, which
// call to action fits. The PR section notice and the code review launch notice
// read it through `account.github.reviewApprovals.readiness`.
//
// Database reads only, no GitHub calls: it answers eligibility, not approval.
// A person without write access still reads `ready` once linked; the outcome
// badge then gives `requester_not_writer`. It shares the installation and
// identity lookups with the publisher (review-approval-context.ts), so the two
// can't disagree on those. Repository coverage is this read's own
// approximation (account login and stored `fullName`s): it can miss a renamed
// account or repository, which shows no CTA. The actor is always the session
// user.
// ---------------------------------------------------------------------------

import 'server-only';
import type {
  ReviewApprovalReadiness,
  ReviewApprovalReadinessState,
} from '@canopy/protocol/settings';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isGitHubAppReviewsEnabledFor } from '@/lib/feature-flags/github-app-reviews';
import {
  resolveOrganizationReviewInstallation,
  reviewRequesterIdentity,
  type OrganizationReviewInstallation,
  type ReviewRequesterIdentity,
} from './review-approval-context';
import { loadEffectiveReviewApprovalPolicy } from './review-approval-policy-store';

export interface ReviewApprovalReadinessInput {
  /** The session user. */
  actor: BrowserFeatureFlagUser & { id: number };
  /** `personal` or `org:<organization external id>`, as `publish` takes it. */
  runOwner: string;
  repo: { owner: string; name: string };
}

export interface ReviewApprovalReadinessDeps {
  /** The rollout flag for the actor. Fails closed. */
  flagEnabled: (user: BrowserFeatureFlagUser) => Promise<boolean>;
  cloudGitEnabled: () => boolean;
  resolveInstallation: (
    userId: number,
    orgExternalId: string,
  ) => Promise<OrganizationReviewInstallation | null>;
  requesterIdentity: (userId: number) => Promise<ReviewRequesterIdentity>;
  loadPolicy: typeof loadEffectiveReviewApprovalPolicy;
}

const PRODUCTION_DEPS: ReviewApprovalReadinessDeps = {
  flagEnabled: isGitHubAppReviewsEnabledFor,
  cloudGitEnabled: isCloudGitEnabled,
  resolveInstallation: resolveOrganizationReviewInstallation,
  requesterIdentity: reviewRequesterIdentity,
  loadPolicy: loadEffectiveReviewApprovalPolicy,
};

const ORG_OWNER = /^org:([0-9a-fA-F-]{36})$/;

function answer(
  state: ReviewApprovalReadinessState,
  organizationName: string | null = null,
): ReviewApprovalReadiness {
  return { state, organizationName };
}

async function flagOn(
  deps: ReviewApprovalReadinessDeps,
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    return await deps.flagEnabled(user);
  } catch {
    return false;
  }
}

/**
 * The readiness state, decided in a fixed order (see the plan's state table):
 * flag and Cloud Git, personal owner, organization installation, policy,
 * repository coverage, then the person's linked GitHub identity. A refusal
 * is a state, never an error; `organizationName` is set only once the actor
 * is known to be a member of an organization with an active installation.
 */
export async function getReviewApprovalReadiness(
  input: ReviewApprovalReadinessInput,
  deps?: Partial<ReviewApprovalReadinessDeps>,
): Promise<ReviewApprovalReadiness> {
  const resolved: ReviewApprovalReadinessDeps = { ...PRODUCTION_DEPS, ...deps };
  // 1. Flag, and Cloud Git (the link route would 404 without it).
  if (!resolved.cloudGitEnabled()) return answer('unavailable');
  if (!(await flagOn(resolved, input.actor))) return answer('unavailable');
  // 2. A personal policy needs a linked account to be on at all: no CTA.
  if (input.runOwner === 'personal') return answer('off');
  // 3. The organization's installation, as a member sees it.
  const org = ORG_OWNER.exec(input.runOwner);
  if (org === null) return answer('unavailable');
  const installation = await resolved.resolveInstallation(
    input.actor.id,
    org[1] ?? '',
  );
  if (installation === null) return answer('unavailable');
  const organizationName = installation.organizationName;
  // 4. The effective policy, bound to the installation.
  const policy = await resolved.loadPolicy(
    { organizationId: installation.organizationId },
    String(installation.installationId),
  );
  if (!policy.enabled) return answer('off', organizationName);
  // 5. Coverage. Approximate: no GitHub call, so a renamed repository in a
  // selected policy reads as not covered until the policy is saved again.
  const repoOwner = input.repo.owner.toLowerCase();
  if (
    installation.accountLogin !== null &&
    installation.accountLogin.toLowerCase() !== repoOwner
  ) {
    return answer('not_covered', organizationName);
  }
  if (policy.repoScope === 'selected') {
    const fullName = `${input.repo.owner}/${input.repo.name}`.toLowerCase();
    const selected = policy.repositories.some(
      (repository) => repository.fullName.toLowerCase() === fullName,
    );
    if (!selected) return answer('not_covered', organizationName);
  }
  // 6 to 8. The person's linked GitHub identity.
  const identity = await resolved.requesterIdentity(input.actor.id);
  if (identity.kind === 'missing') {
    return answer('connect_github', organizationName);
  }
  if (identity.kind === 'needs_reauth') {
    return answer('reconnect_github', organizationName);
  }
  return answer('ready', organizationName);
}
