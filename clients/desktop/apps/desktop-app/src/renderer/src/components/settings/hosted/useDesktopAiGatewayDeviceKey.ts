import type {
  AiGatewayDeviceKeyInput,
  AiGatewayDeviceKeyStatus,
} from '@canopy/ui-app/settings/host';
import { useGatewayKeyStatus } from '@/hooks/useGatewayKeyStatus';

export function useDesktopAiGatewayDeviceKey({
  organizationId,
  baseUrl,
  gatewayId,
  revision,
}: AiGatewayDeviceKeyInput): AiGatewayDeviceKeyStatus {
  return useGatewayKeyStatus(organizationId, baseUrl, revision, gatewayId);
}
