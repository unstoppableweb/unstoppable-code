import { useEffect } from 'react';
import { showDeviceAiGatewayConflictToast } from '@/lib/deviceAiGatewayConflict';

export function DeviceAiGatewayConflictNotice(): null {
  useEffect(
    () =>
      window.api.localModelGateway.onMigrationConflict(
        showDeviceAiGatewayConflictToast,
      ),
    [],
  );
  return null;
}
