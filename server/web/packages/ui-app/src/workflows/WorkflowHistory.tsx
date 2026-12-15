'use client';

import { useId, type JSX, type ReactNode } from 'react';
import {
  Button,
  EmptyStateRow,
  Heading,
  Notice,
  Surface,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  WORKFLOW_HISTORY_DELETED_CHAT,
  workflowHistoryDroppedLabel,
  type WorkflowHistoryModel,
  type WorkflowHistoryRow,
  type WorkflowHistoryRowActor,
  type WorkflowHistoryRowChat,
} from './workflow-history-model';

export type WorkflowHistoryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly model: WorkflowHistoryModel };

export interface WorkflowHistoryProps {
  readonly state: WorkflowHistoryState;
  /** Opens the chat that made a change. */
  readonly onOpenChat: (
    chat: Extract<WorkflowHistoryRowChat, { kind: 'open' }>['chat'],
  ) => void;
}

function ActorText({
  actor,
}: {
  readonly actor: WorkflowHistoryRowActor;
}): ReactNode {
  switch (actor.kind) {
    case 'you':
      return 'You';
    case 'bot':
      // A Bot's name is user-authored, so session replay masks it.
      return (
        <>
          <span className={REPLAY_MASK_CLASS}>{actor.name}</span>
          {actor.deleted ? ' (deleted)' : null}
        </>
      );
    case 'agent':
      return actor.projectName === undefined ? (
        'An agent'
      ) : (
        // A project's title is user-authored, so session replay masks it.
        <>
          An agent in{' '}
          <span className={REPLAY_MASK_CLASS}>{actor.projectName}</span>
        </>
      );
    case 'none':
      return null;
  }
}

function HistoryRow({
  row,
  onOpenChat,
}: {
  readonly row: WorkflowHistoryRow;
  readonly onOpenChat: WorkflowHistoryProps['onOpenChat'];
}): JSX.Element {
  const { chat } = row;
  return (
    <li
      className="flex items-start gap-4 px-4 py-3"
      data-testid="workflow-history-row"
      data-actor={row.actor.kind}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          {row.actor.kind === 'none' ? null : (
            <span className="fg-primary" data-testid="workflow-history-actor">
              <ActorText actor={row.actor} />
            </span>
          )}
          <span
            className={
              row.actor.kind === 'none' ? 'fg-primary' : 'fg-secondary'
            }
            data-testid="workflow-history-change"
          >
            {row.change}
          </span>
          {row.schedule !== undefined ? (
            // A schedule's name is user-authored.
            <span
              className={`min-w-0 truncate fg-secondary ${REPLAY_MASK_CLASS}`}
              data-testid="workflow-history-schedule"
            >
              {row.schedule}
            </span>
          ) : null}
        </span>
        {chat?.kind === 'open' ? (
          <span className="flex min-w-0 text-xs">
            <Button
              variant="link"
              data-testid="workflow-history-chat"
              onClick={(): void => onOpenChat(chat.chat)}
            >
              {/* A chat's title is user-authored. */}
              <span className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}>
                {chat.title}
              </span>
            </Button>
          </span>
        ) : chat?.kind === 'deleted' ? (
          <span
            className="text-xs fg-tertiary"
            data-testid="workflow-history-chat-deleted"
          >
            {WORKFLOW_HISTORY_DELETED_CHAT}
          </span>
        ) : null}
      </div>
      <span
        className="shrink-0 text-xs fg-tertiary"
        data-testid="workflow-history-time"
      >
        {row.time}
      </span>
    </li>
  );
}

/**
 * The Workflow page's History (BOTS-17): who changed the workflow and its
 * schedules, newest first. An agent or Bot row links to the chat that made
 * the change while that chat is still there.
 */
export function WorkflowHistory({
  state,
  onOpenChat,
}: WorkflowHistoryProps): JSX.Element {
  const headingId = useId();
  let body: ReactNode;
  if (state.kind === 'loading') {
    body = (
      <p className="text-s fg-tertiary" data-testid="workflow-history-loading">
        Loading history…
      </p>
    );
  } else if (state.kind === 'error') {
    body = (
      <Notice
        intent="destructive"
        errorSource="workflow-history-load"
        data-testid="workflow-history-error"
      >
        History couldn’t be loaded.
      </Notice>
    );
  } else if (state.model.rows.length === 0) {
    body = (
      <EmptyStateRow
        title="No changes recorded yet"
        testId="workflow-history-empty"
      />
    );
  } else {
    body = (
      <>
        <Surface variant="outline">
          <ul className="divide-y" data-testid="workflow-history-rows">
            {state.model.rows.map((row) => (
              <HistoryRow key={row.key} row={row} onOpenChat={onOpenChat} />
            ))}
          </ul>
        </Surface>
        {state.model.dropped > 0 ? (
          <p
            className="text-xs fg-tertiary"
            data-testid="workflow-history-dropped"
          >
            {workflowHistoryDroppedLabel(state.model.dropped)}
          </p>
        ) : null}
      </>
    );
  }
  return (
    <section
      className="flex flex-col gap-2"
      aria-labelledby={headingId}
      data-testid="workflow-history"
    >
      <div className="flex min-h-7 items-center gap-2">
        <Heading level={2} variant="title" id={headingId}>
          History
        </Heading>
      </div>
      {body}
    </section>
  );
}
