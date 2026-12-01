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
import { useRouter } from 'next/navigation';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  resolveProviderChoices,
  type AnyProviderSourceFacts,
  type CreditsBalanceState,
} from '@canopy/app-state/provider-choice';
import {
  BILLING_SETUP_GATE_INTRO,
  BILLING_SETUP_GATE_TITLE,
  BillingSetupPanel,
  ProviderChoiceActionButton,
  type ProviderChoicePresentations,
} from '@canopy/ui-app/providers';
import { useCreditsPurchase } from '@canopy/ui-app/credits';
import { useGuestGate } from '@/components/guest-gate';
import type { WebBillingTarget } from '@/lib/cloud-client/billing-readiness';
import {
  recordBillingSetupGate,
  type BillingSetupGateAction,
  type BillingSetupGateSource,
} from '@/lib/billing-setup-gate-telemetry';
import { DOWNLOAD_URL } from '@/lib/marketing-links';
import type { PaidSendOwnSource } from '@/lib/paid-send-telemetry';
import { FirstRunProviderChooser } from './first-run-run-choice';
import { useCreditsRowPresentation } from './own-key-choice-rows';

/** Shown in place of the intro when nobody here can fund the organization. */
const CONTACT_ADMIN_INTRO =
  'Ask an admin of this organization to add credits so you can start a chat.';

/** Is focus in an editor (the composer the gate is about to replace)? */
function focusIsInEditor(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  return (
    active.isContentEditable ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLInputElement
  );
}

export interface BillingSetupGateOptions {
  /** The latch: show the gate in place of the New Task composer. */
  readonly show: boolean;
  /** The personal or organization owner the gate is for. */
  readonly target: WebBillingTarget;
  /** The own-key allowance can fund a send now. */
  readonly ownSourcesCanFund: boolean;
  /** Nobody here can fund this organization's pool. */
  readonly contactAdmin: boolean;
  /** The personal wallet, for the AI Credits row. */
  readonly creditsBalance: CreditsBalanceState;
  /** A key or the gateway connected: refetch the catalog. */
  readonly onSourceConnected: (source: PaidSendOwnSource) => void;
  readonly onSourceRemoved?: (() => void) | undefined;
  /** Read balances and funding again after a purchase. */
  readonly onFundingChanged: () => void;
}

/**
 * The billing setup gate for the New Task view, or `undefined` when it
 * doesn't show. A hook so the page owns the purchase: the view can remount
 * the composer slot between its waiting and composer layouts, and a checkout
 * owned by the slot would close then. Records `view` once per gate episode;
 * the latch records `end`.
 */
export function useBillingSetupGate({
  show,
  target,
  ownSourcesCanFund,
  contactAdmin,
  creditsBalance,
  onSourceConnected,
  onSourceRemoved,
  onFundingChanged,
}: BillingSetupGateOptions): ReactNode {
  const router = useRouter();
  const { accountKey } = useGuestGate();
  const organizationId =
    target.kind === 'organization' ? target.organizationId : null;
  const purchase = useCreditsPurchase(
    organizationId === null
      ? { kind: 'personal' }
      : { kind: 'organization', organizationId },
  );
  const viewedRef = useRef(false);
  useEffect(() => {
    if (!show) viewedRef.current = false;
  }, [show]);
  const onView = useCallback((): void => {
    if (viewedRef.current) return;
    viewedRef.current = true;
    recordBillingSetupGate({
      name: 'billing:setup_gate_view',
      payload: { gate_surface: 'web_new_task' },
    });
  }, []);
  const onClick = useCallback(
    (action: BillingSetupGateAction, source: BillingSetupGateSource): void => {
      recordBillingSetupGate({
        name: 'billing:setup_gate_click',
        payload: {
          gate_surface: 'web_new_task',
          gate_action: action,
          gate_source: source,
        },
      });
    },
    [],
  );
  if (!show) return undefined;
  if (target.kind !== 'personal' && target.kind !== 'organization')
    return undefined;

  // `null` while the host checks; a click then would do nothing.
  const canBuy = purchase.mode === 'inline' || purchase.mode === 'handoff';
  const buy = (): void => {
    onClick('buy', 'credits');
    purchase.start(
      { kind: 'top-up', reason: 'credits', source: 'banner' },
      {
        accountKey,
        onComplete: (): void => {
          // The gate clears when the balance read sees the credits.
          onFundingChanged();
          router.refresh();
        },
      },
    );
  };
  return (
    <BillingSetupGateSection
      personal={target.kind === 'personal'}
      ownSourcesCanFund={ownSourcesCanFund}
      contactAdmin={contactAdmin}
      onBuy={canBuy ? buy : undefined}
      onView={onView}
      onClick={onClick}
      purchaseMode={purchase.mode}
      creditsBalance={creditsBalance}
      onSourceConnected={onSourceConnected}
      onSourceRemoved={onSourceRemoved}
    />
  );
}

interface BillingSetupGateSectionProps {
  readonly personal: boolean;
  readonly ownSourcesCanFund: boolean;
  readonly contactAdmin: boolean;
  readonly onBuy: (() => void) | undefined;
  readonly onView: () => void;
  readonly onClick: (
    action: BillingSetupGateAction,
    source: BillingSetupGateSource,
  ) => void;
  readonly purchaseMode: ReturnType<typeof useCreditsPurchase>['mode'];
  readonly creditsBalance: CreditsBalanceState;
  readonly onSourceConnected: (source: PaidSendOwnSource) => void;
  readonly onSourceRemoved?: (() => void) | undefined;
}

/**
 * Personal work with own keys offered gets the same rows as the first-run
 * chooser (keys, gateway, AI Credits, the desktop app). Otherwise only AI
 * Credits can pay: an organization's pool, or a host without own keys.
 */
function BillingSetupGateSection(
  props: BillingSetupGateSectionProps,
): JSX.Element {
  const canopyClient = useOptionalCanopyClient();
  // Read once, while the composer the gate replaces is still mounted.
  const [focusOnMount] = useState(focusIsInEditor);
  if (props.personal && canopyClient?.capabilities.providerApiKeys === true)
    return (
      <div className="w-full" data-testid="billing-setup-gate-host">
        <FirstRunProviderChooser
          onBuy={props.onBuy}
          onView={props.onView}
          purchaseMode={props.purchaseMode}
          creditsBalance={props.creditsBalance}
          providerKeysClient={canopyClient.providerKeys}
          onSourceConnected={props.onSourceConnected}
          onSourceRemoved={props.onSourceRemoved}
          gate={{
            ownSourcesCanFund: props.ownSourcesCanFund,
            focusOnMount,
            onClick: props.onClick,
          }}
        />
      </div>
    );
  return <CreditsOnlyGatePanel {...props} focusOnMount={focusOnMount} />;
}

function CreditsOnlyGatePanel({
  personal,
  contactAdmin,
  onBuy,
  onView,
  purchaseMode,
  creditsBalance,
  focusOnMount,
}: BillingSetupGateSectionProps & {
  readonly focusOnMount: boolean;
}): JSX.Element {
  useEffect(onView, [onView]);
  const creditsPresentation = useCreditsRowPresentation();
  const choices = useMemo(() => {
    const credits: AnyProviderSourceFacts = {
      source: 'credits',
      balance: personal ? creditsBalance : 'empty',
      runsTargetModel: false,
      billingEnabled: true,
      viewer: 'signed-in',
      owner: personal
        ? { kind: 'personal' }
        : { kind: 'organization', canFund: !contactAdmin, creditPool: true },
      purchaseMode: purchaseMode ?? 'unavailable',
      pending: false,
    };
    return resolveProviderChoices({
      current: null,
      condition: 'no_billing_source',
      target: { kind: 'set-up' },
      sources: [credits],
    });
  }, [contactAdmin, creditsBalance, personal, purchaseMode]);
  const presentation = useMemo<ProviderChoicePresentations>(
    () => ({ credits: creditsPresentation }),
    [creditsPresentation],
  );
  return (
    <div className="w-full" data-testid="billing-setup-gate-host">
      <BillingSetupPanel
        choices={choices}
        presentation={presentation}
        ariaLabel="Providers"
        title={BILLING_SETUP_GATE_TITLE}
        intro={contactAdmin ? CONTACT_ADMIN_INTRO : BILLING_SETUP_GATE_INTRO}
        focusOnMount={focusOnMount}
        renderAction={(row, { recommended }) =>
          row.source === 'credits' &&
          row.action === 'buy' &&
          onBuy !== undefined ? (
            <ProviderChoiceActionButton
              source="credits"
              action="buy"
              recommended={recommended}
              onClick={onBuy}
            />
          ) : null
        }
        {...(personal
          ? {
              link: (
                <Link
                  prefetch={false}
                  href={DOWNLOAD_URL}
                  className="self-start text-xs underline underline-offset-2 fg-secondary transition-colors hover:fg-primary"
                  data-testid="billing-setup-gate-download"
                >
                  Use your Claude or ChatGPT plan in the desktop app
                </Link>
              ),
            }
          : {})}
        dataTestId="billing-setup-gate"
      />
    </div>
  );
}
