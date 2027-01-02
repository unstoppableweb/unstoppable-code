import { useState, type JSX } from 'react';
import type {
  BotDecisionAnswer,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import {
  DecisionPromptCard,
  DecisionResultRow,
  type DecisionPromptCardProps,
} from '@canopy/ui-app/bots/decisions';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;
const BOT_NAME = 'Release helper';
const NOW = Date.now();
const OPENED_AT = new Date(NOW - 5 * 60_000).toISOString();

const decision: BotDecisionView = {
  decisionId: 'bot_decision_11111111-1111-4111-8111-111111111111',
  botId: 'bot_01jfz8k3m4n5p6q7r8s9t0v1w2',
  state: 'open',
  revision: 1,
  content: {
    title: 'Give the test app access to a vault',
    summary: 'The login test needs one secret before it can run.',
    blocks: 'Checking the login fix.',
    context: 'The app asked for access **twice** and was refused both times.',
    recommendation: 'Use the test vault. It holds no customer data.',
    questions: [
      {
        id: 'vault',
        prompt: 'Which vault can it read?',
        options: [
          {
            id: 'test',
            label: 'Test vault',
            detail: 'Read only, one secret',
            recommended: true,
          },
          { id: 'none', label: 'None', detail: 'Skip the login test' },
        ],
      },
    ],
    artifacts: [],
    links: {},
  },
  openedBy: 'bot',
  openedIn: { projectId: 'bots', worktreeId: 'home', chatId: 'chat' },
  openedAt: OPENED_AT,
  updatedAt: OPENED_AT,
  closedAt: null,
  snoozedUntil: null,
  replaces: null,
  replacedBy: null,
  withdrawReason: null,
  answers: [],
  waitedMs: 0,
};

const several: BotDecisionView = {
  ...decision,
  content: {
    ...decision.content,
    title:
      'Choose how the release branch, its three open fixes and the follow-up documentation should land before the holiday freeze',
    questions: [
      ...decision.content.questions,
      {
        id: 'when',
        prompt: 'When should it run?',
        options: [
          { id: 'now', label: 'Now', recommended: true },
          { id: 'later', label: 'After the release' },
        ],
      },
    ],
    artifacts: [{ kind: 'file', path: 'mockups/access.png' }],
  },
};

const changes: BotDecisionAnswer = {
  kind: 'approve_with_changes',
  picks: [{ questionId: 'vault', optionId: 'none' }],
  note: 'Run it by hand once the vault is ready.',
};

const answered: BotDecisionView = {
  ...decision,
  state: 'answered',
  revision: 2,
  closedAt: OPENED_AT,
  answers: [
    {
      answer: changes,
      answeredBy: 'person',
      answeredAt: OPENED_AT,
      revision: 2,
      delivery: {
        userMessageId: 'message',
        state: 'delivered',
        attempts: 1,
        deliveredAt: OPENED_AT,
      },
    },
  ],
};

const attempt = {
  decisionId: decision.decisionId,
  botId: decision.botId,
  revision: 1,
  answer: changes,
  answeredAt: NOW,
};

const resultActions = {
  botName: BOT_NAME,
  onUndo: noop,
  onSendNow: noop,
  onRetry: noop,
  onDismiss: noop,
};

function Prompt({
  shown,
  position = { index: 0, count: 1 },
  folded = false,
  status,
}: {
  readonly shown: BotDecisionView;
  readonly position?: DecisionPromptCardProps['position'];
  readonly folded?: boolean;
  readonly status?: JSX.Element;
}): JSX.Element {
  const [draft, setDraft] = useState<DecisionPromptCardProps['draft']>({
    picks: Object.fromEntries(
      shown.content.questions.map(({ id, options }) => [
        id,
        options[0]?.id ?? '',
      ]),
    ),
    note: '',
    comments: [],
    foldedInChat: folded,
  });
  return (
    <DecisionPromptCard
      decision={shown}
      botName={BOT_NAME}
      now={NOW}
      draft={draft}
      position={position}
      status={status}
      onStep={noop}
      onFoldedChange={(foldedInChat): void =>
        setDraft({ ...draft, foldedInChat })
      }
      onPick={(questionId, optionId): void =>
        setDraft({
          ...draft,
          picks: { ...draft.picks, [questionId]: optionId },
        })
      }
      onNoteChange={(note): void => setDraft({ ...draft, note })}
      onRemoveComment={noop}
      onApprove={noop}
      onApproveChanges={noop}
      onHold={noop}
      onSnooze={noop}
      onOpen={noop}
    />
  );
}

export function DecisionPromptSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Decision above the message box"
      hint="A Bot's waiting decision, asked in the chat it blocks. It answers the same decision as the Decisions inbox. After an answer the card gives way to a result row."
    >
      <SpecimenCell label="One question">
        <div className="w-full max-w-180">
          <Prompt shown={decision} />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Several questions, two waiting, long title">
        <div className="w-full max-w-180">
          <Prompt shown={several} position={{ index: 0, count: 2 }} />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Hidden question">
        <div className="w-full max-w-180">
          <Prompt shown={decision} folded />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Narrow, answer not sent">
        <div className="w-full max-w-90">
          <Prompt
            shown={decision}
            status={
              <DecisionResultRow
                {...resultActions}
                decision={decision}
                pending={undefined}
                outcome={{ kind: 'failed', attempt }}
              />
            }
          />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Results: can undo, sent, changed first, withdrawn">
        <div className="flex w-full max-w-180 flex-col gap-2">
          <DecisionResultRow
            {...resultActions}
            decision={{ ...decision, state: 'answered' }}
            pending={{ ...attempt, sendsAt: NOW + 5_000 }}
            outcome={undefined}
          />
          <DecisionResultRow
            {...resultActions}
            decision={answered}
            pending={undefined}
            outcome={undefined}
          />
          <DecisionResultRow
            {...resultActions}
            decision={answered}
            pending={undefined}
            outcome={{ kind: 'changed', attempt }}
          />
          <DecisionResultRow
            {...resultActions}
            decision={{
              ...decision,
              state: 'withdrawn',
              withdrawReason: 'The test no longer needs a secret.',
            }}
            pending={undefined}
            outcome={undefined}
          />
        </div>
      </SpecimenCell>
    </SpecimenPanel>
  );
}
