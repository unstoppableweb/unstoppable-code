'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import {
  resolveProviderChoices,
  type AnyProviderSourceFacts,
  type CreditsBalanceState,
} from '@canopy/app-state/provider-choice';
import {
  ProviderChoiceActionButton,
  ProviderChooser,
  type ProviderChoicePresentations,
} from '@canopy/ui-app/providers';
import { useCreditsPurchase } from '@canopy/ui-app/credits';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { agentConnectionsIntro } from '@canopy/ui-app/onboarding';
import {
  AiGatewaySetupDialog,
  aiGatewayPresentation,
} from '@canopy/ui-app/settings/ai-gateway/AiGatewayEntry';
import { useProviderKeys } from '@canopy/ui-app/settings/model-providers/use-provider-keys';
import { useSettingsClient } from '@canopy/ui-app/settings/host';
import { Button, HomeSection } from '@canopy/ui-shared/components';
import { useBrandOptional } from '@/components/brand-provider';
import { useGuestGate } from '@/components/guest-gate';
import type { ConnectProvidersOnboarding } from '@/lib/account/connect-providers-onboarding-types';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { DOWNLOAD_URL } from '@/lib/marketing-links';
import {
  recordPaidSendAction,
  type PaidSendOwnSource,
} from '@/lib/paid-send-telemetry';
import {
  ownKeySourceFacts,
  personalCreditsSourceFacts,
  renderOwnKeyRow,
  useCreditsRowPresentation,
} from './own-key-choice-rows';
import {
  GatewaySetUpAction,
  gatewaySetUpSourceFacts,
  gatewaySummaryOf,
} from './provider-choice/personal-gateway';

/** Marks the card done for this account; a failed write may show it again. */
function markConnectProvidersDone(): void {
  void fetchBackendUrl('/v1/account/onboarding/connect-providers', {
    method: 'POST',
  }).catch(() => {
    // The card hides now either way; a lost write only brings it back once.
  });
}

export interface ConnectProvidersCardOptions {
  /** The server's answer for this load; `null` when the card never shows. */
  readonly onboarding: ConnectProvidersOnboarding | null;
  /**
   * The card may show now: a Personal target, no held send. Turning this off
   * hides the card without marking it done.
   */
  readonly eligible: boolean;
  /** The personal wallet, for the AI Credits row. */
  readonly creditsBalance: CreditsBalanceState;
  /** A key or the gateway connected from the card. */
  readonly onSourceConnected: (source: PaidSendOwnSource) => void;
  /** A key was removed: its models leave the catalog. */
  readonly onSourceRemoved?: (() => void) | undefined;
}

export interface ConnectProvidersCard {
  /** The card, in place of the New Task suggestions, or `undefined`. */
  readonly node: ReactNode | undefined;
  /** A first send went out: the card is done for good. */
  readonly finish: () => void;
}

/**
 * The first-visit "Connect your subscriptions" card on `/chat` (CAN-7502): the
 * shared inline provider chooser with the person's own Anthropic and OpenAI
 * keys, their AI gateway and AI Credits as equal rows. Skip, Continue or a
 * first send hides it for good. A hook so the page owns the purchase and
 * the card's state: the New Task view remounts what it hosts when its layout
 * changes.
 */
export function useConnectProvidersCard({
  onboarding,
  eligible,
  creditsBalance,
  onSourceConnected,
  onSourceRemoved,
}: ConnectProvidersCardOptions): ConnectProvidersCard {
  const [done, setDone] = useState(false);
  const visible = onboarding !== null && eligible && !done;
  const finish = useCallback((): void => {
    if (onboarding === null) return;
    setDone((current) => {
      if (!current) markConnectProvidersDone();
      return true;
    });
  }, [onboarding]);
  const shownRef = useRef(false);
  useEffect(() => {
    if (!visible || shownRef.current) return;
    shownRef.current = true;
    recordPaidSendAction({ name: 'paid_send:connect_providers_shown' });
  }, [visible]);
  return {
    node:
      visible && onboarding !== null ? (
        <ConnectProvidersCardView
          onboarding={onboarding}
          creditsBalance={creditsBalance}
          onSourceConnected={onSourceConnected}
          onSourceRemoved={onSourceRemoved}
          onFinish={(connected) => {
            recordPaidSendAction({
              name: 'paid_send:connect_providers_skipped',
              payload: { connected },
            });
            finish();
          }}
        />
      ) : undefined,
    finish,
  };
}

function ConnectProvidersCardView({
  onboarding,
  creditsBalance,
  onSourceConnected,
  onSourceRemoved,
  onFinish,
}: {
  readonly onboarding: ConnectProvidersOnboarding;
  readonly creditsBalance: CreditsBalanceState;
  readonly onSourceConnected: (source: PaidSendOwnSource) => void;
  /** A key was removed: its models leave the catalog. */
  readonly onSourceRemoved?: (() => void) | undefined;
  readonly onFinish: (connected: boolean) => void;
}): JSX.Element {
  const brand = useBrandOptional();
  const appName = brand?.displayName ?? 'Credits';
  const settingsClient = useSettingsClient();
  const { accountKey } = useGuestGate();
  const purchase = useCreditsPurchase({ kind: 'personal' });
  const canopyClient = useOptionalCanopyClient();
  const keys = useProviderKeys(
    canopyClient?.providerKeys,
    onboarding.keys ?? [],
  );
  const [gatewaySummary, setGatewaySummary] = useState(() =>
    onboarding.gateway === null
      ? null
      : gatewaySummaryOf(
          onboarding.gateway.organizationId,
          onboarding.gateway.config,
        ),
  );
  const [gatewayOpen, setGatewayOpen] = useState(false);

  const keysOffered = onboarding.keys !== null;
  const choices = useMemo(() => {
    const sources: AnyProviderSourceFacts[] = [
      ...(keysOffered ? ownKeySourceFacts(keys) : []),
      ...(onboarding.gateway === null
        ? []
        : [gatewaySetUpSourceFacts(gatewaySummary)]),
      personalCreditsSourceFacts(creditsBalance, purchase.mode),
    ];
    return resolveProviderChoices({
      current: null,
      condition: 'no_billing_source',
      target: { kind: 'set-up' },
      sources,
    });
  }, [
    creditsBalance,
    gatewaySummary,
    keys,
    keysOffered,
    onboarding.gateway,
    purchase.mode,
  ]);

  const creditsPresentation = useCreditsRowPresentation();
  const presentation = useMemo<ProviderChoicePresentations>(
    () => ({
      gateway: aiGatewayPresentation(gatewaySummary, true),
      credits: creditsPresentation,
    }),
    [creditsPresentation, gatewaySummary],
  );

  const connected = choices.rows.some((row) => row.connection.kind === 'ready');

  return (
    <HomeSection
      sectionId="connect-providers"
      testId="connect-providers-card"
      title="Connect your subscriptions"
    >
      <div className="px-4">
        <ProviderChooser
          choices={choices}
          intro={agentConnectionsIntro({ appName, sources: 'api-keys' })}
          presentation={presentation}
          ariaLabel="Providers"
          renderRow={(row) =>
            renderOwnKeyRow(row, {
              keys,
              surface: 'first_visit_card',
              onConnected: onSourceConnected,
              ...(onSourceRemoved !== undefined
                ? { onRemoved: onSourceRemoved }
                : {}),
            })
          }
          renderAction={(row, { recommended }) => {
            if (row.source === 'gateway') {
              return (
                <GatewaySetUpAction
                  row={row}
                  recommended={recommended}
                  onOpen={() => setGatewayOpen(true)}
                />
              );
            }
            if (row.source === 'credits' && row.action === 'buy') {
              return (
                <ProviderChoiceActionButton
                  source="credits"
                  action="buy"
                  recommended={recommended}
                  onClick={() =>
                    purchase.start(
                      { kind: 'top-up', reason: 'credits', source: 'banner' },
                      { accountKey },
                    )
                  }
                />
              );
            }
            return null;
          }}
          footer={
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs fg-secondary">
                You can change these later in Settings.
              </span>
              <Button
                size="compact"
                variant={connected ? 'primary' : 'ghost'}
                data-testid="connect-providers-finish"
                onClick={() => onFinish(connected)}
              >
                {connected ? 'Continue' : 'Skip for now'}
              </Button>
            </div>
          }
          link={
            <Link
              prefetch={false}
              href={DOWNLOAD_URL}
              className="self-start text-xs underline underline-offset-2 fg-secondary transition-colors hover:fg-primary"
              data-testid="connect-providers-desktop-link"
            >
              Use your Claude or ChatGPT plan in the desktop app
            </Link>
          }
          dataTestId="connect-providers-chooser"
        />
      </div>
      {gatewayOpen && onboarding.gateway !== null ? (
        <AiGatewaySetupDialog
          client={settingsClient}
          organizationId={onboarding.gateway.organizationId}
          onClose={() => setGatewayOpen(false)}
          onSaved={(config) => {
            // The dialog saves with the gateway on (`enableOnSave`), so a
            // saved config with models always reads as configured.
            const summary = gatewaySummaryOf(
              onboarding.gateway?.organizationId ?? '',
              config,
            );
            if (summary !== null) {
              setGatewaySummary(summary);
              onSourceConnected('gateway');
            }
            setGatewayOpen(false);
          }}
          testIdPrefix="connect-providers-ai-gateway"
        />
      ) : null}
    </HomeSection>
  );
}
