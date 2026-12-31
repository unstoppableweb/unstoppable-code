import { projectCodexThreadItem } from '@canopy/execution-engine/node/codex-runtime';
import {
  DelegationChildNormalizer as CoreDelegationChildNormalizer,
  type DelegationChildNormalizerOptions,
} from '@canopy/core-runtime/node/chat/delegation-streaming/child-row-normalizers';

export type {
  CodexThreadItemProjector,
  DelegationChildNormalizerOptions,
  DelegationCodexTurnSettlement,
} from '@canopy/core-runtime/node/chat/delegation-streaming/child-row-normalizers';

/** Desktop normalizer with the execution-engine Codex thread item projector bound. */
export class DelegationChildNormalizer extends CoreDelegationChildNormalizer {
  constructor(
    agentBlockId: string,
    options: DelegationChildNormalizerOptions = {},
  ) {
    super(agentBlockId, {
      ...options,
      projectCodexThreadItem:
        options.projectCodexThreadItem ?? projectCodexThreadItem,
    });
  }
}
