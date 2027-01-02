import type { JSX, ReactNode } from 'react';
import type {
  HandoffSummaryKind,
  HandoffSummaryModelUnavailable,
} from '@canopy/desktop-shared/types';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import {
  HANDOFF_MODEL_CHOOSE_LABEL,
  HANDOFF_MODEL_SETTING,
  handoffModelRepairCopy,
  handoffModelRepairOffersRetry,
} from '@/lib/handoff-model-repair';
import { useNavigationStore } from '@/stores/navigationStore';

function openHandoffModelSetting(): void {
  useNavigationStore.getState().openSettings(HANDOFF_MODEL_SETTING.section, {
    scrollTo: HANDOFF_MODEL_SETTING.scrollTo,
  });
}

export interface HandoffModelRepairNoticeProps {
  readonly unavailable: HandoffSummaryModelUnavailable;
  readonly kind: HandoffSummaryKind;
  readonly onUseDefault: () => void;
  readonly onChooseModel: () => void;
  readonly busy?: boolean;
  readonly retryAction?: ReactNode;
  readonly disabled?: boolean;
  readonly inDialog?: boolean;
  readonly leadingActions?: ReactNode;
}

export function HandoffModelRepairNotice({
  unavailable,
  kind,
  onUseDefault,
  onChooseModel,
  busy = false,
  retryAction,
  disabled = false,
  inDialog = false,
  leadingActions,
}: HandoffModelRepairNoticeProps): JSX.Element {
  const copy = handoffModelRepairCopy(unavailable, kind);
  const retry = handoffModelRepairOffersRetry(unavailable.reason)
    ? retryAction
    : undefined;
  return (
    <Notice
      intent="attention"
      title={copy.title}
      data-testid="handoff-model-repair"
      actionsPlacement={
        leadingActions !== undefined || retry !== undefined
          ? 'below'
          : 'trailing'
      }
      actions={
        <>
          {leadingActions}
          {retry}
          <NoticeButton
            data-testid="handoff-model-repair-choose"
            disabled={disabled || busy}
            onClick={() => {
              onChooseModel();
              openHandoffModelSetting();
            }}
          >
            {HANDOFF_MODEL_CHOOSE_LABEL}
          </NoticeButton>
          {copy.useDefaultLabel !== undefined ? (
            <NoticeButton
              variant={inDialog ? 'secondary' : 'primary'}
              data-testid="handoff-model-repair-use-default"
              disabled={disabled}
              busy={busy}
              onClick={onUseDefault}
            >
              {copy.useDefaultLabel}
            </NoticeButton>
          ) : null}
        </>
      }
    >
      {copy.message}
    </Notice>
  );
}
