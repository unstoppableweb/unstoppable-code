import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';

/** Execution harness selected for a model. Source and harness are independent. */
export type ModelHarness =
  | AiGatewayHarness
  | 'cursor'
  | 'copilot'
  | 'opencode'
  | 'antigravity';
