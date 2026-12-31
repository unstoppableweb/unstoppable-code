import type { AiGatewayAction } from '../families/settings/ai-gateway';
import type { AgentJson } from '../response';
import type { SettingsRoute } from '@canopy/protocol/settings';
import type { AgentActionCall } from '../surface/family';

export const SETTINGS_OPEN_REJECTION_REASONS = [
  'organization_not_member',
  'signed_out',
  'unavailable',
] as const;

export type AgentSettingsOpenRejectionReason =
  (typeof SETTINGS_OPEN_REJECTION_REASONS)[number];

export type AgentSettingsOpenResult =
  | { status: 'opened' }
  | { status: 'link'; url: string }
  | { status: 'rejected'; reason: AgentSettingsOpenRejectionReason };

export interface AgentSettingsPort<H> {
  aiGatewayEnabled?(): boolean;
  aiGateway?(
    action: AiGatewayAction,
    call: AgentActionCall<H>,
  ): Promise<AgentJson>;
  open(
    route: SettingsRoute,
    call: AgentActionCall<H>,
  ): Promise<AgentSettingsOpenResult>;
}
