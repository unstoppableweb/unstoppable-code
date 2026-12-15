import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import { useCanopyCloudAccountState } from './useCanopyCloudAccountState';

/**
 * Whether this desktop shows an owner's list of AI gateways (CAN-10012): the
 * signed-in account's server announces `ai-gateway-list-v1`. Self-hosted and
 * older servers lack the capability, so their owners keep the single-gateway
 * editor and one Providers row.
 */
export function useMultipleAiGateways(): boolean {
  const { account } = useCanopyCloudAccountState();
  return account?.capabilities.includes(AI_GATEWAY_LIST_CAPABILITY) === true;
}
