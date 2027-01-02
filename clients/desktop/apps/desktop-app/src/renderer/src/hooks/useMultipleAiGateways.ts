import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import { useCanopyCloudAccountState } from './useCanopyCloudAccountState';

export function useMultipleAiGateways(): boolean {
  const { account } = useCanopyCloudAccountState();
  return account?.capabilities.includes(AI_GATEWAY_LIST_CAPABILITY) === true;
}
