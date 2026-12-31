'use client';

import { useCallback, useMemo, useRef, useState, type JSX } from 'react';
import {
  resolveProviderChoices,
  type ProviderChoiceRow,
} from '@canopy/app-state/provider-choice';
import type { ModelCatalog } from '@canopy/protocol/models';
import {
  ChooseProviderDialog,
  ProviderChoiceActionButton,
  type ProviderChoicePresentations,
} from '@canopy/ui-app/providers';
import {
  CreditsNotice,
  type CreditsNoticeProviderChoice,
} from '@canopy/ui-app/credits';
import { CREDITS_ROW_EMPTY_DESCRIPTION } from '@canopy/ui-shared/components';
import { useBrandOptional } from '@/components/brand-provider';
import { BrandLogo } from '@/components/canopy-logo';
import { requestNewTaskModel } from '../new-task-model-request-store';
import type { SendFundingHoldView } from '../send-funding-hold-store';
import { useWebOwnSources } from './web-own-sources';

export const HELD_SEND_PROVIDER_TITLE = 'Choose how to send this';

export function heldSendProviderBody(gatewayOffered: boolean): string {
  return gatewayOffered
    ? 'Connect a Claude API key, ChatGPT API key, AI gateway, or buy credits.'
    : 'Connect a Claude API key, ChatGPT API key, or buy credits.';
}

export function HeldSendProviderChoiceNotice({
  hold,
  availableModels,
  onKeyConnected,
}: {
  readonly hold: SendFundingHoldView;
  readonly availableModels: ModelCatalog | undefined;
  readonly onKeyConnected: () => void;
}): JSX.Element | null {
  const brand = useBrandOptional();
  const [open, setOpen] = useState(false);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  const target = useMemo(() => {
    const option = availableModels?.find((row) => row.id === hold.modelId);
    return option === undefined
      ? { kind: 'continue-chat' as const }
      : {
          kind: 'continue-chat' as const,
          model: { id: option.id, label: option.label },
        };
  }, [availableModels, hold.modelId]);

  const own = useWebOwnSources({
    catalog: availableModels,
    target,
    onKeyConnected,
  });

  const choices = useMemo(
    () =>
      resolveProviderChoices({
        current: null,
        condition: 'out_of_credits',
        target,
        sources: [
          ...own.sources,
          {
            source: 'credits',
            balance: 'empty',
            runsTargetModel: true,
            billingEnabled: hold.canPurchase,
            viewer: 'signed-in',
            owner: { kind: 'personal' },
            purchaseMode: hold.canPurchase ? 'inline' : 'unavailable',
            pending: false,
          },
        ],
      }),
    [hold.canPurchase, own.sources, target],
  );

  const presentation = useMemo<ProviderChoicePresentations>(
    () => ({
      ...own.presentation,
      credits: {
        name: brand?.displayName ?? 'Credits',
        ...(brand !== null
          ? { icon: <BrandLogo brand={brand} size={16} aria-hidden /> }
          : {}),
        description: CREDITS_ROW_EMPTY_DESCRIPTION,
      },
    }),
    [brand, own.presentation],
  );

  const [autoOpened, setAutoOpened] = useState(false);
  if (!autoOpened && own.loaded && choices.primary.kind === 'choose-provider') {
    setAutoOpened(true);
    setOpen(true);
  }

  const close = useCallback((): void => setOpen(false), []);

  const { modelOf } = own;
  const choose = useCallback(
    (row: ProviderChoiceRow): void => {
      const model = modelOf(row);
      if (model === null) return;
      setOpen(false);
      hold.dismiss();
      requestNewTaskModel({
        modelId: model.id,
        harness: model.harness,
        send: true,
      });
    },
    [hold, modelOf],
  );

  const recommendedRow =
    choices.recommended === null
      ? undefined
      : choices.rows.find((row) => row.source === choices.recommended);

  const providerChoice: CreditsNoticeProviderChoice = {
    primary: choices.primary,
    providerName: own.continueName(choices.recommended),
    onContinue: (): void => {
      if (recommendedRow !== undefined) choose(recommendedRow);
    },
    onSwitchProvider: (): void => {
      const active = document.activeElement;
      restoreFocusRef.current = active instanceof HTMLElement ? active : null;
      setOpen(true);
    },
    testId: 'send-funding-provider-choice',
  };

  if (!own.loaded) return null;

  return (
    <div className="px-4 pb-2">
      <CreditsNotice
        condition="out_of_credits"
        owner={{ kind: 'personal' }}
        placement="composer"
        billingEnabled={hold.canPurchase}
        providerChoice={providerChoice}
        title={HELD_SEND_PROVIDER_TITLE}
        onDismiss={hold.dismiss}
        dismissTestId="send-funding-dismiss"
        data-testid="send-funding-notice-choose-provider"
      >
        {heldSendProviderBody(own.gatewayOffered)}
      </CreditsNotice>
      <ChooseProviderDialog
        open={open}
        onClose={close}
        choices={choices}
        target={target}
        condition="queued_held"
        presentation={presentation}
        restoreFocusRef={restoreFocusRef}
        renderRow={own.renderRow}
        renderAction={(row, { recommended }) => {
          if (row.source === 'gateway' && row.action === 'set-up')
            return (
              <ProviderChoiceActionButton
                source="gateway"
                action="set-up"
                recommended={recommended}
                onClick={() => {
                  setOpen(false);
                  own.openGatewaySetup(() => setOpen(true));
                }}
              />
            );
          if (row.action === 'use')
            return (
              <ProviderChoiceActionButton
                source={row.source}
                action="use"
                recommended={recommended}
                onClick={() => choose(row)}
              />
            );
          if (row.source === 'credits' && row.action === 'buy')
            return (
              <ProviderChoiceActionButton
                source="credits"
                action="buy"
                recommended={recommended}
                onClick={() => {
                  setOpen(false);
                  hold.buy();
                }}
              />
            );
          return null;
        }}
      />
      {own.gatewayDialog}
    </div>
  );
}
