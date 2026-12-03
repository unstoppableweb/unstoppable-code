'use client';

import type { JSX } from 'react';
import { ChoiceField } from '../../primitives/Choice';
import { Fact, FactList } from '../../primitives/FactList';
import { Notice, NoticeButton } from '../../primitives/Notice';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { BotGlyph } from './BotGlyph';
import type { BotProposalCardModel } from './bot-proposal-card-model';

export interface BotProposalCardProps {
  readonly model: BotProposalCardModel;
  /**
   * The person's answer. Omit where the host can't answer (a viewer of
   * another computer's chat): the card then shows the proposal and its
   * state as read-only text, without buttons.
   */
  readonly onAnswer?: (answer: 'accept' | 'decline') => void;
  /**
   * The "Don't ask again" checkbox (CAN-8702). Omit where the host can't
   * answer; the checkbox then doesn't show.
   */
  readonly onDontAskAgainChange?: (checked: boolean) => void;
  readonly testId?: string;
}

/**
 * A Bot proposal in the chat that made it (CAN-8133): what would be created
 * or changed, in plain words, and the person's answer. Pure display; the
 * host reads the proposal and sends the answer.
 */
export function BotProposalCard({
  model,
  onAnswer,
  onDontAskAgainChange,
  testId = 'bot-proposal-card',
}: BotProposalCardProps): JSX.Element {
  const dontAskAgain =
    onAnswer === undefined ||
    onDontAskAgainChange === undefined ||
    model.dontAskAgain === null ? null : (
      <ChoiceField
        label={model.dontAskAgain.label}
        checked={model.dontAskAgain.checked}
        disabled={model.dontAskAgain.disabled}
        data-testid={`${testId}-dont-ask-again`}
        onChange={(event): void =>
          onDontAskAgainChange(event.currentTarget.checked)
        }
      />
    );
  const actions =
    onAnswer === undefined || model.actions.length === 0 ? null : (
      <>
        {model.actions.map((action) => (
          <NoticeButton
            key={`${action.answer}:${action.label}`}
            variant={action.answer === 'accept' ? 'primary' : 'secondary'}
            disabled={action.disabled}
            busy={action.busy}
            data-testid={`${testId}-${action.answer}`}
            onClick={(): void => onAnswer(action.answer)}
          >
            {action.label}
          </NoticeButton>
        ))}
      </>
    );
  return (
    <div className="pt-1">
      <Notice
        intent={model.intent}
        icon={
          model.glyph ? <BotGlyph value={model.glyph} size="sm" /> : undefined
        }
        data-testid={testId}
        data-bot-proposal-phase={model.phase}
        data-chat-notice=""
        title={<span className={REPLAY_BLOCK_CLASS}>{model.title}</span>}
        detail={model.message ?? undefined}
        announceDetail
        actions={actions}
        actionsPlacement="below"
      >
        {model.summary !== null ? (
          <p className={REPLAY_BLOCK_CLASS}>{model.summary}</p>
        ) : null}
        {model.rows.length > 0 ? (
          <FactList rowGap="0.5" columnGap="3">
            {model.rows.map((row) => (
              <Fact key={row.label} label={row.label}>
                <span className={REPLAY_BLOCK_CLASS}>{row.value}</span>
              </Fact>
            ))}
          </FactList>
        ) : null}
        {dontAskAgain}
      </Notice>
    </div>
  );
}
