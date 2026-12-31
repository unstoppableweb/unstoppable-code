'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  resolveProviderChoices,
  type CreditsBalanceState,
} from '@canopy/app-state/provider-choice';
import {
  BILLING_SETUP_GATE_INTRO,
  BILLING_SETUP_GATE_TITLE,
  BillingSetupPanel,
  ProviderChoiceActionButton,
  ProviderSourceRow,
  type ProviderChoicePresentations,
} from '@canopy/ui-app/providers';
import { useCreditsPurchase } from '@canopy/ui-app/credits';
import {
  AiGatewaySetupDialog,
  aiGatewayPresentation,
} from '@canopy/ui-app/settings/ai-gateway/AiGatewayEntry';
import { useSettingsClient } from '@canopy/ui-app/settings/host';
import {
  useProviderKeys,
  type ProviderKeys,
} from '@canopy/ui-app/settings/model-providers/use-provider-keys';
import {
  AI_CREDITS_PURCHASE_LABEL,
  Button,
  HomeSection,
  ModelProviderIcon,
  SettingsRowsGroup,
} from '@canopy/ui-shared/components';
import { useBrandOptional } from '@/components/brand-provider';
import { BrandLogo } from '@/components/canopy-logo';
import { useGuestGate } from '@/components/guest-gate';
import { DOWNLOAD_URL } from '@/lib/marketing-links';
import type { PaidSendOwnSource } from '@/lib/paid-send-telemetry';
import type {
  BillingSetupGateAction,
  BillingSetupGateSource,
} from '@/lib/billing-setup-gate-telemetry';
import { browserTelemetry } from '@/lib/browser-telemetry';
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
  usePersonalGatewaySetup,
  type PersonalGatewaySetup,
} from './provider-choice/personal-gateway';

type FirstRunChoiceAction =
  | 'first_run_choice:view'
  | 'first_run_choice:click'
  | 'first_run_choice:purchase_complete';

function record(
  name: FirstRunChoiceAction,
  payload?: { readonly choice: 'credits' | 'desktop' },
): void {
  try {
    browserTelemetry.addProductAction(name, payload);
  } catch {}
}

function ownSourceGateSource(
  source: PaidSendOwnSource,
): BillingSetupGateSource {
  return source === 'gateway' ? 'gateway' : 'provider-key';
}

export interface FirstRunRunChoiceOptions {
  readonly creditsBalance: CreditsBalanceState;
  readonly onSourceConnected: (source: PaidSendOwnSource) => void;
  readonly onSourceRemoved?: (() => void) | undefined;
}

export function useFirstRunRunChoice(
  show: boolean,
  {
    creditsBalance,
    onSourceConnected,
    onSourceRemoved,
  }: FirstRunRunChoiceOptions,
): ReactNode {
  const router = useRouter();
  const { accountKey } = useGuestGate();
  const purchase = useCreditsPurchase({ kind: 'personal' });
  const [purchased, setPurchased] = useState(false);
  const visible = show && !purchased;
  const viewedRef = useRef(false);
  useEffect(() => {
    if (!visible) viewedRef.current = false;
  }, [visible]);
  if (!visible) return undefined;

  const recordView = (): void => {
    if (viewedRef.current) return;
    viewedRef.current = true;
    record('first_run_choice:view');
  };

  const canBuy = purchase.mode === 'inline' || purchase.mode === 'handoff';
  const buy = (): void => {
    record('first_run_choice:click', { choice: 'credits' });
    purchase.start(
      { kind: 'top-up', reason: 'credits', source: 'banner' },
      {
        accountKey,
        onComplete: (): void => {
          record('first_run_choice:purchase_complete');
          setPurchased(true);
          router.refresh();
        },
      },
    );
  };
  return (
    <FirstRunChoiceSection
      onBuy={canBuy ? buy : undefined}
      onView={recordView}
      purchaseMode={purchase.mode}
      creditsBalance={creditsBalance}
      onSourceConnected={onSourceConnected}
      onSourceRemoved={onSourceRemoved}
    />
  );
}

function FirstRunChoiceSection({
  onBuy,
  onView,
  purchaseMode,
  creditsBalance,
  onSourceConnected,
  onSourceRemoved,
}: {
  readonly onBuy: (() => void) | undefined;
  readonly onView: () => void;
  readonly purchaseMode: ReturnType<typeof useCreditsPurchase>['mode'];
  readonly creditsBalance: CreditsBalanceState;
  readonly onSourceConnected: (source: PaidSendOwnSource) => void;
  readonly onSourceRemoved?: (() => void) | undefined;
}): JSX.Element {
  const canopyClient = useOptionalCanopyClient();
  return canopyClient?.capabilities.providerApiKeys === true ? (
    <FirstRunProviderChooser
      onBuy={onBuy}
      onView={onView}
      purchaseMode={purchaseMode}
      creditsBalance={creditsBalance}
      providerKeysClient={canopyClient.providerKeys}
      onSourceConnected={onSourceConnected}
      onSourceRemoved={onSourceRemoved}
    />
  ) : (
    <FirstRunRunChoice onBuy={onBuy} onView={onView} />
  );
}

export function FirstRunProviderChooser(
  props: FirstRunProviderChooserProps,
): JSX.Element | null {
  const gateway = usePersonalGatewaySetup(true);
  const keys = useProviderKeys(props.providerKeysClient);
  return gateway.settled ? (
    <FirstRunProviderList
      {...props}
      keys={keys}
      gateway={gateway.setup}
      onGatewaySaved={gateway.saved}
    />
  ) : null;
}

export interface BillingSetupGateVariant {
  readonly ownSourcesCanFund: boolean;
  readonly focusOnMount: boolean;
  readonly onClick: (
    action: BillingSetupGateAction,
    source: BillingSetupGateSource,
  ) => void;
}

export interface FirstRunProviderChooserProps {
  readonly onBuy: (() => void) | undefined;
  readonly onView: () => void;
  readonly purchaseMode: ReturnType<typeof useCreditsPurchase>['mode'];
  readonly creditsBalance: CreditsBalanceState;
  readonly providerKeysClient: Parameters<typeof useProviderKeys>[0];
  readonly onSourceConnected: (source: PaidSendOwnSource) => void;
  readonly onSourceRemoved?: (() => void) | undefined;
  readonly gate?: BillingSetupGateVariant;
}

function FirstRunProviderList({
  onBuy,
  onView,
  purchaseMode,
  creditsBalance,
  onSourceConnected,
  onSourceRemoved,
  keys,
  gateway,
  onGatewaySaved,
  gate,
}: Omit<FirstRunProviderChooserProps, 'providerKeysClient'> & {
  readonly keys: ProviderKeys;
  readonly gateway: PersonalGatewaySetup | null;
  readonly onGatewaySaved: ReturnType<typeof usePersonalGatewaySetup>['saved'];
}): JSX.Element {
  useEffect(onView, [onView]);
  const settingsClient = useSettingsClient();
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const creditsPresentation = useCreditsRowPresentation();
  const gatewaySummary = gateway?.summary ?? null;
  const ownSourcesShown = gate === undefined || gate.ownSourcesCanFund;
  const choices = useMemo(
    () =>
      resolveProviderChoices({
        current: null,
        condition: 'no_billing_source',
        target: { kind: 'set-up' },
        sources: [
          ...(ownSourcesShown ? ownKeySourceFacts(keys) : []),
          ...(ownSourcesShown && gateway !== null
            ? [gatewaySetUpSourceFacts(gatewaySummary)]
            : []),
          personalCreditsSourceFacts(creditsBalance, purchaseMode),
        ],
      }),
    [
      creditsBalance,
      gateway,
      gatewaySummary,
      keys,
      ownSourcesShown,
      purchaseMode,
    ],
  );
  const presentation = useMemo<ProviderChoicePresentations>(
    () => ({
      gateway: aiGatewayPresentation(gatewaySummary, true),
      credits: creditsPresentation,
    }),
    [creditsPresentation, gatewaySummary],
  );
  const chooser = (
    <BillingSetupPanel
      choices={choices}
      presentation={presentation}
      ariaLabel="Providers"
      renderRow={(row) =>
        renderOwnKeyRow(row, {
          keys,
          surface: 'first_run_choice',
          onConnected: (source: PaidSendOwnSource): void => {
            gate?.onClick('connect', ownSourceGateSource(source));
            onSourceConnected(source);
          },
          ...(onSourceRemoved !== undefined
            ? { onRemoved: onSourceRemoved }
            : {}),
        })
      }
      renderAction={(row, { recommended }) => {
        if (row.source === 'gateway')
          return (
            <GatewaySetUpAction
              row={row}
              recommended={recommended}
              onOpen={() => {
                gate?.onClick('set_up', 'gateway');
                setGatewayOpen(true);
              }}
            />
          );
        return row.source === 'credits' &&
          row.action === 'buy' &&
          onBuy !== undefined ? (
          <ProviderChoiceActionButton
            source="credits"
            action="buy"
            recommended={recommended}
            onClick={onBuy}
          />
        ) : null;
      }}
      link={
        <Link
          prefetch={false}
          href={DOWNLOAD_URL}
          className="self-start text-xs underline underline-offset-2 fg-secondary transition-colors hover:fg-primary"
          onClick={(): void => {
            if (gate === undefined)
              record('first_run_choice:click', { choice: 'desktop' });
          }}
          data-testid="first-run-run-choice-download"
        >
          Use your Claude or ChatGPT plan in the desktop app
        </Link>
      }
      {...(gate === undefined
        ? { dataTestId: 'first-run-provider-chooser' }
        : {
            title: BILLING_SETUP_GATE_TITLE,
            intro: BILLING_SETUP_GATE_INTRO,
            focusOnMount: gate.focusOnMount,
            dataTestId: 'billing-setup-gate',
          })}
    />
  );
  const gatewayDialog =
    gatewayOpen && gateway !== null ? (
      <AiGatewaySetupDialog
        client={settingsClient}
        organizationId={gateway.organizationId}
        onClose={() => setGatewayOpen(false)}
        onSaved={(config) => {
          onGatewaySaved(config);
          if (gatewaySummaryOf(gateway.organizationId, config) !== null)
            onSourceConnected('gateway');
          setGatewayOpen(false);
        }}
        testIdPrefix="first-run-choice-ai-gateway"
      />
    ) : null;
  if (gate !== undefined)
    return (
      <>
        {chooser}
        {gatewayDialog}
      </>
    );
  return (
    <HomeSection
      sectionId="first-run-run-choice"
      testId="first-run-run-choice"
      title="Choose how your agents run"
    >
      <div className="px-4">{chooser}</div>
      {gatewayDialog}
    </HomeSection>
  );
}

function FirstRunRunChoice({
  onBuy,
  onView,
}: {
  readonly onBuy: (() => void) | undefined;
  readonly onView: () => void;
}): JSX.Element {
  const brand = useBrandOptional();
  useEffect(onView, [onView]);
  return (
    <HomeSection
      sectionId="first-run-run-choice"
      testId="first-run-run-choice"
      title="Choose how your agents run"
    >
      <div className="px-4">
        <SettingsRowsGroup surface="plain">
          <ProviderSourceRow
            icon={
              brand === null ? undefined : (
                <BrandLogo brand={brand} size={16} aria-hidden />
              )
            }
            name="Pay as you go"
            description="Uses AI Credits. Runs here on the web."
            control={
              onBuy === undefined ? undefined : (
                <Button
                  size="compact"
                  variant="primary"
                  onClick={onBuy}
                  data-testid="first-run-run-choice-buy"
                >
                  {AI_CREDITS_PURCHASE_LABEL}
                </Button>
              )
            }
            dataTestId="first-run-run-choice-credits"
          />
          <ProviderSourceRow
            icon={
              <span className="flex gap-1">
                <ModelProviderIcon
                  provider="claude"
                  size={16}
                  aria-hidden="true"
                />
                <ModelProviderIcon
                  provider="codex"
                  size={16}
                  aria-hidden="true"
                />
              </span>
            }
            name="Your Claude or ChatGPT plan"
            description="Runs in the desktop app."
            control={
              <Button
                href={DOWNLOAD_URL}
                size="compact"
                onClick={(): void =>
                  record('first_run_choice:click', { choice: 'desktop' })
                }
                data-testid="first-run-run-choice-download"
              >
                Get the desktop app
              </Button>
            }
            dataTestId="first-run-run-choice-desktop"
          />
        </SettingsRowsGroup>
      </div>
    </HomeSection>
  );
}
