import 'server-only';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import {
  CONNECT_PROVIDERS_ONBOARDING_STEP,
  hasCompletedWebOnboarding,
} from '@/lib/account/onboarding-profile-service';
import type { ConnectProvidersOnboarding } from '@/lib/account/connect-providers-onboarding-types';
import {
  isCloudAiGatewayEnabled,
  isCloudProviderKeysEnabled,
} from '@/lib/feature-flags/ai-gateway';
import { readAiGatewayPageData } from '@/lib/model-gateway/page-data';
import { readProviderKeyStatuses } from '@/lib/model-provider-keys/provider-key-service';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const log = loggerFor('account/connect-providers-onboarding');

async function hasAnyCloudChat(userId: number): Promise<boolean> {
  const chat = await prisma.cloudChat.findFirst({
    where: { workspace: { account: { userId } } },
    select: { id: true },
  });
  return chat !== null;
}

async function gatewayFor(
  user: CurrentAccountUser,
): Promise<ConnectProvidersOnboarding['gateway']> {
  try {
    const page = await readAiGatewayPageData(user, {
      scope: 'account',
      page: 'ai-gateway',
    });
    return page.kind === 'account.ai-gateway'
      ? { organizationId: page.data.organizationId, config: page.data.gateway }
      : null;
  } catch {
    return null;
  }
}

export async function resolveConnectProvidersOnboarding(
  user: CurrentAccountUser,
  options: { readonly cloudAgentsEnabled: boolean },
): Promise<ConnectProvidersOnboarding | null> {
  if (!options.cloudAgentsEnabled || user.isAnonymous) return null;
  try {
    const [keysOn, gatewayOn] = await Promise.all([
      isCloudProviderKeysEnabled(user),
      isCloudAiGatewayEnabled(user),
    ]);
    if (!keysOn && !gatewayOn) return null;
    const [done, hasChat] = await Promise.all([
      hasCompletedWebOnboarding(user.id, CONNECT_PROVIDERS_ONBOARDING_STEP),
      hasAnyCloudChat(user.id),
    ]);
    if (done || hasChat) return null;
    const [keys, gateway] = await Promise.all([
      keysOn ? readProviderKeyStatuses(user.id) : Promise.resolve(null),
      gatewayOn ? gatewayFor(user) : Promise.resolve(null),
    ]);
    if (keys === null && gateway === null) return null;
    return { keys, gateway };
  } catch (error) {
    log.warn('Connect providers onboarding unavailable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}
