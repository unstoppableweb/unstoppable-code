import { prisma } from '@/lib/prisma';
import { isAiGatewaySettingsEnabled } from '@/lib/feature-flags/ai-gateway';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';

/**
 * Whether the person has a Personal AI gateway saved, on or off. Routing
 * ignores the settings flag on purpose (only-mode is a compliance limit), so
 * a saved gateway keeps its settings reachable even with the flag off.
 */
async function hasConfiguredPersonalAiGateway(
  user: Pick<BrowserFeatureFlagUser, 'id'>,
): Promise<boolean> {
  // Session users carry the numeric id as a string.
  const userId = Number(user.id);
  if (!Number.isSafeInteger(userId)) return false;
  const config = await prisma.organizationConfig.findFirst({
    where: {
      modelGatewayBaseUrl: { not: null },
      organization: { personalOwnerUserId: userId, deletedAt: null },
    },
    select: { id: true },
  });
  return config !== null;
}

/**
 * The AI gateway settings gate: the flag decides who can set a gateway up,
 * and a gateway already saved stays visible and switchable without it.
 */
export async function isAiGatewaySettingsAvailable(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return (
    (await isAiGatewaySettingsEnabled(user)) ||
    hasConfiguredPersonalAiGateway(user)
  );
}
