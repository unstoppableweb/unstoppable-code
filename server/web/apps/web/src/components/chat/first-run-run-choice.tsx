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

/**
 * RUM, not PostHog: `apps/web` has no PostHog client (see
 * `paid-send-telemetry.ts`). Fixed strings only.
 */
function record(
  name: FirstRunChoiceAction,
  payload?: { readonly choice: 'credits' | 'desktop' },
): void {
  try {
    browserTelemetry.addProductAction(name, payload);
  } catch {
    // Instrumentation is observation, not behavior.
  }
}

/** The readiness source a connected own source makes ready. */
function ownSourceGateSource(
  source: PaidSendOwnSource,
): BillingSetupGateSource {
  return source === 'gateway' ? 'gateway' : 'provider-key';
}

export interface FirstRunRunChoiceOptions {
  /** The personal wallet, for the AI Credits row. */
  readonly creditsBalance: CreditsBalanceState;
  /**
   * A key connected from the chooser; the page moves an unfunded draft onto
   * it (CAN-7502 decision 8).
   */
  readonly onSourceConnected: (source: PaidSendOwnSource) => void;
  /** A key was removed: its models leave the catalog. */
  readonly onSourceRemoved?: (() => void) | undefined;
}

/**
 * The choice of how agents run, for an account whose personal wallet is
 * empty or overdrawn, or `undefined` when it doesn't show. Any credits,
 * granted ones included, are a way to run, so a funded account never sees
 * it. The caller decides `show` from the work owner: only personal cloud
 * work bills this wallet. With the `providerApiKeys` capability it is the
 * compact provider chooser, where the person's own Claude and ChatGPT keys
 * connect in place (CAN-7502).
 *
 * A hook so the page owns the purchase and the view count: the New task view
 * remounts the section when it moves between its waiting and composer
 * layouts, and a purchase owned by the section would close its checkout then.
 * The view records when the section mounts, once per showing, so a chat page
 * that never renders New task counts none.
 */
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

  // `null` while the host checks; a click then would do nothing.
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
          // Reload the server's billing snapshot, so the model library
          // unlock this purchase grants reaches the page.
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

/**
 * The capability is read where the section mounts, inside the page's client
 * provider. Without `providerApiKeys` it is the run choice as it was.
 */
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
  /** A key was removed: its models leave the catalog. */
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

/**
 * The compact provider chooser under the New Task composer: the person's
 * own Claude and ChatGPT keys, their AI gateway (with its flag on) and AI
 * Credits as equal rows, the same rows as the first-visit card, and the
 * desktop app as a quiet link. The first-visit card, when it shows, takes
 * this slot instead.
 */
export function FirstRunProviderChooser(
  props: FirstRunProviderChooserProps,
): JSX.Element | null {
  // Whether the gateway is a row is known once its settings answer: the
  // list waits for that, briefly, rather than add a row under the person.
  // The key statuses read at the same time.
  const gateway = usePersonalGatewaySetup(true);
  // No initial statuses: the hook reads them once on mount.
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

/**
 * The billing setup gate's variant of the chooser: it replaces the New Task
 * composer, takes the gate's title and intro, and drops the key and gateway
 * rows when connecting one could not fund a send.
 */
export interface BillingSetupGateVariant {
  /** The own-key allowance can fund a send now (`ownSourcesCanFundOf`). */
  readonly ownSourcesCanFund: boolean;
  /** Focus the panel when it mounts: focus was in the composer it replaced. */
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
  /** A key was removed: its models leave the catalog. */
  readonly onSourceRemoved?: (() => void) | undefined;
  /** Render as the billing setup gate instead of the first-run section. */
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
  /** The Personal gateway's setup, or `null` when it isn't offered. */
  readonly gateway: PersonalGatewaySetup | null;
  readonly onGatewaySaved: ReturnType<typeof usePersonalGatewaySetup>['saved'];
}): JSX.Element {
  useEffect(onView, [onView]);
  const settingsClient = useSettingsClient();
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const creditsPresentation = useCreditsRowPresentation();
  const gatewaySummary = gateway?.summary ?? null;
  // The gate offers a key or the gateway only when connecting one clears it.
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
            // The gate variant is not the first-run section: keep its clicks
            // out of the first-run funnel.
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
          // Its models join the catalog, and the page moves an unfunded
          // draft onto them, as it does for a key.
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

/**
 * Under the New task composer, in place of the suggested prompts: AI Credits
 * here, or a Claude or ChatGPT plan in the desktop app. Cloud chats can't use
 * a subscription, so that row points at the desktop app. Desktop's "Let's get
 * started" uses the same shared row.
 */
function FirstRunRunChoice({
  onBuy,
  onView,
}: {
  /** Absent while no purchase can start. */
  readonly onBuy: (() => void) | undefined;
  readonly onView: () => void;
}): JSX.Element {
  const brand = useBrandOptional();
  // `onView` dedupes itself, so later renders record nothing.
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
            // Named by how you pay, like the plan row below: "AI Credits" means
            // nothing to someone new, so the product term goes in the line.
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
