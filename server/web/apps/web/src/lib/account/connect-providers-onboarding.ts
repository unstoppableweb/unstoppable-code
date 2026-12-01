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
    // Gateway settings off for this account, or no Personal organization:
    // the card offers the other sources.
    return null;
  }
}

/**
 * The first-visit card for `/chat`, or `null` when it doesn't show: both
 * flags off, cloud agents off, a guest, the step already finished or
 * skipped, or the account already has a cloud chat. The flags are read first
 * so an account with both off pays no other read. Never throws: a failed
 * read hides the card for this load.
 */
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
