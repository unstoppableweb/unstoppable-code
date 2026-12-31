'use client';

import { useEffect, useState, type JSX } from 'react';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';
import { useSettingsClient, useSettingsMultipleAiGateways } from '../host';
import { useSettingsLoadFailure, type SettingsFailure } from '../errors';
import { getOrganizationConfig } from '../organization/team-api';
import { AiGatewayEditor } from './AiGatewayEditor';
import { AiGatewayListEditor } from './AiGatewayList';
import {
  organizationGatewayEditorConfig,
  personalGatewayEditorConfig,
  useOrganizationAiGatewayAdapter,
  usePersonalAiGatewayAdapter,
  type AiGatewayEditorConfig,
} from './ai-gateway-adapter';
import { AI_GATEWAY_ERROR_SCOPE } from './ai-gateway-copy';
import { OrganizationAiGatewayLoading } from './ai-gateway-skeleton';

/**
 * Settings → AI gateway for an organization's owners and admins: the gateway
 * the organization offers its members. Whether members must use only it is
 * a member policy, so that switch stays in Policies. Personal's gateway is
 * its owner's account gateway, so it reads and saves through the account
 * operations, which refuse a save once Personal changes.
 */
export function OrganizationAiGatewaySection({
  detail,
}: {
  readonly detail: OrganizationDetail;
}): JSX.Element {
  const multiple = useSettingsMultipleAiGateways();
  return multiple ? (
    <OrganizationAiGatewayList detail={detail} />
  ) : (
    <OrganizationAiGatewaySingle detail={detail} />
  );
}

/** The gateway list (CAN-10012), where the server keeps lists. */
function OrganizationAiGatewayList({
  detail,
}: {
  readonly detail: OrganizationDetail;
}): JSX.Element {
  const client = useSettingsClient();
  const organizationAdapter = useOrganizationAiGatewayAdapter(
    client,
    detail.id,
    detail.name,
  );
  const personalAdapter = usePersonalAiGatewayAdapter(client, detail.id);
  // The fallback single editor names the section itself; the list names it
  // here, so the page has one section whichever shows.
  return (
    <AiGatewayListEditor
      key={detail.id}
      adapter={
        detail.isPersonal === true ? personalAdapter : organizationAdapter
      }
      single={<OrganizationAiGatewaySingle detail={detail} />}
      testId="organization-ai-gateway-section"
    />
  );
}

function OrganizationAiGatewaySingle({
  detail,
}: {
  readonly detail: OrganizationDetail;
}): JSX.Element {
  const client = useSettingsClient();
  const loadFailure = useSettingsLoadFailure(AI_GATEWAY_ERROR_SCOPE);
  const personal = detail.isPersonal === true;
  const organizationAdapter = useOrganizationAiGatewayAdapter(
    client,
    detail.id,
    detail.name,
  );
  const personalAdapter = usePersonalAiGatewayAdapter(client, detail.id);
  const adapter = personal ? personalAdapter : organizationAdapter;
  // `undefined` while loading; Personal reads `null` before a gateway exists.
  const [config, setConfig] = useState<
    AiGatewayEditorConfig | null | undefined
  >(undefined);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setConfig(undefined);
    const read = personal
      ? client
          .read('account.settings.ai-gateway.read', {})
          .then(({ gateway, useInCloudChats, gatewayKind }) =>
            personalGatewayEditorConfig(gateway, useInCloudChats, gatewayKind),
          )
      : getOrganizationConfig(client, detail.id).then(
          organizationGatewayEditorConfig,
        );
    void read.then(
      (loaded) => {
        if (cancelled) return;
        setConfig(loaded);
        // The latest read wins: a failure kept from an earlier one (a desktop
        // Settings page reads again each time it is shown) ends with it.
        setError(null);
      },
      (err: unknown) => {
        if (!cancelled) setError(loadFailure(err));
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [client, detail.id, personal, loadFailure, attempt]);

  if (error)
    return (
      <ErrorBanner
        errorSource="organization-ai-gateway-section"
        error={error.copy}
        details={error.details}
        onRetry={() => {
          setError(null);
          setAttempt((value) => value + 1);
        }}
      />
    );
  if (config === undefined)
    return (
      <DelayedLoadingPlaceholder>
        <OrganizationAiGatewayLoading />
      </DelayedLoadingPlaceholder>
    );
  return (
    <div data-testid="organization-ai-gateway-section">
      <AiGatewayEditor key={detail.id} adapter={adapter} initial={config} />
    </div>
  );
}
