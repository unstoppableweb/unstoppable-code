'use client';

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  resolveProviderChoices,
  type AnyProviderSourceFacts,
  type ProviderChoiceRow,
  type ProviderChoices,
} from '@canopy/app-state/provider-choice';
import type {
  CreditsPurchaseMode,
  CreditsPromptCondition,
  CreditsPromptOwner,
  CreditsPromptViewer,
} from '@canopy/app-state/billing/credits';
import type {
  CreditsNoticeOwner,
  CreditsNoticeProviderChoice,
} from '@canopy/ui-app/credits';
import {
  ProviderChoiceActionButton,
  ChooseProviderDialog,
  type ProviderChoiceActionContext,
  type ProviderChoicePresentations,
} from '@canopy/ui-app/providers';
import {
  CREDITS_ROW_EMPTY_DESCRIPTION,
  DESKTOP_APP_ALTERNATIVE_LABEL,
  ModelProviderIcon,
  PROVIDER_ROW_DESCRIPTIONS,
} from '@canopy/ui-shared/components';
import { useBrandOptional } from '@/components/brand-provider';
import { BrandLogo } from '@/components/canopy-logo';
import type { ModelCatalog } from '@canopy/protocol/models';
import { DOWNLOAD_URL } from '@/lib/marketing-links';
import { useWebOwnSources, type OwnSourceModel } from './web-own-sources';

/**
 * The web's provider choice for a cloud recovery notice (CAN-6860). The
 * credits row runs the notice's inline checkout. Subscription rows need the
 * desktop app (`subscriptionProviders` is unset on every web client). With
 * the `providerApiKeys` capability and a host that can move the chat
 * (`onUseModel`), the Claude and ChatGPT rows are the person's own keys
 * instead, and their AI gateway joins once its models are listed
 * (CAN-7502). A cloud chat never changes harness, so a key for the other
 * harness is unavailable to a chat that has run.
 */
export interface CloudProviderChoiceInput {
  readonly condition: CreditsPromptCondition;
  readonly viewer: CreditsPromptViewer;
  readonly owner: CreditsPromptOwner;
  readonly billingEnabled: boolean;
  /**
   * The shared purchase action's mode for the work owner's wallet, as
   * `CreditsNotice` reads it (`null` while the host checks), so the credits
   * row offers Buy only when a purchase can start.
   */
  readonly purchaseMode: CreditsPurchaseMode | null;
  /** The credits row's buy (or a guest's sign-in to buy). */
  readonly onBuy: () => void;
  readonly onSignInToBuy: () => void;
  /**
   * The chat's model label, when the notice can reach it, so rows read
   * "Stays on {model}". Without it they read "Stays on your current model".
   * Web dispatches nothing from it.
   */
  readonly modelLabel?: string;
  /** The model catalog, for own-source rows' models. */
  readonly catalog?: ModelCatalog;
  /**
   * The chat's model id, when the host has it, and its harness once it has
   * run. Without the id, `modelLabel` finds a key's twin.
   */
  readonly chatModel?: { readonly id?: string; readonly harness?: string };
  /**
   * Moves the work onto an own source's model and sends it again. Without
   * it, own sources get no rows: nothing here could use them.
   */
  readonly onUseModel?: (model: OwnSourceModel) => void;
  /** A key was saved or removed: refetch the catalog. */
  readonly onKeyConnected?: () => void;
}

export interface CloudProviderChoice {
  readonly choices: ProviderChoices;
  /**
   * At least one row other than credits can be used: its outcome keeps or
   * switches the chat's model. Only then is the provider list worth
   * offering; without it the notice offers its own purchase. False on every
   * web client today, whose subscription rows need the desktop app
   * (`subscriptionProviders` unset).
   */
  readonly available: boolean;
  readonly notice: (testId: string) => CreditsNoticeProviderChoice;
  readonly dialog: JSX.Element;
  /** The AI gateway setup a gateway row's Set up opens, for the host to mount. */
  readonly gatewayDialog: ReactNode;
}

/** The credits row's purchase owner, from a cloud notice's owner. */
export function cloudPromptOwner(
  owner: CreditsNoticeOwner,
): CreditsPromptOwner {
  return owner.kind === 'organization'
    ? {
        kind: 'organization',
        canFund: owner.canFund,
        creditPool: owner.creditPool,
      }
    : owner;
}

const SUBSCRIPTION_PRESENTATION: ProviderChoicePresentations = {
  claude: {
    name: 'Claude',
    icon: <ModelProviderIcon provider="claude" size={16} aria-hidden="true" />,
    description: PROVIDER_ROW_DESCRIPTIONS.claude,
  },
  codex: {
    name: 'Codex',
    icon: <ModelProviderIcon provider="codex" size={16} aria-hidden="true" />,
    description: PROVIDER_ROW_DESCRIPTIONS.codex,
  },
};

export function useCloudProviderChoice({
  condition,
  viewer,
  owner,
  billingEnabled,
  purchaseMode,
  onBuy,
  onSignInToBuy,
  modelLabel,
  catalog,
  chatModel,
  onUseModel,
  onKeyConnected,
}: CloudProviderChoiceInput): CloudProviderChoice {
  const client = useOptionalCanopyClient();
  // The credits row keeps the brand app name.
  // Every mount sits under the root BrandProvider; the fallback only keeps
  // the row named outside it.
  const brand = useBrandOptional();
  const appName = brand?.displayName ?? 'Credits';
  const presentation = useMemo<ProviderChoicePresentations>(
    () => ({
      ...SUBSCRIPTION_PRESENTATION,
      credits: {
        name: appName,
        // The brand mark, as the desktop row shows it; none outside a brand.
        ...(brand !== null
          ? { icon: <BrandLogo brand={brand} size={16} aria-hidden /> }
          : {}),
        // A cloud recovery notice's balance is always empty.
        description: CREDITS_ROW_EMPTY_DESCRIPTION,
      },
    }),
    [appName, brand],
  );
  const subscriptionProviders =
    client?.capabilities.subscriptionProviders === true;
  const [open, setOpen] = useState(false);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  const label = modelLabel?.trim();
  const chatModelId = chatModel?.id;
  // The chat's catalog row when known, so a key's twin is found and its
  // route dispatched. Otherwise a label with a display-only id names the
  // model for the rows.
  const target = useMemo(() => {
    const option =
      chatModelId === undefined
        ? undefined
        : catalog?.find((row) => row.id === chatModelId);
    if (option !== undefined)
      return {
        kind: 'continue-chat' as const,
        model: { id: option.id, label: option.label },
      };
    return label
      ? {
          kind: 'continue-chat' as const,
          model: { id: `cloud-chat-model:${label}`, label },
        }
      : { kind: 'continue-chat' as const };
  }, [catalog, chatModelId, label]);
  const own = useWebOwnSources({
    catalog,
    target,
    ...(chatModel?.harness !== undefined ? { harness: chatModel.harness } : {}),
    ...(onKeyConnected !== undefined ? { onKeyConnected } : {}),
    // Without a way to move the chat, own rows aren't shown: read nothing.
    active: onUseModel !== undefined,
  });
  const ownRows = own.enabled && onUseModel !== undefined;
  const choices = useMemo(() => {
    const subscription = (['claude', 'codex'] as const).map(
      (source): AnyProviderSourceFacts => ({
        source,
        connection: { kind: 'not-connected' },
        connectable: false,
        runsTargetModel: false,
        ...(subscriptionProviders ? {} : { unsupported: 'desktop-only' }),
      }),
    );
    return resolveProviderChoices({
      // A cloud chat out of credits bills credits now.
      current: 'credits',
      condition,
      target,
      sources: [
        ...(ownRows ? own.sources : subscription),
        {
          source: 'credits',
          balance: 'empty',
          runsTargetModel: true,
          billingEnabled,
          viewer,
          owner,
          // A guest's sign-in needs no wallet; anyone else needs a mode.
          purchaseMode:
            viewer === 'guest' ? 'inline' : (purchaseMode ?? 'unavailable'),
          pending: false,
        },
      ],
    });
  }, [
    billingEnabled,
    condition,
    own.sources,
    ownRows,
    owner,
    purchaseMode,
    subscriptionProviders,
    target,
    viewer,
  ]);

  const available = choices.rows.some(
    (row) => row.source !== 'credits' && row.outcome.kind !== 'unavailable',
  );

  const openDialog = useCallback((): void => {
    const active = document.activeElement;
    restoreFocusRef.current = active instanceof HTMLElement ? active : null;
    setOpen(true);
  }, []);
  const close = useCallback((): void => setOpen(false), []);

  const { modelOf } = own;
  const chooseOwnSource = useCallback(
    (row: ProviderChoiceRow): void => {
      const model = modelOf(row);
      if (model === null || onUseModel === undefined) return;
      close();
      onUseModel(model);
    },
    [close, modelOf, onUseModel],
  );
  const recommendedRow =
    choices.recommended === null
      ? undefined
      : choices.rows.find((row) => row.source === choices.recommended);

  const renderAction = (
    row: ProviderChoiceRow,
    { recommended }: ProviderChoiceActionContext,
  ): JSX.Element | null => {
    if (row.outcome.kind === 'unavailable') {
      return row.outcome.reason === 'desktop-only' ? (
        <Link
          prefetch={false}
          href={DOWNLOAD_URL}
          className="underline underline-offset-2 transition-colors hover:fg-primary"
          data-testid={`provider-choice-action-${row.source}`}
        >
          {DESKTOP_APP_ALTERNATIVE_LABEL}
        </Link>
      ) : null;
    }
    if (row.source === 'gateway' && row.action === 'set-up')
      return (
        <ProviderChoiceActionButton
          source="gateway"
          action="set-up"
          recommended={recommended}
          onClick={(): void => {
            // The setup dialog takes over from the list, and the list
            // comes back when it closes.
            close();
            own.openGatewaySetup(() => setOpen(true));
          }}
        />
      );
    switch (row.action) {
      case 'use':
        return (
          <ProviderChoiceActionButton
            source={row.source}
            action="use"
            recommended={recommended}
            onClick={(): void => chooseOwnSource(row)}
          />
        );
      case 'buy':
        return (
          <ProviderChoiceActionButton
            source={row.source}
            action="buy"
            recommended={recommended}
            onClick={(): void => {
              // The provider dialog closes before the checkout sheet opens.
              close();
              onBuy();
            }}
          />
        );
      case 'sign-in-to-buy':
        return (
          <ProviderChoiceActionButton
            source={row.source}
            action="sign-in-to-buy"
            recommended={recommended}
            onClick={(): void => {
              close();
              onSignInToBuy();
            }}
          />
        );
      default:
        return null;
    }
  };

  return {
    choices,
    available,
    notice: (testId: string): CreditsNoticeProviderChoice => ({
      primary: choices.primary,
      providerName: own.continueName(choices.recommended),
      // "Continue with …" uses the one ready own source; anything else
      // opens the list.
      onContinue: (): void => {
        if (recommendedRow?.action === 'use') chooseOwnSource(recommendedRow);
        else openDialog();
      },
      onSwitchProvider: openDialog,
      testId,
    }),
    dialog: (
      <ChooseProviderDialog
        open={open}
        onClose={close}
        choices={choices}
        target={target}
        condition={condition}
        presentation={
          ownRows ? { ...presentation, ...own.presentation } : presentation
        }
        {...(ownRows ? { renderRow: own.renderRow } : {})}
        renderAction={renderAction}
        restoreFocusRef={restoreFocusRef}
      />
    ),
    gatewayDialog: own.gatewayDialog,
  };
}
