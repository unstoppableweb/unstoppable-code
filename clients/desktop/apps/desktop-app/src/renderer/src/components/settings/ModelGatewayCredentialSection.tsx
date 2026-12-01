import { useState, type JSX } from 'react';
import { Network } from '@canopy/ui-shared/icons/AppIcons';
import { SettingsMarkLabel } from '@canopy/ui-shared/components';
import type { OrgModelGateway } from '@/hooks/useOrgModelGateway';
import { modelGatewayCredentialTarget } from '@/lib/model-gateway-credential-target';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DesktopAiGatewayConnectionKey } from './hosted/DesktopAiGatewayConnectionKey';
import { SettingsRow } from './SettingsLayout';

/**
 * A member's own connection key for one AI gateway, as a Settings, Providers
 * row: the gateway's mark in its own column, its name over its state in
 * words, and the key field. One row per gateway (your own first, then each
 * organization's), so a key is always for one gateway.
 */
export function ModelGatewayCredentialSection({
  gateway,
  personal = false,
}: {
  readonly gateway: OrgModelGateway;
  /** Your own gateway: its models show here only once this computer has its key. */
  readonly personal?: boolean;
}): JSX.Element {
  const [ready, setReady] = useState(false);
  const title = /\bgateway$/i.test(gateway.organizationName.trim())
    ? gateway.organizationName
    : `${gateway.organizationName} gateway`;
  const models = `${gateway.modelIds.length} ${gateway.modelIds.length === 1 ? 'model' : 'models'}`;
  return (
    <div
      data-testid={modelGatewayCredentialTarget(gateway.organizationId)}
      data-organization-id={gateway.organizationId}
    >
      <SettingsRow
        label={
          <SettingsMarkLabel
            mark={<Network size="md" className="shrink-0 fg-primary" />}
            title={<span className={REPLAY_MASK_CLASS}>{title}</span>}
            subtitle={
              <span data-testid="model-gateway-key-status">
                {ready
                  ? models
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
            revision={0}
            label="API key"
            onReadinessChange={setReady}
          />
        }
      />
    </div>
  );
}
