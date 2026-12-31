import type { ModelLibraryAccess } from '@canopy/protocol/models';

import type { BrowserFeatureFlagUser } from '../feature-flags/context';
import { isCanopyBillingEnabledForBrowserUser } from '../feature-flags/billing';
import { getUserBillingChromeSummary } from './billing-summary-service';
import { logger } from '../logger';

export interface BillingChrome {
  hasPaymentMethod: boolean;
  modelLibrary?: ModelLibraryAccess;
}

export type BillingChromeUser = BrowserFeatureFlagUser & {
  id: number;
  externalId: string;
  status: string;
};

export async function resolveBillingChrome(
  user: BillingChromeUser,
): Promise<BillingChrome | null> {
  if (user.status !== 'ACTIVE') {
    return null;
  }

  const billingEnabled = await isCanopyBillingEnabledForBrowserUser(user);
  if (!billingEnabled) {
    return null;
  }

  try {
    const summary = await getUserBillingChromeSummary(
      { externalId: user.externalId },
      undefined,
      { optionalModelLibrary: true },
    );
    return {
      hasPaymentMethod: summary.hasPaymentMethod,
      ...(summary.modelLibrary === undefined
        ? {}
        : { modelLibrary: summary.modelLibrary }),
    };
  } catch (error) {
    logger.error('Failed to resolve billing chrome', {
      externalId: user.externalId,
      error,
    });
    return null;
  }
}
