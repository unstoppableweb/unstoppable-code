import type { HostAction } from '@canopy/ui-shared/lib/host-action';
import type { RemovePublicLinkRemainingAudience } from '@canopy/ui-shared/lib/remove-public-link';
import { SHARED_BY_YOU_PUBLIC_LINK_LABEL } from '@canopy/ui-shared/lib/shared-by-you';
import {
  deriveExistingShare,
  type ExistingShareFacts,
} from './deriveExistingShare';

export interface SharedByYouFacts extends ExistingShareFacts {
  readonly canDelete?: boolean;
  readonly canUpdate?: boolean;
  readonly createdAt?: string;
  readonly publicShare?: {
    readonly upToDate?: boolean;
    readonly createdAt?: string;
    readonly updatedAt?: string;
    readonly externalId?: string;
  } | null;
}

export type SharedByYouAudience =
  | {
      readonly id: 'account';
      readonly audience: 'team' | 'organization';
      readonly name: string;
      readonly personal?: boolean;
      readonly sinceIso?: string;
      readonly action: HostAction<() => Promise<void>>;
      readonly alsoRevokesPublicLink: boolean;
    }
  | {
      readonly id: 'public';
      readonly audience: 'public';
      readonly name: string;
      readonly linkId?: string;
      readonly sinceIso?: string;
      readonly action: HostAction<() => Promise<void>>;
      readonly remainingAudience?: RemovePublicLinkRemainingAudience;
    };

type AccountAudienceRow = Omit<
  Extract<SharedByYouAudience, { id: 'account' }>,
  'action'
>;
type PublicAudienceRow = Omit<
  Extract<SharedByYouAudience, { id: 'public' }>,
  'action'
>;

const TEAM_FALLBACK_NAME = 'Shared team';
const ORGANIZATION_FALLBACK_NAME = 'Shared organization';

function audienceRows(
  facts: SharedByYouFacts,
  personalOrganizationId: string | null,
): { account?: AccountAudienceRow; public?: PublicAudienceRow } {
  if (facts.canDelete !== true) return {};
  const scope = facts.shareScope ?? 'private';
  const publicShare = facts.publicShare ?? null;
  const hasPublicLink = publicShare !== null;
  const account: AccountAudienceRow | undefined =
    scope === 'team' || scope === 'organization'
      ? accountRow(facts, scope, hasPublicLink, personalOrganizationId)
      : undefined;
  const publicRow: PublicAudienceRow | undefined = hasPublicLink
    ? {
        id: 'public',
        audience: 'public',
        name: SHARED_BY_YOU_PUBLIC_LINK_LABEL,
        ...(publicShare.externalId ? { linkId: publicShare.externalId } : {}),
        ...(publicShare.createdAt ? { sinceIso: publicShare.createdAt } : {}),
        ...(account
          ? {
              remainingAudience: {
                name: account.name,
                ...(account.personal ? { personal: true } : {}),
              },
            }
          : {}),
      }
    : undefined;
  return {
    ...(account ? { account } : {}),
    ...(publicRow ? { public: publicRow } : {}),
  };
}

function accountRow(
  facts: SharedByYouFacts,
  scope: 'team' | 'organization',
  hasPublicLink: boolean,
  personalOrganizationId: string | null,
): AccountAudienceRow {
  const existing = deriveExistingShare(facts, personalOrganizationId);
  const audience = existing?.targetAudience ?? scope;
  const personal =
    audience === 'organization' &&
    facts.owner?.type === 'organization' &&
    facts.owner.id !== undefined &&
    facts.owner.id === personalOrganizationId;
  return {
    id: 'account',
    audience,
    name:
      (personal ? facts.owner?.name : undefined) ??
      existing?.target?.name ??
      (audience === 'team' ? TEAM_FALLBACK_NAME : ORGANIZATION_FALLBACK_NAME),
    ...(personal ? { personal: true } : {}),
    ...(facts.createdAt ? { sinceIso: facts.createdAt } : {}),
    alsoRevokesPublicLink: hasPublicLink,
  };
}

export function sharedByYouAudienceCount(
  facts: SharedByYouFacts,
  personalOrganizationId: string | null,
): number {
  const rows = audienceRows(facts, personalOrganizationId);
  return rows.account || rows.public ? 1 : 0;
}
