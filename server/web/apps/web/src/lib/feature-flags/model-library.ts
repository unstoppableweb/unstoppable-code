import { modelLibrary } from '@/hosted/registry';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { BrowserFeatureFlagUser } from './context';
import {
  isLaunchDarklyConfigured,
  serverOnlyFlagUnconfiguredValue,
  serverOnlyVariation,
} from './server';

export function modelLibraryPurchaseGateOverride(): boolean | undefined {
  const value = process.env.CANOPY_MODEL_LIBRARY_PURCHASE_GATE;
  if (value === 'on') return true;
  if (value === 'off') return false;
  return undefined;
}

export async function isModelLibraryRequiresPurchaseForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  if (!modelLibrary.gateSupported) return false;
  const override = modelLibraryPurchaseGateOverride();
  if (override !== undefined) return override;
  if (user.apiKeySource === 'COWORK_SESSION') {
    return isModelLibraryRequiresPurchaseForBrowserUser(user);
  }
  if (
    user.apiKeySource !== 'OAUTH_DESKTOP' ||
    user.modelLibraryProtocolVersion === undefined
  ) {
    return false;
  }
  return serverOnlyVariation('canopy-web-model-library-requires-purchase', {
    kind: 'user',
    key: user.externalId,
    email: user.email,
    clientSurface: 'desktop',
    modelLibraryProtocolVersion: user.modelLibraryProtocolVersion,
  });
}
export async function isModelLibraryRequiresPurchaseForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (!modelLibrary.gateSupported) return false;
  const override = modelLibraryPurchaseGateOverride();
  if (override !== undefined) return override;
  return serverOnlyVariation('canopy-web-model-library-requires-purchase', {
    kind: 'user',
    key: user.externalId ?? user.email,
    email: user.email,
    clientSurface: 'browser',
  });
}
export async function isModelLibraryRequiresPurchaseForUserId(
  userId: number,
): Promise<boolean> {
  if (!modelLibrary.gateSupported) return false;
  const override = modelLibraryPurchaseGateOverride();
  if (override !== undefined) return override;
  if (!isLaunchDarklyConfigured()) {
    return serverOnlyFlagUnconfiguredValue(
      'canopy-web-model-library-requires-purchase',
    );
  }
  const { prisma } = await import('@/lib/prisma');
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { externalId: true, email: true },
  });
  return isModelLibraryRequiresPurchaseForBrowserUser(user);
}
