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
  /** The action that stopped, for the title. */
  readonly kind: HandoffSummaryKind;
  /** Retries that action on the built-in default, once; nothing is saved. */
  readonly onUseDefault: () => void;
  /** Runs before Settings opens, such as closing the dialog it sits in. */
  readonly onChooseModel: () => void;
  /** The one-time default is running. */
  readonly busy?: boolean;
  /**
   * The stopped action's own button, offered as the retry only when the
   * model can come back without a settings change (starting Ollama).
   */
  readonly retryAction?: ReactNode;
  /** Another action owns the surface, so neither button can start. */
  readonly disabled?: boolean;
  /**
   * Inside a dialog, which owns the primary action, so the one-time default
   * is secondary.
   */
  readonly inDialog?: boolean;
  /** The host's other answers that still work, before the repair's. */
  readonly leadingActions?: ReactNode;
}

/**
 * Shown after an action (Start new chat, Hand off session) stopped because
 * its model can't run. Offers that action on the default, once, and the
 * setting where the model is chosen. The stopped action stays as the retry
 * only for a local model, which starting Ollama can bring back; any other
 * refusal would repeat.
 */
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
