'use client';

import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  BillingClient,
  CanopyCapabilities,
  CreditsHandoffClient,
} from '@canopy/app-core';
import {
  resolveCreditsPurchaseMode,
  type CreditsPurchaseMode,
} from '@canopy/app-state/billing/credits';
import type {
  BillingTopUpIntent,
  SettingsPaymentOwner,
} from '@canopy/protocol/billing';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import type {
  SettingsPaymentHandoffIntent,
  SettingsPaymentHandoffResult,
} from '@canopy/protocol/settings/payment-handoff';
import type { TopUpSheetProps } from '../billing/TopUpSheet';

export interface CreditsPurchaseClient {
  readonly capabilities: Pick<CanopyCapabilities, 'inlineCheckout'>;
  readonly creditsHandoff?: CreditsHandoffClient;
}

export interface CreditsCheckoutHost {
  readonly billing: BillingClient;
  readonly feePercent: number;
  readonly appName: string;
  readonly deepLinkScheme: string;
  readonly publishableKey: string | null;
  readonly Sheet: ComponentType<TopUpSheetProps>;
}

export interface CreditsCheckoutOptions {
  readonly intent?: BillingTopUpIntent;
  readonly accountKey?: string;
  readonly creditPriceUsd?: number;
  readonly testIdPrefix?: string;
  readonly fetchAccess?: () => Promise<ModelLibraryAccess | undefined>;
  readonly refreshSignal?: number;
  readonly onPaid?: () => void;
  readonly onUnlocked?: () => void;
  readonly onComplete?: () => void;
  readonly onClose?: () => void;
}

export interface CreditsCheckoutHandle {
  update(options: CreditsCheckoutOptions): void;
  close(): void;
}

export type CreditsPurchaseStart =
  | { readonly mode: 'inline'; readonly checkout: CreditsCheckoutHandle }
  | {
      readonly mode: 'handoff';
      readonly opened: Promise<SettingsPaymentHandoffResult>;
    }
  | { readonly mode: 'unavailable' };

export interface CreditsPurchaseAction {
  readonly mode: CreditsPurchaseMode | null;
  start(
    intent: SettingsPaymentHandoffIntent,
    checkout?: CreditsCheckoutOptions,
  ): CreditsPurchaseStart;
}

interface CheckoutOpening {
  readonly id: number;
  readonly organizationId: string | undefined;
  readonly options: CreditsCheckoutOptions;
}

interface CreditsPurchaseContextValue {
  readonly client: CreditsPurchaseClient | null;
  readonly accountId: string | null | undefined;
  readonly mode: CreditsPurchaseMode | null;
  readonly retain: () => () => void;
  readonly openCheckout:
    | ((
        organizationId: string | undefined,
        options: CreditsCheckoutOptions,
      ) => CreditsCheckoutHandle)
    | null;
}

const CreditsPurchaseContext =
  createContext<CreditsPurchaseContextValue | null>(null);

export interface CreditsPurchaseProviderProps {
  readonly client: CreditsPurchaseClient | null;
  readonly accountId?: string | null;
  readonly checkout?: CreditsCheckoutHost;
  readonly children: ReactNode;
}

function checkoutIntentOf(
  intent: SettingsPaymentHandoffIntent,
): BillingTopUpIntent | undefined {
  if (intent.kind !== 'top-up' || intent.source === undefined) return undefined;
  return {
    reason: intent.reason,
    source: intent.source,
    ...(intent.modelId === undefined ? {} : { modelId: intent.modelId }),
    ...(intent.chatId === undefined ? {} : { chatId: intent.chatId }),
    ...(intent.amountUsd === undefined ? {} : { amountUsd: intent.amountUsd }),
  };
}

export function CreditsPurchaseProvider({
  client,
  accountId,
  checkout,
  children,
}: CreditsPurchaseProviderProps): JSX.Element {
  const inlineCheckout = client?.capabilities.inlineCheckout === true;
  const handoff = inlineCheckout ? undefined : client?.creditsHandoff;
  const [consumers, setConsumers] = useState(0);
  const [available, setAvailable] = useState<boolean | null>(null);
  const reading = consumers > 0 && handoff !== undefined && accountId !== null;

  useEffect(() => {
    if (!reading || handoff === undefined) {
      setAvailable(null);
      return undefined;
    }
    let cancelled = false;
    let latest = 0;
    const request = accountId === undefined ? {} : { accountId };
    const check = (): void => {
      const attempt = ++latest;
      void handoff.availability(request).then(
        (result) => {
          if (!cancelled && attempt === latest) setAvailable(result.available);
        },
        () => {
          if (!cancelled && attempt === latest) setAvailable(false);
        },
      );
    };
    check();
    window.addEventListener('focus', check);
    return (): void => {
      cancelled = true;
      window.removeEventListener('focus', check);
    };
  }, [accountId, handoff, reading]);

  const mode = resolveCreditsPurchaseMode({
    inlineCheckout,
    handoff: handoff === undefined || accountId === null ? false : available,
  });
  const retain = useCallback((): (() => void) => {
    setConsumers((count) => count + 1);
    return (): void => setConsumers((count) => count - 1);
  }, []);

  const [opening, setOpening] = useState<CheckoutOpening | null>(null);
  const sequenceRef = useRef(0);
  const hasCheckout = inlineCheckout && checkout !== undefined;
  const openCheckout = useMemo(
    () =>
      hasCheckout
        ? (
            organizationId: string | undefined,
            options: CreditsCheckoutOptions,
          ): CreditsCheckoutHandle => {
            sequenceRef.current += 1;
            const id = sequenceRef.current;
            setOpening({ id, organizationId, options });
            return {
              update: (next) =>
                setOpening((current) =>
                  current?.id === id
                    ? { ...current, options: { ...current.options, ...next } }
                    : current,
                ),
              close: () =>
                setOpening((current) => (current?.id === id ? null : current)),
            };
          }
        : null,
    [hasCheckout],
  );
  const closeOpening = useCallback((id: number): void => {
    setOpening((current) => (current?.id === id ? null : current));
  }, []);

  const value = useMemo<CreditsPurchaseContextValue>(
    () => ({ client, accountId, mode, retain, openCheckout }),
    [accountId, client, mode, openCheckout, retain],
  );
  return (
    <CreditsPurchaseContext.Provider value={value}>
      {children}
      {opening !== null && hasCheckout ? (
        <CreditsCheckoutSheet
          key={`${opening.id}:${checkoutContextKey(opening)}`}
          host={checkout}
          opening={opening}
          onClosed={closeOpening}
        />
      ) : null}
    </CreditsPurchaseContext.Provider>
  );
}

function checkoutContextKey(opening: CheckoutOpening): string {
  return JSON.stringify([
    opening.options.accountKey ?? 'session',
    opening.organizationId ?? 'personal',
  ]);
}

function noop(): void {}

function CreditsCheckoutSheet({
  host,
  opening,
  onClosed,
}: {
  readonly host: CreditsCheckoutHost;
  readonly opening: CheckoutOpening;
  readonly onClosed: (id: number) => void;
}): JSX.Element {
  const { id, organizationId, options } = opening;
  const { billing: hostBilling, Sheet } = host;
  const billing = useMemo<BillingClient>(() => {
    const wallet =
      organizationId === undefined ? undefined : { orgId: organizationId };
    return {
      ...hostBilling,
      createSetupIntent: (): ReturnType<BillingClient['createSetupIntent']> =>
        hostBilling.createSetupIntent(wallet),
      confirmPaymentMethod: (
        setupIntentId,
      ): ReturnType<BillingClient['confirmPaymentMethod']> =>
        hostBilling.confirmPaymentMethod(setupIntentId, wallet),
      topUp: (input): ReturnType<BillingClient['topUp']> =>
        hostBilling.topUp({ ...input, orgId: organizationId }),
    };
  }, [hostBilling, organizationId]);
  const createSetupIntent = useCallback(
    (): ReturnType<BillingClient['createSetupIntent']> =>
      billing.createSetupIntent(),
    [billing],
  );
  const confirmPaymentMethod = useCallback(
    (
      setupIntentId: string,
    ): ReturnType<BillingClient['confirmPaymentMethod']> =>
      billing.confirmPaymentMethod(setupIntentId),
    [billing],
  );
  const { onClose } = options;
  const close = useCallback((): void => {
    onClosed(id);
    onClose?.();
  }, [id, onClose, onClosed]);
  return (
    <Suspense fallback={null}>
      <Sheet
        billing={billing}
        contextKey={checkoutContextKey(opening)}
        feePercent={host.feePercent}
        appName={host.appName}
        deepLinkScheme={host.deepLinkScheme}
        orgId={organizationId}
        publishableKey={host.publishableKey}
        createSetupIntent={createSetupIntent}
        confirmPaymentMethod={confirmPaymentMethod}
        creditPriceUsd={options.creditPriceUsd}
        testIdPrefix={options.testIdPrefix}
        intent={options.intent}
        fetchAccess={options.fetchAccess}
        refreshSignal={options.refreshSignal}
        onPaid={options.onPaid ?? noop}
        onUnlocked={options.onUnlocked}
        onComplete={options.onComplete}
        onClose={close}
      />
    </Suspense>
  );
}

export function useCreditsPurchase(
  owner: SettingsPaymentOwner | null,
): CreditsPurchaseAction {
  const context = useContext(CreditsPurchaseContext);
  if (context === null)
    throw new Error(
      'AI Credits purchases must render inside a <CreditsPurchaseProvider>.',
    );
  const { accountId, client, mode, openCheckout, retain } = context;
  useEffect(() => retain(), [retain]);
  const openedRef = useRef<CreditsCheckoutHandle[]>([]);
  useEffect(() => {
    const opened = openedRef.current;
    return (): void => {
      for (const handle of opened.splice(0)) handle.close();
    };
  }, []);
  const organizationId =
    owner?.kind === 'organization' ? owner.organizationId : null;
  const ownerKind = owner?.kind ?? null;
  const start = useCallback(
    (
      intent: SettingsPaymentHandoffIntent,
      checkout: CreditsCheckoutOptions = {},
    ): CreditsPurchaseStart => {
      if (mode === 'inline') {
        if (openCheckout === null || ownerKind === null)
          return { mode: 'unavailable' };
        const handle = openCheckout(organizationId ?? undefined, {
          ...checkout,
          intent:
            'intent' in checkout ? checkout.intent : checkoutIntentOf(intent),
        });
        openedRef.current.splice(0, openedRef.current.length, handle);
        return { mode: 'inline', checkout: handle };
      }
      const handoff = client?.creditsHandoff;
      if (mode !== 'handoff' || handoff === undefined || ownerKind === null)
        return { mode: 'unavailable' };
      const payer: SettingsPaymentOwner =
        organizationId === null
          ? { kind: 'personal' }
          : { kind: 'organization', organizationId };
      return {
        mode: 'handoff',
        opened: handoff.open({
          owner: payer,
          intent,
          ...(accountId === undefined || accountId === null
            ? {}
            : { accountId }),
        }),
      };
    },
    [accountId, client, mode, openCheckout, organizationId, ownerKind],
  );
  return useMemo(() => ({ mode, start }), [mode, start]);
}
