// No 'server-only' marker: the standalone workers bundle this module for plain
// Node, where the marker throws on load (see docker/worker-bundles.test.mjs).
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

/**
 * The purchase gate for API-key callers. A Cowork session follows the
 * browser rule. A desktop key is evaluated only when the current request
 * carries the model library protocol claim (CAN-7215): the running build
 * sends it on every cloud JSON request and every proxy request, so it shows
 * current-build support without a session read. Other keys, and desktops
 * without the claim, are never gated. The claim is untrusted rollout
 * context; the billing resolver alone grants access.
 */
export async function isModelLibraryRequiresPurchaseForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  // A deployment without the purchase gate (the public build) never gates.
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
  // A deployment without the purchase gate (the public build) never gates.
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
  // A deployment without the purchase gate (the public build) never gates.
  if (!modelLibrary.gateSupported) return false;
  const override = modelLibraryPurchaseGateOverride();
  if (override !== undefined) return override;
  // No identity read when the evaluator is unconfigured: the static layer or
  // the protocol default (off) answers for every user.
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
