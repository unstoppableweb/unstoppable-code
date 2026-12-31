import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type {
  AgentProviderType,
  ChatModel,
} from '@canopy/desktop-shared/types';
import { isAntigravityConnectionEnabled } from '../antigravity/connection';
import { isCopilotRuntimeAvailable } from '../copilot/runtime-availability';
import { readCopilotServiceRefusal } from '../copilot/service-refusal';
import { isCursorRuntimeAvailable } from '../cursor/runtime-availability';
import { checkModelGatewayRoute } from '../lib/model-gateway-state';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { isOpenCodeRuntimeAvailable } from '../opencode/runtime-availability';

export type ChatModelConnectedRuntime =
  | 'antigravity'
  | 'cursor'
  | 'copilot'
  | 'opencode';

const CONNECTED_RUNTIMES: ReadonlyArray<
  readonly [ChatModelConnectedRuntime, string, () => Promise<boolean>]
> = [
  ['antigravity', 'Antigravity', isAntigravityConnectionEnabled],
  ['cursor', 'Cursor', isCursorRuntimeAvailable],
  ['copilot', 'Copilot', isCopilotRuntimeAvailable],
  ['opencode', 'OpenCode', isOpenCodeRuntimeAvailable],
];

export interface ChatModelConnectionRefusal {
  ok: false;
  reason: 'not-connected';
  runtime: ChatModelConnectedRuntime;
  label: string;
  message?: string;
}

export type ChatModelAdmissionRefusal =
  | { ok: false; reason: 'model-policy'; message: string }
  | { ok: false; reason: 'gateway'; message: string };

export async function checkChatModelConnection(input: {
  providerType?: AgentProviderType;
  executionHarness?: string;
}): Promise<{ ok: true } | ChatModelConnectionRefusal> {
  for (const [runtime, label, isAvailable] of CONNECTED_RUNTIMES) {
    if (
      (input.providerType === runtime || input.executionHarness === runtime) &&
      !(await isAvailable())
    )
      return {
        ok: false,
        reason: 'not-connected',
        runtime,
        label,
        ...(runtime === 'copilot'
          ? { message: (await readCopilotServiceRefusal())?.message }
          : {}),
      };
  }
  return { ok: true };
}

export async function checkChatModelAdmission(input: {
  model: ChatModel;
  policyModel?: ChatModel;
  workOwner: WorkOwner | undefined;
}): Promise<{ ok: true } | ChatModelAdmissionRefusal> {
  if (
    await isModelBlockedByStoredPolicy(
      input.policyModel ?? input.model,
      input.workOwner,
    )
  )
    return {
      ok: false,
      reason: 'model-policy',
      message: 'This model is blocked by your organization policy.',
    };
  const gateway = await checkModelGatewayRoute(input.model, input.workOwner);
  if (!gateway.ok)
    return { ok: false, reason: 'gateway', message: gateway.message };
  return { ok: true };
}
