import type {
  ActivationCampaignId,
  CampaignSuppressionReason,
  ProfileRoleId,
} from '@canopy/desktop-shared/types';
import { readPreferencesFile } from '../../lib/preferences-store';
import { DEFAULT_VARIANT_KEY } from './campaign-config';

export type VariantResolution =
  | { variantKey: string }
  | { variantKey: null; reason: CampaignSuppressionReason };

const ROLE_VARIANTS: Partial<Record<ProfileRoleId, string>> = {
  'software-engineer': 'developer',
  'engineering-leader': 'developer',
  'product-manager': 'business',
  'marketing-sales': 'business',
  marketing: 'business',
  sales: 'business',
  operations: 'business',
  support: 'business',
  'operations-support': 'business',
};

async function resolveRoleVariant(): Promise<VariantResolution> {
  const preferences = await readPreferencesFile();
  const role = preferences.profileRole;
  if (role === undefined) {
    return { variantKey: null, reason: 'role-unknown' };
  }
  const variantKey = ROLE_VARIANTS[role];
  if (variantKey === undefined) {
    return { variantKey: null, reason: 'role-not-mapped' };
  }
  return { variantKey };
}

export async function resolveCampaignVariantKey(
  campaignId: ActivationCampaignId,
): Promise<VariantResolution> {
  try {
    switch (campaignId) {
      case 'activation-role-branch':
        return await resolveRoleVariant();
      case 'activation-first-task':
      case 'activation-marketplace':
      case 'activation-mobile':
        return { variantKey: DEFAULT_VARIANT_KEY };
    }
  } catch {
    return { variantKey: null, reason: 'variant-unavailable' };
  }
}
