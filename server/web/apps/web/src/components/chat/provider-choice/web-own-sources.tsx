'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type {
  AnyProviderSourceFacts,
  ProviderChoiceModel,
  ProviderChoiceRow,
  ProviderChoiceTarget,
  ProviderConnection,
} from '@canopy/app-state/provider-choice';
import {
  PROVIDER_KEY_PROVIDERS,
  type ProviderKeyStatus,
} from '@canopy/protocol/canopy-core';
import type { ModelCatalog } from '@canopy/protocol/models';
import {
  providerKeyRowName,
  type ProviderChoicePresentations,
} from '@canopy/ui-app/providers';
import {
  AiGatewaySetupDialog,
  aiGatewayPresentation,
} from '@canopy/ui-app/settings/ai-gateway/AiGatewayEntry';
import { useSettingsClient } from '@canopy/ui-app/settings/host';
import { useProviderKeys } from '@canopy/ui-app/settings/model-providers/use-provider-keys';
import { ModelProviderIcon } from '@canopy/ui-shared/components';
import { KEY_SOURCE, renderOwnKeyRow } from '../own-key-choice-rows';
import { gatewaySummaryOf, usePersonalGatewaySetup } from './personal-gateway';

type KeyHarness = 'claude' | 'codex';

const CONTINUE_NAME: Record<KeyHarness | 'gateway', string> = {
  claude: 'your Claude key',
  codex: 'your ChatGPT key',
  gateway: 'your AI gateway',
};

function keyConnection(status: ProviderKeyStatus | null): ProviderConnection {
  if (status === null) return { kind: 'checking' };
  return status.status === 'saved'
    ? { kind: 'ready' }
    : { kind: 'not-connected' };
}

function keyDescription(status: ProviderKeyStatus | null): string {
  if (status?.status === 'rejected') return 'Key rejected. Save it again.';
  if (status?.status === 'saved')
    return status.keyHint === null
      ? 'Connected'
      : `Connected · ends in ${status.keyHint}`;
  return 'Use your own key for cloud chats.';
}

type CatalogHarness = ModelCatalog[number]['harness'];

interface CatalogModel extends ProviderChoiceModel {
  readonly harness: CatalogHarness;
}

export interface OwnSourceModel {
  readonly id: string;
  readonly harness: CatalogHarness;
}

function fundedModels(
  catalog: ModelCatalog | undefined,
  funding: 'provider-key' | 'org-gateway',
  harness?: KeyHarness,
): CatalogModel[] {
  return (catalog ?? [])
    .filter(
      (option) =>
        option.funding === funding &&
        (harness === undefined || option.harness === harness),
    )
    .map((option) => ({
      id: option.id,
      label: option.label,
      harness: option.harness,
    }));
}

function twinOf(
  models: readonly CatalogModel[],
  target: ProviderChoiceTarget,
  harness: string | undefined,
): CatalogModel | undefined {
  const label = target.kind === 'continue-chat' ? target.model?.label : null;
  if (label === undefined || label === null) return undefined;
  const lower = label.toLowerCase();
  return models.find(
    (model) =>
      (harness === undefined || model.harness === harness) &&
      lower.endsWith(model.label.toLowerCase()),
  );
}

function modelFacts(
  models: readonly CatalogModel[],
  target: ProviderChoiceTarget,
  harness: string | undefined,
): Pick<AnyProviderSourceFacts, 'equivalentModel' | 'defaultModel'> {
  const runnable =
    harness === undefined
      ? models
      : models.filter((model) => model.harness === harness);
  const twin = twinOf(runnable, target, harness);
  const fallback = runnable[0];
  return {
    ...(twin !== undefined ? { equivalentModel: plain(twin) } : {}),
    ...(fallback !== undefined ? { defaultModel: plain(fallback) } : {}),
  };
}

function plain(model: CatalogModel): ProviderChoiceModel {
  return { id: model.id, label: model.label };
}

export interface WebOwnSourcesInput {
  readonly catalog: ModelCatalog | undefined;
  readonly target: ProviderChoiceTarget;
  readonly harness?: string;
  readonly onKeyConnected?: () => void;
  readonly active?: boolean;
}

export interface WebOwnSources {
  readonly enabled: boolean;
  readonly sources: readonly AnyProviderSourceFacts[];
  readonly presentation: ProviderChoicePresentations;
  readonly renderRow: (row: ProviderChoiceRow) => ReactNode | undefined;
  readonly continueName: (source: string | null) => string;
  readonly modelOf: (row: ProviderChoiceRow) => OwnSourceModel | null;
  readonly loaded: boolean;
  readonly gatewayOffered: boolean;
  readonly openGatewaySetup: (onDone?: () => void) => void;
  readonly gatewayDialog: ReactNode;
}

export function useWebOwnSources({
  catalog,
  target,
  harness,
  onKeyConnected,
  active = true,
}: WebOwnSourcesInput): WebOwnSources {
  const client = useOptionalCanopyClient();
  const enabled = active && client?.capabilities.providerApiKeys === true;
  const keys = useProviderKeys(enabled ? client?.providerKeys : undefined);
  const read = keys.loaded;

  const staleRefreshedRef = useRef(false);
  const savedWithoutModels =
    enabled &&
    read &&
    catalog !== undefined &&
    PROVIDER_KEY_PROVIDERS.some(
      (provider) =>
        keys.statusFor(provider).status === 'saved' &&
        fundedModels(catalog, 'provider-key', KEY_SOURCE[provider]).length ===
          0,
    );
  useEffect(() => {
    if (!savedWithoutModels || staleRefreshedRef.current) return;
    staleRefreshedRef.current = true;
    onKeyConnected?.();
  }, [onKeyConnected, savedWithoutModels]);

  const gatewayModels = useMemo(
    () => fundedModels(catalog, 'org-gateway'),
    [catalog],
  );
  const {
    setup: gatewaySetup,
    settled: gatewaySettled,
    saved: gatewaySaved,
  } = usePersonalGatewaySetup(enabled);
  const settingsClientForDialog = useSettingsClient();
  const gatewayReady = gatewayModels.length > 0;
  const gatewayOffered = enabled && (gatewayReady || gatewaySetup !== null);
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const gatewayDoneRef = useRef<(() => void) | null>(null);

  const sources = useMemo((): AnyProviderSourceFacts[] => {
    if (!enabled) return [];
    const keyRows = PROVIDER_KEY_PROVIDERS.map(
      (provider): AnyProviderSourceFacts => {
        const source = KEY_SOURCE[provider];
        const models = fundedModels(catalog, 'provider-key', source);
        const crossHarness = harness !== undefined && harness !== source;
        return {
          source,
          connection: keyConnection(read ? keys.statusFor(provider) : null),
          connectable: true,
          modelsAfterConnect: true,
          runsTargetModel: false,
          ...(crossHarness ? { unsupported: 'cross-harness' as const } : {}),
          ...modelFacts(models, target, harness),
        };
      },
    );
    const gateway: AnyProviderSourceFacts[] = gatewayReady
      ? [
          {
            source: 'gateway',
            connection: { kind: 'ready' },
            connectable: false,
            runsTargetModel: false,
            ...modelFacts(gatewayModels, target, harness),
          },
        ]
      : gatewaySetup !== null
        ? [
            {
              source: 'gateway',
              connection: { kind: 'not-connected' },
              connectable: true,
              modelsAfterConnect: true,
              runsTargetModel: false,
            },
          ]
        : [];
    return [...keyRows, ...gateway];
  }, [
    catalog,
    enabled,
    gatewayModels,
    gatewayReady,
    gatewaySetup,
    harness,
    keys,
    read,
    target,
  ]);

  const presentation = useMemo<ProviderChoicePresentations>(
    () => ({
      claude: {
        name: providerKeyRowName('anthropic'),
        icon: <ModelProviderIcon provider="claude" size={16} aria-hidden />,
        description: keyDescription(read ? keys.statusFor('anthropic') : null),
      },
      codex: {
        name: providerKeyRowName('openai'),
        icon: <ModelProviderIcon provider="codex" size={16} aria-hidden />,
        description: keyDescription(read ? keys.statusFor('openai') : null),
      },
      gateway: aiGatewayPresentation(
        gatewaySetup?.summary ?? null,
        gatewayReady,
      ),
    }),
    [gatewayReady, gatewaySetup, keys, read],
  );

  const renderRow = useCallback(
    (row: ProviderChoiceRow): ReactNode | undefined =>
      enabled && row.action === 'connect'
        ? renderOwnKeyRow(row, {
            keys,
            surface: 'choose_provider',
            onConnected: () => onKeyConnected?.(),
            ...(onKeyConnected !== undefined
              ? { onRemoved: onKeyConnected }
              : {}),
          })
        : undefined,
    [enabled, keys, onKeyConnected],
  );

  const continueName = useCallback((source: string | null): string => {
    if (source === 'claude' || source === 'codex' || source === 'gateway')
      return CONTINUE_NAME[source];
    return '';
  }, []);

  const modelOf = useCallback(
    (row: ProviderChoiceRow): OwnSourceModel | null => {
      const model =
        row.outcome.kind === 'same-model'
          ? (row.outcome.route ?? row.outcome.model)
          : row.outcome.kind === 'switch-model'
            ? row.outcome.target
            : undefined;
      if (model === undefined) return null;
      const option = catalog?.find((entry) => entry.id === model.id);
      return option === undefined
        ? null
        : { id: option.id, harness: option.harness };
    },
    [catalog],
  );

  const openGatewaySetup = useCallback((onDone?: () => void): void => {
    gatewayDoneRef.current = onDone ?? null;
    setGatewayOpen(true);
  }, []);
  const closeGatewaySetup = useCallback((): void => {
    setGatewayOpen(false);
    const done = gatewayDoneRef.current;
    gatewayDoneRef.current = null;
    done?.();
  }, []);
  const gatewayDialog =
    gatewayOpen && gatewaySetup !== null ? (
      <AiGatewaySetupDialog
        client={settingsClientForDialog}
        organizationId={gatewaySetup.organizationId}
        onClose={closeGatewaySetup}
        onSaved={(config) => {
          gatewaySaved(config);
          if (gatewaySummaryOf(gatewaySetup.organizationId, config) !== null)
            onKeyConnected?.();
          closeGatewaySetup();
        }}
        testIdPrefix="choose-provider-ai-gateway"
      />
    ) : null;

  return {
    enabled,
    loaded: !enabled || (read && gatewaySettled),
    sources,
    presentation,
    renderRow,
    continueName,
    modelOf,
    gatewayOffered,
    openGatewaySetup,
    gatewayDialog,
  };
}
