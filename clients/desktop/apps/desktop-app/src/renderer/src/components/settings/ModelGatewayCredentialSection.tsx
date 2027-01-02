import { useState, type JSX } from 'react';
import { Network } from '@canopy/ui-shared/icons/AppIcons';
import { SettingsMarkLabel } from '@canopy/ui-shared/components';
import type { OrgModelGateway } from '@/hooks/useOrgModelGateway';
import { modelGatewayCredentialTarget } from '@/lib/model-gateway-credential-target';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DesktopAiGatewayConnectionKey } from './hosted/DesktopAiGatewayConnectionKey';
import { SettingsRow } from './SettingsLayout';

export function ModelGatewayCredentialSection({
  gateway,
  personal = false,
}: {
  readonly gateway: OrgModelGateway;
  readonly personal?: boolean;
}): JSX.Element {
  const [ready, setReady] = useState(false);
  const title =
    gateway.gatewayId !== undefined ||
    /\bgateway$/i.test(gateway.organizationName.trim())
      ? gateway.organizationName
      : `${gateway.organizationName} gateway`;
  const models = `${gateway.modelIds.length} ${gateway.modelIds.length === 1 ? 'model' : 'models'}`;
  const readySubtitle =
    gateway.gatewayId !== undefined && gateway.isDefault
      ? `${models} · default`
      : models;
  return (
    <div
      data-testid={modelGatewayCredentialTarget(
        gateway.organizationId,
        gateway.isDefault === false ? gateway.gatewayId : undefined,
      )}
      data-organization-id={gateway.organizationId}
      {...(gateway.gatewayId ? { 'data-gateway-id': gateway.gatewayId } : {})}
    >
      <SettingsRow
        label={
          <SettingsMarkLabel
            mark={<Network size="md" className="shrink-0 fg-primary" />}
            title={<span className={REPLAY_MASK_CLASS}>{title}</span>}
            subtitle={
              <span data-testid="model-gateway-key-status">
                {ready
                  ? readySubtitle
                  : personal
                    ? `Add your key to use ${gateway.organizationName} on this computer.`
                    : `${models}. Add your API key to use them.`}
              </span>
            }
          />
        }
        control={
          <DesktopAiGatewayConnectionKey
            organizationId={gateway.organizationId}
            baseUrl={gateway.baseUrl}
            {...(gateway.gatewayId ? { gatewayId: gateway.gatewayId } : {})}
            revision={0}
            label="API key"
            onReadinessChange={setReady}
          />
        }
      />
    </div>
  );
}
