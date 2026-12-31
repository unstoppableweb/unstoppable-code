import { useEffect, useState } from 'react';
import type { AiGatewayDeviceKeyStatus } from '@canopy/ui-app/settings/host';
import {
  MODEL_GATEWAY_CREDENTIAL_CHANGED_EVENT,
  subscribeToConnectionChange,
} from '@/lib/integrationConnectionEvents';
import { useCanopyCloudAccountState } from './useCanopyCloudAccountState';

export function useGatewayKeyStatus(
  organizationId: string | null,
  baseUrl: string | null,
  revision = 0,
  gatewayId?: string,
): AiGatewayDeviceKeyStatus {
  const [status, setStatus] = useState<AiGatewayDeviceKeyStatus>('loading');
  const [changes, setChanges] = useState(0);
  const { account } = useCanopyCloudAccountState();
  useEffect(() => {
    if (organizationId === null) return undefined;
    const bump = (): void => setChanges((count) => count + 1);
    const unsubscribe = subscribeToConnectionChange(
      MODEL_GATEWAY_CREDENTIAL_CHANGED_EVENT,
      bump,
    );
    const unsubscribeMain =
      window.api.onModelGatewayCredentialChanged?.(
        (changed, changedGateway) => {
          if (
            changed === organizationId &&
            (gatewayId === undefined ||
              changedGateway === undefined ||
              changedGateway === gatewayId)
          )
            bump();
        },
      ) ?? ((): void => undefined);
    const unsubscribeDeviceUse =
      window.api.modelGatewayDeviceUse.onChanged(bump);
    return (): void => {
      unsubscribe();
      unsubscribeMain();
      unsubscribeDeviceUse();
    };
  }, [organizationId, gatewayId]);
  useEffect(() => {
    if (organizationId === null || baseUrl === null) {
      setStatus('loading');
      return undefined;
    }
    let cancelled = false;
    void window.api
      .loadModelGatewayCredential(organizationId, baseUrl, gatewayId)
      .then(
        (stored) => {
          if (cancelled) return;
          setStatus(
            stored.secureStorageFailure || !stored.storageAvailable
              ? 'unavailable'
              : stored.notUsedOnThisComputer
                ? 'not-used'
                : stored.hasKey
                  ? stored.lastError
                    ? 'rejected'
                    : 'saved'
                  : stored.keyForOtherUrl
                    ? 'old-url'
                    : 'missing',
          );
        },
        () => {
          if (!cancelled) setStatus('unavailable');
        },
      );
    return (): void => {
      cancelled = true;
    };
  }, [organizationId, baseUrl, gatewayId, revision, changes, account]);
  return status;
}
