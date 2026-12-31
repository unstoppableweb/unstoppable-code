import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  BOT_OWNER_UNREAD_MESSAGE,
  CHAT_CREDITS_REFUSAL_MESSAGES,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  getAiCreditsRoutingContext,
  type AiCreditsAttribution,
} from './ai-credits-routing';

type PaidSession = Pick<
  AgentSessionOptions,
  'projectId' | 'model' | 'aiCreditsRouting'
>;

export async function assertBotSessionPays(
  { projectId, model, aiCreditsRouting }: PaidSession,
  attribution: AiCreditsAttribution,
): Promise<AiCreditsAttribution> {
  if (!isBotProjectId(projectId)) return attribution;
  const { workOwner: owner } = attribution;
  if (!owner) throw new Error(BOT_OWNER_UNREAD_MESSAGE);
  if (owner.kind !== 'organization') return attribution;
  const entry = resolveGatewayModelEntry(aiCreditsRouting?.modelId ?? model);
  const neverOnSignIn = entry?.origin === 'org-gateway' || entry?.gatewayOnly;
  if (neverOnSignIn) return attribution;
  const credits = await getAiCreditsRoutingContext({ owner });
  if (credits?.creditsEligible !== true)
    throw new Error(CHAT_CREDITS_REFUSAL_MESSAGES.billing_organization_refused);
  return attribution;
}
