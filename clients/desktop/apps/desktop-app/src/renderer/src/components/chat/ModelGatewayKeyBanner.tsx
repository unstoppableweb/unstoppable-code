import { type JSX, useEffect, useMemo, useState } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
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
  /** Saved against a URL the admin has since changed — the key is for a different endpoint. */
  | { status: 'stale-endpoint' };

/**
 * The composer's answer to "why can't I send this?" when the reason is the
 * organization's model gateway.
 *
 * It shares the slot with the AI Credits exhausted and org-lapsed banners on
 * purpose: this is the place a user already looks when a turn cannot be sent
 * for a billing or access reason, and one more bespoke surface would just be
 * one more place to check.
 *
 * Renders only when there is something to DO. An additive gateway with no key
 * stays quiet while another model is selected, but becomes actionable when the
 * current model uses that gateway. Rejected keys and retired endpoints always
 * remain visible because the user already configured them and must repair them.
 *
 * The gateway is the selected model's org when that model is a gateway row,
 * else the gateway of the org that owns the active work. Never an unrelated
 * org: Personal work only sees a banner for a gateway row it selected. With
 * the owner unknown every org applies, so an enforcing gateway is preferred.
 */
export function ModelGatewayKeyBanner({
  selectedGatewayOrganizationId,
  selectedAiGatewayId,
}: {
  selectedGatewayOrganizationId?: string;
  /** The selected model's gateway when it is not its owner's default. */
  selectedAiGatewayId?: string;
}): JSX.Element | null {
  const gateways = useOrgModelGateways();
  const personal = useRoutedPersonalModelGateway();
  const personalList = usePersonalModelGatewayList();
  const organizationList = useOrgModelGatewayList();
  const activeOwner = useModelCatalogStore((state) => state.activeOwner);
  const gateway = useMemo(() => {
    // A model of another gateway in the owner's list (CAN-10012) speaks for
    // that gateway and its own key, not the default's.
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
    // Owner unknown (org projects off, or the context not hydrated): every
    // org applies under the legacy union, so keep the account-wide read.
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
        if (!record.apiKey.trim()) {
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
        // A failed read is not evidence of a missing key; stay quiet rather
        // than accuse the user of something we cannot see.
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
        // Any of the owner's gateways: the default reads without an id.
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

  // Short title for the state, then the org-specific explanation and remedy
  // on the same line.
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
    <Notice
      intent="attention"
      title={title}
      data-testid="chat-input-model-gateway-key-banner"
      data-gateway-key-state={keyState.status}
      actions={
        <NoticeButton
          variant="primary"
          data-testid="chat-input-model-gateway-key-banner-action"
          onClick={(): void =>
            // The key row of the gateway this banner is about, yours or an
            // organization's.
            openSettings('account', {
              scrollTo: modelGatewayCredentialTarget(
                gateway.organizationId,
                gatewayId,
              ),
            })
          }
        >
          Add gateway key
        </NoticeButton>
      }
    >
      {message}
    </Notice>
  );
}
