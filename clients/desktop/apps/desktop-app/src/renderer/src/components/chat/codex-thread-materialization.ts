import type {
  AgentProviderType,
  ModelHarness,
} from '@canopy/desktop-shared/types';

type CodexThreadMaterializationInput = {
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  sdkSessionId?: string;
};

export const shouldMaterializeCodexThread: (
  input: CodexThreadMaterializationInput,
) => boolean = () => {
  return false;
};
