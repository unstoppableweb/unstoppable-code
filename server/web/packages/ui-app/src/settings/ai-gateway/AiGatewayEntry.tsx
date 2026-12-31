'use client';

import { useEffect, useState, type JSX } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  Button,
  CenteredLoadingSpinner,
  DialogModal,
  ErrorBanner,
  GATEWAY_ROW_DESCRIPTION,
  GATEWAY_ROW_NAME,
  ModelProviderIcon,
  ReadyStatusLine,
} from '@canopy/ui-shared/components';
import { Network } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  resolveAiGatewayPreset,
  type AiGatewayKind,
  type AiGatewayPresetId,
} from '@canopy/protocol/model-gateway/presets';
import {
  ProviderSourceRow,
  type ProviderChoicePresentation,
} from '../../providers';
import { SettingsHostProvider, type SettingsUiHost } from '../host';
import { AiGatewaySetup, type AiGatewaySetupProps } from './AiGatewaySetup';
import {
  personalGatewayEditorConfig,
  usePersonalAiGatewayAdapter,
  type AiGatewayEditorConfig,
} from './ai-gateway-adapter';

export interface AiGatewaySummary {
  readonly organizationId: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly gatewayKind?: AiGatewayKind | null;
  readonly modelCount: number;
}

export interface AiGatewayEntry {
  readonly client: AccountOrganizationSettingsClient;
  readonly organizationId: string;
  readonly dialogKey: string;
  readonly summary: AiGatewaySummary | null;
  readonly onSaved: (config: AiGatewayEditorConfig) => void;
}

export function gatewayIcon(
  baseUrl: string | undefined,
  gatewayKind?: AiGatewayKind | null,
): JSX.Element {
  const preset =
    baseUrl === undefined ? null : resolveAiGatewayPreset(baseUrl, gatewayKind);
  return preset ? (
    <ModelProviderIcon
      provider={preset.id}
      size="sm"
      aria-hidden
      className="fg-primary"
    />
  ) : (
    <Network size="sm" aria-hidden className="fg-primary" />
  );
}

export function aiGatewayPresentation(
  summary: AiGatewaySummary | null,
  ready: boolean,
): ProviderChoicePresentation {
  if (summary === null) {
    return {
      icon: gatewayIcon(undefined),
      name: GATEWAY_ROW_NAME,
      description: GATEWAY_ROW_DESCRIPTION,
    };
  }
  return {
    icon: gatewayIcon(summary.baseUrl, summary.gatewayKind),
    name: <span className={REPLAY_MASK_CLASS}>{summary.name}</span>,
    description: ready
      ? 'Connected with an API key'
      : 'Add your API key to use this gateway.',
  };
}

export interface ConfiguredAiGatewayRowProps {
  readonly summary: AiGatewaySummary;
  readonly keyReady: boolean | null;
  readonly onEdit: () => void;
  readonly testIdPrefix: string;
}

export function ConfiguredAiGatewayRow({
  summary,
  keyReady,
  onEdit,
  testIdPrefix,
}: ConfiguredAiGatewayRowProps): JSX.Element {
  const one = summary.modelCount === 1;
  const models = `${summary.modelCount} ${one ? 'model' : 'models'}`;
  return (
    <ProviderSourceRow
      dataTestId={testIdPrefix}
      icon={gatewayIcon(summary.baseUrl, summary.gatewayKind)}
      name={<span className={REPLAY_MASK_CLASS}>{summary.name}</span>}
      {...(keyReady === null
        ? {}
        : {
            status: keyReady ? 'connected' : 'pending',
            statusLabel: keyReady ? 'Ready' : 'Add your API key',
            statusTestId: `${testIdPrefix}-status`,
          })}
      description={
        keyReady === false
          ? 'Add your API key to use this gateway.'
          : 'Connected with an API key'
      }
      control={
        <Button
          size="compact"
          data-testid={`${testIdPrefix}-edit`}
          onClick={onEdit}
        >
          Change
        </Button>
      }
    >
      <span
        className="block text-xs fg-secondary"
        data-testid={`${testIdPrefix}-models`}
      >
        {keyReady ? (
          <ReadyStatusLine>{`${models} ${one ? 'is' : 'are'} ready in your chats.`}</ReadyStatusLine>
        ) : (
          models
        )}
      </span>
    </ProviderSourceRow>
  );
}

export interface AiGatewaySetupDialogProps {
  readonly client: AccountOrganizationSettingsClient;
  readonly organizationId: string;
  readonly host?: SettingsUiHost;
  readonly initialPresetId?: AiGatewayPresetId;
  readonly onClose: () => void;
  readonly onSaved: (config: AiGatewayEditorConfig) => void;
  readonly onPendingSaveChange?: AiGatewaySetupProps['onPendingSaveChange'];
  readonly testIdPrefix: string;
}

function AiGatewaySetupDialogBody({
  client,
  organizationId,
  initialPresetId,
  onSaved,
  onPendingSaveChange,
  testIdPrefix,
}: Pick<
  AiGatewaySetupDialogProps,
  | 'client'
  | 'organizationId'
  | 'initialPresetId'
  | 'onSaved'
  | 'onPendingSaveChange'
> & { readonly testIdPrefix: string }): JSX.Element {
  const adapter = usePersonalAiGatewayAdapter(client, organizationId);
  const [current, setCurrent] = useState<
    | { readonly status: 'loading' }
    | { readonly status: 'failed' }
    | {
        readonly status: 'ready';
        readonly config: AiGatewayEditorConfig | null;
      }
  >({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setCurrent({ status: 'loading' });
    void client.read('account.settings.ai-gateway.read', {}).then(
      ({ gateway, useInCloudChats, gatewayKind }) => {
        if (cancelled) return;
        if (gateway && gateway.organizationId !== organizationId) {
          setCurrent({ status: 'failed' });
          return;
        }
        setCurrent({
          status: 'ready',
          config: personalGatewayEditorConfig(
            gateway,
            useInCloudChats,
            gatewayKind,
          ),
        });
      },
      () => {
        if (!cancelled) setCurrent({ status: 'failed' });
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [client, organizationId, attempt]);

  return current.status === 'loading' ? (
    <CenteredLoadingSpinner />
  ) : current.status === 'failed' ? (
    <ErrorBanner
      errorSource={`${testIdPrefix}-dialog`}
      error="Couldn't load your AI gateway. Try again."
      onRetry={() => setAttempt((value) => value + 1)}
    />
  ) : (
    <AiGatewaySetup
      adapter={adapter}
      current={current.config}
      enableOnSave
      layout="dialog"
      {...(initialPresetId ? { initialPresetId } : {})}
      {...(onPendingSaveChange ? { onPendingSaveChange } : {})}
      onSaved={onSaved}
    />
  );
}

export function AiGatewaySetupPanel({
  host,
  testIdPrefix,
  ...body
}: Omit<AiGatewaySetupDialogProps, 'onClose'>): JSX.Element {
  const content = (
    <AiGatewaySetupDialogBody {...body} testIdPrefix={testIdPrefix} />
  );
  return host === undefined ? (
    content
  ) : (
    <SettingsHostProvider host={host}>{content}</SettingsHostProvider>
  );
}

export function AiGatewaySetupDialog({
  onClose,
  testIdPrefix,
  ...panel
}: AiGatewaySetupDialogProps): JSX.Element {
  return (
    <DialogModal
      title="AI gateway"
      subtitle="Connect your own gateway to use its models in your chats, billed to your own account."
      maxWidth="md"
      dataTestId={`${testIdPrefix}-dialog`}
      onClose={onClose}
    >
      <AiGatewaySetupPanel {...panel} testIdPrefix={testIdPrefix} />
    </DialogModal>
  );
}
