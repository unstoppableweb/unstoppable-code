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
  actor: BrowserFeatureFlagUser & { id: number };
  runOwner: string;
  repo: { owner: string; name: string };
}

export interface ReviewApprovalReadinessDeps {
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

export async function getReviewApprovalReadiness(
  input: ReviewApprovalReadinessInput,
  deps?: Partial<ReviewApprovalReadinessDeps>,
): Promise<ReviewApprovalReadiness> {
  const resolved: ReviewApprovalReadinessDeps = { ...PRODUCTION_DEPS, ...deps };
  if (!resolved.cloudGitEnabled()) return answer('unavailable');
  if (!(await flagOn(resolved, input.actor))) return answer('unavailable');
  if (input.runOwner === 'personal') return answer('off');
  const org = ORG_OWNER.exec(input.runOwner);
  if (org === null) return answer('unavailable');
  const installation = await resolved.resolveInstallation(
    input.actor.id,
    org[1] ?? '',
  );
  if (installation === null) return answer('unavailable');
  const organizationName = installation.organizationName;
  const policy = await resolved.loadPolicy(
    { organizationId: installation.organizationId },
    String(installation.installationId),
  );
  if (!policy.enabled) return answer('off', organizationName);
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
  const identity = await resolved.requesterIdentity(input.actor.id);
  if (identity.kind === 'missing') {
    return answer('connect_github', organizationName);
  }
  if (identity.kind === 'needs_reauth') {
    return answer('reconnect_github', organizationName);
  }
  return answer('ready', organizationName);
}
