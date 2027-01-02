import { type JSX, useEffect, useMemo, useState } from 'react';
import { ModelGatewayNotice } from '@canopy/ui-app';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  findGatewayForOrganization,
  selectGatewayForOwner,
  useOrgModelGatewayList,
  useOrgModelGateways,
  usePersonalModelGatewayList,
  useRoutedPersonalModelGateway,
} from '@/hooks/useOrgModelGateway';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import {
  MODEL_GATEWAY_CREDENTIAL_CHANGED_EVENT,
  subscribeToConnectionChange,
} from '@/lib/integrationConnectionEvents';
import { modelGatewayCredentialTarget } from '@/lib/model-gateway-credential-target';

type KeyState =
  | { status: 'loading' }
  | { status: 'ok' }
  | { status: 'missing' }
  | { status: 'rejected'; reason: string | null }
  | { status: 'stale-endpoint' };

export function ModelGatewayKeyBanner({
  selectedGatewayOrganizationId,
  selectedAiGatewayId,
}: {
  selectedGatewayOrganizationId?: string;
  selectedAiGatewayId?: string;
}): JSX.Element | null {
  const gateways = useOrgModelGateways();
  const personal = useRoutedPersonalModelGateway();
  const personalList = usePersonalModelGatewayList();
  const organizationList = useOrgModelGatewayList();
  const activeOwner = useModelCatalogStore((state) => state.activeOwner);
  const gateway = useMemo(() => {
    if (selectedGatewayOrganizationId && selectedAiGatewayId) {
      const listed = [...personalList, ...(organizationList ?? [])].find(
        (candidate) =>
          candidate.organizationId === selectedGatewayOrganizationId &&
          candidate.gatewayId === selectedAiGatewayId,
      );
      if (listed) return listed;
    }
    if (selectedGatewayOrganizationId === personal?.organizationId)
      return personal;
    if (activeOwner?.kind === 'personal') return personal;
    if (!gateways) return null;
    if (selectedGatewayOrganizationId) {
      return findGatewayForOrganization(
        gateways,
        selectedGatewayOrganizationId,
      );
    }
    if (activeOwner) return selectGatewayForOwner(gateways, activeOwner);
    return (
      gateways.find((candidate) => candidate.enforced) ?? gateways[0] ?? null
    );
  }, [
    gateways,
    personal,
    personalList,
    organizationList,
    activeOwner,
    selectedGatewayOrganizationId,
    selectedAiGatewayId,
  ]);
  const openSettings = useNavigationStore((state) => state.openSettings);
  const [keyState, setKeyState] = useState<KeyState>({ status: 'loading' });

  const organizationId = gateway?.organizationId;
  const baseUrl = gateway?.baseUrl;
  const gatewayId =
    gateway?.isDefault === false ? gateway.gatewayId : undefined;

  useEffect(() => {
    if (!organizationId) {
      setKeyState({ status: 'loading' });
      return;
    }
    let cancelled = false;
    const readCredential = async (): Promise<void> => {
      try {
        const record = await window.api.loadModelGatewayCredential(
          organizationId,
          undefined,
          gatewayId,
        );
        if (cancelled) return;
        if (record.secureStorageFailure || !record.storageAvailable) {
          setKeyState({ status: 'ok' });
          return;
        }
        if (!record.hasKey) {
          setKeyState({
            status: record.keyForOtherUrl ? 'stale-endpoint' : 'missing',
          });
          return;
        }
        if (
          baseUrl &&
          record.baseUrlAtSave &&
          record.baseUrlAtSave !== baseUrl
        ) {
          setKeyState({ status: 'stale-endpoint' });
          return;
        }
        setKeyState(
          record.lastError
            ? { status: 'rejected', reason: record.lastError }
            : { status: 'ok' },
        );
      } catch {
        if (!cancelled) setKeyState({ status: 'ok' });
      }
    };
    void readCredential();
    const unsubscribe = subscribeToConnectionChange(
      MODEL_GATEWAY_CREDENTIAL_CHANGED_EVENT,
      () => void readCredential(),
    );
    const unsubscribeRuntime =
      window.api.onModelGatewayCredentialChanged?.((changedOrganizationId) => {
        if (changedOrganizationId === organizationId) void readCredential();
      }) ?? ((): void => undefined);
    return (): void => {
      cancelled = true;
      unsubscribe();
      unsubscribeRuntime();
    };
  }, [organizationId, baseUrl, gatewayId]);

  if (!gateway) return null;
  if (keyState.status === 'loading' || keyState.status === 'ok') return null;
  if (
    keyState.status === 'missing' &&
    !gateway.enforced &&
    selectedGatewayOrganizationId !== gateway.organizationId
  ) {
    return null;
  }

  const title =
    keyState.status === 'missing'
      ? 'Your AI gateway needs a key'
      : keyState.status === 'stale-endpoint'
        ? 'Your AI gateway moved'
        : 'Your AI gateway rejected your key';
  const personalGateway = gateway.organizationId === personal?.organizationId;
  const message = personalGateway
    ? keyState.status === 'missing'
      ? `Add your ${gateway.organizationName} key in Providers to send this.`
      : keyState.status === 'stale-endpoint'
        ? 'Add a key for the new one in Providers.'
        : 'Save a current key in Providers.'
    : keyState.status === 'missing'
      ? `${gateway.organizationName} routes your agents through its own AI gateway, so add your gateway key to send this.`
      : keyState.status === 'stale-endpoint'
        ? `${gateway.organizationName} moved its AI gateway, so add a key for the new one to send this.`
        : `${gateway.organizationName} didn't accept your gateway key, so paste a current one or ask an org admin for a new key.`;

  return (
    <ModelGatewayNotice
      notice={{ title, message }}
      keyAction={{
        state: keyState.status,
        onAddKey: () =>
          openSettings('account', {
            scrollTo: modelGatewayCredentialTarget(
              gateway.organizationId,
              gatewayId,
            ),
          }),
      }}
    />
  );
}
