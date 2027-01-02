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
