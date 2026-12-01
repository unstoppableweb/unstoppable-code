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

/** The held send's notice (CAN-7502): how to send it, not "out of credits". */
export const HELD_SEND_PROVIDER_TITLE = 'Choose how to send this';

/** What the notice offers, naming the AI gateway where it is offered. */
export function heldSendProviderBody(gatewayOffered: boolean): string {
  // One list with a single "or", in the order the provider list offers them.
  return gatewayOffered
    ? 'Connect a Claude API key, ChatGPT API key, AI gateway, or buy credits.'
    : 'Connect a Claude API key, ChatGPT API key, or buy credits.';
}

/**
 * A held New Task send at 0 credits while the person's own key could fund it
 * (CAN-7502): the out-of-credits notice offers "Choose provider" (or
 * "Continue with your Claude key" once exactly one key is ready), and the
 * shared provider dialog connects a key in place. Choosing a key moves the
 * draft onto that key's model and sends it, through the funding gate again.
 * Buying from the credits row opens the hold's checkout.
 */
export function HeldSendProviderChoiceNotice({
  hold,
  availableModels,
  onKeyConnected,
}: {
  readonly hold: SendFundingHoldView;
  readonly availableModels: ModelCatalog | undefined;
  /** Refetch the catalog, so the key's models are listed. */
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

  // A new task has no harness yet: either key can start it.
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

  // With nothing ready to send it, the list is the only next step: it opens
  // with the hold, once, so choosing doesn't take another click. Closing it
  // leaves the notice to reopen it.
  const [autoOpened, setAutoOpened] = useState(false);
  if (!autoOpened && own.loaded && choices.primary.kind === 'choose-provider') {
    setAutoOpened(true);
    setOpen(true);
  }

  const close = useCallback((): void => setOpen(false), []);

  /** Move the draft onto the row's model and send it. */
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

  // Until the key and gateway statuses answer, the notice would change its
  // copy under the person and the list would open late: it appears once,
  // settled, as the list opens with it. The composer's footer already says
  // what the send waits on.
  if (!own.loaded) return null;

  return (
    <div className="px-4 pb-2">
      <CreditsNotice
        condition="out_of_credits"
        owner={{ kind: 'personal' }}
        placement="composer"
        billingEnabled={hold.canPurchase}
        providerChoice={providerChoice}
        // A first message has no chat to keep going yet: it asks how to send
        // it, before saying anything about a balance (CAN-7502).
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
        // A held message, not a stopped chat: "Choose a provider" and "Pick
        // a provider to send your message."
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
                  // The setup dialog takes over from the list, and the list
                  // comes back when it closes.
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
                  // The dialog closes before the checkout opens.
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
