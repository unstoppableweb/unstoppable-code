import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { hasHydratedGatewayCatalog } from '@canopy/desktop-shared/types';
import type {
  BillingReadinessFact,
  BillingReadinessFactState,
} from '@canopy/app-state/provider-choice';
import {
  getRendererBillingLaneAvailability,
  getRendererBillingLaneFactsVersion,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';
import {
  getDesktopBillingGateSnapshot,
  publishDesktopBillingReadiness,
  subscribeDesktopBillingGate,
  type DesktopBillingGateSnapshot,
} from '@/stores/billingReadinessRuntime';
import { personalGatewaySwitch } from '@/stores/chat/defaults';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { useCanopyCloudAccountState } from './useCanopyCloudAccountState';
import { useOrgModelGateways } from './useOrgModelGateway';
import { useOllamaReadiness } from './useOllamaReadiness';
import { useCursorChatAvailability } from './useCursorChatAvailable';
import { useCopilotChatAvailability } from './useCopilotChatAvailable';
import { useOpenCodeChatAvailability } from './useOpenCodeChatAvailable';

function triState(value: boolean | undefined): BillingReadinessFactState {
  if (value === undefined) return 'unknown';
  return value ? 'ready' : 'unavailable';
}

export function useDesktopBillingReadinessSync(): void {
  const laneFactsVersion = useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getRendererBillingLaneFactsVersion,
    getRendererBillingLaneFactsVersion,
  );
  const modelFactsVersion = useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const { account } = useCanopyCloudAccountState();
  const orgGateways = useOrgModelGateways();
  const ollama = useOllamaReadiness();
  const cursor = useCursorChatAvailability(true);
  const copilot = useCopilotChatAvailability(true);
  const opencode = useOpenCodeChatAvailability(true);
  const antigravitySnapshot = useModelCatalogStore((state) =>
    state.snapshot === null || state.snapshot === undefined
      ? undefined
      : (state.snapshot.antigravity?.length ?? 0) > 0,
  );
  const scopeKey =
    account === null
      ? null
      : (account.personalOrganizationId ??
        (account.hasApiKey ? 'signed-in' : 'signed-out'));

  useEffect(() => {
    const availability = getRendererBillingLaneAvailability();
    const gateway = personalGatewaySwitch();
    const facts: BillingReadinessFact[] = [
      { id: 'claude', state: triState(availability.claudeNativeAuth) },
      { id: 'codex', state: triState(availability.codexNativeAuth) },
      { id: 'credits', state: triState(availability.creditsEligible) },
      {
        id: 'gateway',
        state:
          gateway.model !== undefined
            ? 'ready'
            : hasHydratedGatewayCatalog()
              ? 'unavailable'
              : 'unknown',
      },
      {
        id: 'org-gateway',
        state:
          orgGateways === undefined
            ? 'unknown'
            : orgGateways.length > 0
              ? 'ready'
              : 'unavailable',
      },
      { id: 'ollama', state: ollama },
      { id: 'cursor', state: triState(cursor) },
      { id: 'copilot', state: triState(copilot) },
      { id: 'opencode', state: triState(opencode) },
      { id: 'antigravity', state: triState(antigravitySnapshot) },
    ];
    publishDesktopBillingReadiness(facts, scopeKey);
  }, [
    laneFactsVersion,
    modelFactsVersion,
    orgGateways,
    ollama,
    cursor,
    copilot,
    opencode,
    antigravitySnapshot,
    scopeKey,
  ]);
}

export function useDesktopBillingGate(): DesktopBillingGateSnapshot {
  const snapshot = useSyncExternalStore(
    subscribeDesktopBillingGate,
    getDesktopBillingGateSnapshot,
    getDesktopBillingGateSnapshot,
  );
  const gateEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key),
  );
  return useMemo(
    (): DesktopBillingGateSnapshot =>
      gateEnabled || !snapshot.gate.shown
        ? snapshot
        : { ...snapshot, gate: { ...snapshot.gate, shown: false } },
    [gateEnabled, snapshot],
  );
}
