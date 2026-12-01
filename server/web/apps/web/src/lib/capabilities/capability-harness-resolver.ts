import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';

interface CapabilityHarnessModel {
  readonly id: string;
  readonly harness?: AgentExecutionHarness;
}

interface ResolveCapabilityHarnessInput {
  readonly models: readonly CapabilityHarnessModel[];
  readonly pickerModelId?: string;
  readonly chatModelId?: string | null;
  readonly lastAnsweredModelId?: string;
  readonly defaultModelId?: string | null;
}

/** Resolve the capability invocation harness without inferring it from vendor. */
export function resolveCapabilityHarness(
  input: ResolveCapabilityHarnessInput,
): AiGatewayHarness | undefined {
  const pickerModel = input.models.find(
    (model) => model.id === input.pickerModelId,
  );
  const modelId =
    pickerModel?.id ??
    input.chatModelId ??
    input.lastAnsweredModelId ??
    input.defaultModelId ??
    undefined;
  const harness = input.models.find((model) => model.id === modelId)?.harness;
  return harness === 'claude' || harness === 'codex' ? harness : undefined;
}
