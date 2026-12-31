import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';

export type ModelHarness =
  | AiGatewayHarness
  | 'cursor'
  | 'copilot'
  | 'opencode'
  | 'antigravity';
