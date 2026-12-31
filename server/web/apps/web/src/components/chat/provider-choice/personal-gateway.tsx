'use client';

import { useCallback, useEffect, useState, type JSX } from 'react';
import type {
  AnyProviderSourceFacts,
  ProviderChoiceRow,
} from '@canopy/app-state/provider-choice';
import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { ProviderChoiceActionButton } from '@canopy/ui-app/providers';
import type { AiGatewaySummary } from '@canopy/ui-app/settings/ai-gateway/AiGatewayEntry';
import { useSettingsClient } from '@canopy/ui-app/settings/host';
import { Button } from '@canopy/ui-shared/components';
import { useGuestGate } from '@/components/guest-gate';

interface GatewayConfigFacts {
  readonly enabled: boolean;
  readonly baseUrl: string | null;
  readonly gatewayKind?: AiGatewayKind | null;
  readonly displayName?: string | null;
  readonly models: readonly unknown[];
}

export function gatewaySummaryOf(
  organizationId: string,
  config: GatewayConfigFacts | null,
): AiGatewaySummary | null {
  if (
    config === null ||
    !config.enabled ||
    config.baseUrl === null ||
    config.models.length === 0
  )
    return null;
  return {
    organizationId,
    name: config.displayName || gatewayHostname(config.baseUrl),
    baseUrl: config.baseUrl,
    ...(config.gatewayKind ? { gatewayKind: config.gatewayKind } : {}),
    modelCount: config.models.length,
  };
}

export function gatewaySetUpSourceFacts(
  summary: AiGatewaySummary | null,
): AnyProviderSourceFacts {
  return {
    source: 'gateway',
    connection:
      summary === null ? { kind: 'not-connected' } : { kind: 'ready' },
    connectable: true,
    runsTargetModel: false,
  };
}

export function GatewaySetUpAction({
  row,
  recommended,
  onOpen,
}: {
  readonly row: Pick<ProviderChoiceRow, 'action'>;
  readonly recommended: boolean;
  readonly onOpen: () => void;
}): JSX.Element {
  return row.action === 'set-up' ? (
    <ProviderChoiceActionButton
      source="gateway"
      action="set-up"
      recommended={recommended}
      onClick={onOpen}
    />
  ) : (
    <Button
      size="compact"
      variant="secondary"
      data-testid="provider-choice-action-gateway"
      onClick={onOpen}
    >
      Change
    </Button>
  );
}

export interface PersonalGatewaySetup {
  readonly organizationId: string;
  readonly summary: AiGatewaySummary | null;
}

const GATEWAY_READ_WAIT_MS = 1500;

interface CachedSetup {
  readonly setup: PersonalGatewaySetup | null;
  readonly generation: number;
}

const lastSetups = new Map<string, CachedSetup>();

interface GatewaySetupState {
  readonly accountKey: string | undefined;
  readonly setup: PersonalGatewaySetup | null;
  readonly settled: boolean;
}

function initialState(accountKey: string | undefined): GatewaySetupState {
  const cached =
    accountKey === undefined ? undefined : lastSetups.get(accountKey);
  return {
    accountKey,
    setup: cached?.setup ?? null,
    settled: cached !== undefined,
  };
}

export function usePersonalGatewaySetup(active: boolean): {
  readonly setup: PersonalGatewaySetup | null;
  readonly settled: boolean;
  readonly saved: (config: GatewayConfigFacts) => void;
} {
  const settingsClient = useSettingsClient();
  const { accountKey } = useGuestGate();
  const [stored, setState] = useState(() => initialState(accountKey));
  let state = stored;
  if (stored.accountKey !== accountKey) {
    state = initialState(accountKey);
    setState(state);
  }
  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    const generation =
      accountKey === undefined
        ? 0
        : (lastSetups.get(accountKey)?.generation ?? 0);
    const wait = setTimeout(
      () =>
        setState((current) =>
          current.accountKey === accountKey
            ? { ...current, settled: true }
            : current,
        ),
      GATEWAY_READ_WAIT_MS,
    );
    const answer = (next: PersonalGatewaySetup | null): void => {
      const stale =
        accountKey !== undefined &&
        (lastSetups.get(accountKey)?.generation ?? 0) !== generation;
      if (!stale && accountKey !== undefined)
        lastSetups.set(accountKey, { setup: next, generation });
      if (cancelled) return;
      clearTimeout(wait);
      if (stale) return;
      setState({ accountKey, setup: next, settled: true });
    };
    void settingsClient
      .read('settings.pageData', {
        route: { scope: 'account', page: 'ai-gateway' },
      })
      .then(
        (page) => {
          if (page.kind !== 'account.ai-gateway') {
            answer(null);
            return;
          }
          const { organizationId, gateway, gatewayKind } = page.data;
          answer({
            organizationId,
            summary: gatewaySummaryOf(
              organizationId,
              gateway && { ...gateway, gatewayKind },
            ),
          });
        },
        () => answer(null),
      );
    return (): void => {
      cancelled = true;
      clearTimeout(wait);
    };
  }, [accountKey, active, settingsClient]);
  const { setup } = state;
  const saved = useCallback(
    (config: GatewayConfigFacts): void => {
      if (setup === null) return;
      const next: PersonalGatewaySetup = {
        organizationId: setup.organizationId,
        summary: gatewaySummaryOf(setup.organizationId, config),
      };
      if (accountKey !== undefined)
        lastSetups.set(accountKey, {
          setup: next,
          generation: (lastSetups.get(accountKey)?.generation ?? 0) + 1,
        });
      setState({ accountKey, setup: next, settled: true });
    },
    [accountKey, setup],
  );
  return { setup, settled: state.settled, saved };
}
