'use client';

import { useState, type JSX } from 'react';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import type { SettingsPageProps } from '../pages/page-props';
import { useSettingsClient, useSettingsMultipleAiGateways } from '../host';
import { AiGatewayEditor } from './AiGatewayEditor';
import { AiGatewayListEditor } from './AiGatewayList';
import { DeviceAiGatewayChoiceNotice } from './DeviceAiGatewayChoiceNotice';
import {
  personalGatewayEditorConfig,
  usePersonalAiGatewayAdapter,
} from './ai-gateway-adapter';

export function AccountAiGatewayPage({
  page,
}: SettingsPageProps<'account.ai-gateway'>): JSX.Element {
  const client = useSettingsClient();
  const adapter = usePersonalAiGatewayAdapter(client, page.data.organizationId);
  const multiple = useSettingsMultipleAiGateways();
  const [replaced, setReplaced] = useState<{
    gateway: PersonalAiGatewayConfig | null;
    useInCloudChats: boolean;
    gatewayKind: AiGatewayKind | null;
  } | null>(null);
  const reloadGateway = (): void => {
    void client.read('account.settings.ai-gateway.read', {}).then(
      ({ gateway, useInCloudChats, gatewayKind }) =>
        setReplaced({ gateway, useInCloudChats, gatewayKind }),
      () => setReplaced(null),
    );
  };
  const editor = (
    <AiGatewayEditor
      key={`${page.data.organizationId}/${replaced?.gateway?.revision ?? ''}`}
      adapter={adapter}
      initial={
        replaced
          ? personalGatewayEditorConfig(
              replaced.gateway,
              replaced.useInCloudChats,
              replaced.gatewayKind,
            )
          : personalGatewayEditorConfig(
              page.data.gateway,
              page.data.useInCloudChats,
              page.data.gatewayKind,
            )
      }
    />
  );
  return (
    <>
      <DeviceAiGatewayChoiceNotice onAccountGatewayReplaced={reloadGateway} />
      {multiple ? (
        <AiGatewayListEditor
          key={`${page.data.organizationId}/${replaced?.gateway?.revision ?? ''}`}
          adapter={adapter}
          single={editor}
        />
      ) : (
        editor
      )}
    </>
  );
}
