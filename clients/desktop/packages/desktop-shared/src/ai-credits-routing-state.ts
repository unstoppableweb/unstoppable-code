import { normalizeEpochMs } from '@canopy/agent-transcript';
import type {
  AgentProviderAuthStatus,
  AgentProviderType,
  ModelHarness,
  NativeAccountProvider,
} from './types';

export { normalizeEpochMs };
export { isAiCreditsRoutingInEffect } from '@canopy/agent-transcript/chat-state/ai-credits-routing';

export function providerAccountKey(
  status: Pick<AgentProviderAuthStatus, 'accountEmail' | 'accountLabel'>,
): string | null {
  const email = status.accountEmail?.trim().toLowerCase();
  if (email) return email;
  const label = status.accountLabel?.trim();
  return label ? label : null;
}

export function billedProviderFor(
  providerType?: AgentProviderType,
  executionHarness?: ModelHarness,
): NativeAccountProvider | undefined {
  if (providerType === 'claude' || providerType === 'codex') {
    return providerType;
  }
  if (executionHarness === 'claude' || executionHarness === 'codex') {
    return executionHarness;
  }
  return undefined;
}
