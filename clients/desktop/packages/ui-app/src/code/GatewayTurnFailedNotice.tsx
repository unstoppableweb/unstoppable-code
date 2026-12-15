'use client';

import type { JSX, ReactNode } from 'react';
import type { GatewayTurnFailure } from '@canopy/protocol/llm-gateway';
import {
  CHOOSE_ANOTHER_PROVIDER_LABEL,
  Disclosure,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';

/** The failure facts the notice states; the host keeps the event's identity. */
export type GatewayTurnFailedNoticeFailure = Omit<
  GatewayTurnFailure,
  'turnUserMessageId' | 'gatewayOrganizationId'
>;

export interface GatewayTurnFailedNoticeRetry {
  readonly onRetry: () => void;
  /** The retry is being sent: every other action waits. */
  readonly inFlight: boolean;
  /** Why Try again can't run now, shown as its tooltip. */
  readonly unavailableReason?: string;
}

export interface GatewayTurnFailedNoticeResume {
  /** From `resumeAtLabel`, the usage-limit notice's own words. */
  readonly label: string;
  readonly onResume: () => void;
  readonly inFlight?: boolean;
  readonly disabled?: boolean;
}

export interface GatewayTurnFailedNoticeProps {
  readonly failure: GatewayTurnFailedNoticeFailure;
  readonly onDismiss: () => void;
  readonly retry?: GatewayTurnFailedNoticeRetry;
  /** Opens the host's provider choice; omitted where none is wired. */
  readonly onChooseProvider?: () => void;
  /** Only while an earlier usage limit is active and resume is allowed. */
  readonly resume?: GatewayTurnFailedNoticeResume;
}

/**
 * What the notice may claim about delivery, from the evidence table in the
 * CAN-9268 plan. Only a confirmed local refusal with no dispatch says nothing
 * was sent; anything uncertain makes no delivery claim at all.
 */
function gatewayTurnFailedCopy(
  failure: GatewayTurnFailedNoticeFailure,
  name: ReactNode,
): { readonly title: ReactNode; readonly message: string } {
  const next = 'Try again or choose another provider.';
  switch (failure.stage) {
    case 'before-dispatch':
      return failure.nothingSent
        ? {
            title: <>Couldn&apos;t send this to {name}</>,
            message: `Nothing was sent. ${next}`,
          }
        : { title: <>{name} couldn&apos;t finish this</>, message: next };
    case 'gateway-response':
      return { title: <>{name} returned an error</>, message: next };
    case 'transport':
      return {
        title: <>The connection to {name} failed</>,
        message: next,
      };
    case 'unknown':
      return { title: <>{name} couldn&apos;t finish this</>, message: next };
  }
}

/**
 * A gateway-routed turn failed (CAN-9268): names the gateway, says only what
 * the delivery evidence supports, and offers the ways forward. The provider's
 * own error text stays behind Details, collapsed, and out of session replay.
 * Host state (which turn, retry eligibility, the provider dialog) stays with
 * the host; this renders what it is handed.
 */
export function GatewayTurnFailedNotice({
  failure,
  onDismiss,
  retry,
  onChooseProvider,
  resume,
}: GatewayTurnFailedNoticeProps): JSX.Element {
  // A gateway's name is user-written: replay keeps its shape, not its words.
  const name = <span className={REPLAY_MASK_CLASS}>{failure.gatewayName}</span>;
  const copy = gatewayTurnFailedCopy(failure, name);
  const retrying = retry?.inFlight === true;
  const detailText = failure.providerErrorDetail?.trim();
  const hasDetails = failure.status !== undefined || Boolean(detailText);
  const actionCount =
    (resume ? 1 : 0) + (onChooseProvider ? 1 : 0) + (retry ? 1 : 0);
  const actions =
    actionCount > 0 ? (
      <>
        {resume ? (
          <NoticeButton
            data-testid="chat-input-gateway-turn-failed-resume"
            onClick={resume.onResume}
            busy={resume.inFlight === true}
            disabled={retrying || resume.disabled === true}
          >
            {resume.label}
          </NoticeButton>
        ) : null}
        {onChooseProvider ? (
          <NoticeButton
            data-testid="chat-input-gateway-turn-failed-choose-provider"
            onClick={onChooseProvider}
            disabled={retrying}
          >
            {CHOOSE_ANOTHER_PROVIDER_LABEL}
          </NoticeButton>
        ) : null}
        {retry ? (
          <NoticeButton
            variant="primary"
            data-testid="chat-input-gateway-turn-failed-retry"
            onClick={retry.onRetry}
            busy={retrying}
            disabled={retry.unavailableReason !== undefined}
            {...(retry.unavailableReason !== undefined
              ? { title: retry.unavailableReason }
              : {})}
          >
            Try again
          </NoticeButton>
        ) : null}
      </>
    ) : undefined;
  return (
    <Notice
      intent="destructive"
      shape="composer"
      errorSource="chat-gateway-turn-failed"
      title={copy.title}
      data-testid="chat-input-gateway-turn-failed"
      onDismiss={onDismiss}
      dismissLabel="Dismiss gateway notice"
      dismissDisabled={retrying}
      dismissTestId="chat-input-gateway-turn-failed-dismiss"
      {...(actions !== undefined
        ? {
            actions,
            actionsPlacement: actionCount > 2 ? 'below' : 'trailing',
          }
        : {})}
      {...(hasDetails
        ? {
            detailGap: 'inline' as const,
            detail: (
              <Disclosure
                label="Details"
                dataTestId="chat-input-gateway-turn-failed-details"
              >
                <p
                  className={`max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs fg-secondary ${REPLAY_BLOCK_CLASS}`}
                  data-selectable
                >
                  {[
                    failure.status !== undefined
                      ? `HTTP ${String(failure.status)}`
                      : null,
                    detailText || null,
                  ]
                    .filter(Boolean)
                    .join('\n')}
                </p>
              </Disclosure>
            ),
          }
        : {})}
    >
      {copy.message}
    </Notice>
  );
}
