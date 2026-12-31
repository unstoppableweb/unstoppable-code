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

export interface CloudProviderChoiceInput {
  readonly condition: CreditsPromptCondition;
  readonly viewer: CreditsPromptViewer;
  readonly owner: CreditsPromptOwner;
  readonly billingEnabled: boolean;
  readonly purchaseMode: CreditsPurchaseMode | null;
  readonly onBuy: () => void;
  readonly onSignInToBuy: () => void;
  readonly modelLabel?: string;
  readonly catalog?: ModelCatalog;
  readonly chatModel?: { readonly id?: string; readonly harness?: string };
  readonly onUseModel?: (model: OwnSourceModel) => void;
  readonly onKeyConnected?: () => void;
}

export interface CloudProviderChoice {
  readonly choices: ProviderChoices;
  readonly available: boolean;
  readonly notice: (testId: string) => CreditsNoticeProviderChoice;
  readonly dialog: JSX.Element;
  readonly gatewayDialog: ReactNode;
}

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
  const brand = useBrandOptional();
  const appName = brand?.displayName ?? 'Credits';
  const presentation = useMemo<ProviderChoicePresentations>(
    () => ({
      ...SUBSCRIPTION_PRESENTATION,
      credits: {
        name: appName,
        ...(brand !== null
          ? { icon: <BrandLogo brand={brand} size={16} aria-hidden /> }
          : {}),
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
