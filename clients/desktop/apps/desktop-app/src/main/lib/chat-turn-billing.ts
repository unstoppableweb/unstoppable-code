import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from '../agents/effective-ai-credits-routing';
import { readChatTabsFile } from './chat-tabs-reader';
import { logMainProcessWarn } from './main-process-logging';

export class ChatBillingReadError extends Error {
  constructor() {
    super("Couldn't read this chat's billing choice. Try again.");
    this.name = 'ChatBillingReadError';
  }
}

type BillingChoice = Pick<
  PersistedChatTab,
  'aiCreditsRouting' | 'billingExplicitlyChosen' | 'subscriptionBillingOverride'
>;

function chosenBillingProvider(
  options: AgentSessionOptions,
): ReturnType<typeof billedProviderFor> {
  return resolveGatewayModelEntry(options.model)?.origin === 'org-gateway'
    ? undefined
    : billedProviderFor(options.providerType, options.executionHarness);
}

export async function withCurrentChatBilling(
  options: AgentSessionOptions,
): Promise<AgentSessionOptions> {
  if (!chosenBillingProvider(options)) return options;
  const { projectId, worktreeId, chatId } = options;
  const file = await readChatTabsFile(projectId, worktreeId).catch(
    () => undefined,
  );
  const tab = file?.tabs.find((candidate) => candidate.id === chatId);
  if (!tab || tab.kind === 'file') {
    logMainProcessWarn('[chat] Could not read the saved billing choice.');
    throw new ChatBillingReadError();
  }
  return withChatBillingChoice(options, tab);
}

export function withChatBillingChoice(
  options: AgentSessionOptions,
  tab: BillingChoice,
): AgentSessionOptions {
  const provider = chosenBillingProvider(options);
  if (!provider) return options;
  if (resolveGatewayModelEntry(options.model)?.gatewayOnly) return options;
  if (tab.subscriptionBillingOverride) {
    const next = { ...options, subscriptionBillingOverride: true };
    delete next.aiCreditsRouting;
    return next;
  }
  if (
    !tab.billingExplicitlyChosen &&
    (!tab.aiCreditsRouting || options.subscriptionBillingOverride)
  )
    return options;
  const next = { ...options };
  const routing = effectiveTabAiCreditsRouting(tab.aiCreditsRouting, provider);
  if (routing) next.aiCreditsRouting = routing;
  else delete next.aiCreditsRouting;
  if (routing && tab.billingExplicitlyChosen)
    delete next.subscriptionBillingOverride;
  return next;
}
