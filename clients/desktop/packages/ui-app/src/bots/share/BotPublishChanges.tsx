'use client';

import { useMemo, useState, type JSX, type ReactNode } from 'react';
import type { SharedBotDocument } from '@canopy/protocol/bots';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { UnifiedDiffView } from '../../code/file/UnifiedDiffView';
import { BOT_PUBLISH_CHANGES_COPY as COPY } from '../bots-copy';
import { botPublishChanges, botPublishHasChanges } from './bot-publish-changes';

export interface BotPublishChangesProps {
  /** The cloud copy people have; absent when it couldn't be read. */
  readonly published: SharedBotDocument | undefined;
  /** The copy Publish update sends: the preview the dialog shows. */
  readonly current: SharedBotDocument;
}

function Row({
  label,
  testId,
  children,
}: {
  readonly label: string;
  readonly testId: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <li className="flex min-w-0 items-baseline gap-2" data-testid={testId}>
      <span className="shrink-0 text-xs fg-primary">{label}</span>
      <span className="min-w-0 flex-1 text-xs text-pretty fg-tertiary">
        {children}
      </span>
    </li>
  );
}

/**
 * What Publish update changes for people who added a shared Bot
 * (CAN-10655): one line per changed part, with the instructions' line
 * counts and their diff on request.
 */
export function BotPublishChanges({
  published,
  current,
}: BotPublishChangesProps): JSX.Element {
  const [showDiff, setShowDiff] = useState(false);
  const changes = useMemo(
    () =>
      published === undefined ? null : botPublishChanges(published, current),
    [current, published],
  );
  if (changes === null)
    return (
      <p
        className="text-xs fg-tertiary"
        data-testid="bot-publish-changes-unavailable"
      >
        {COPY.unavailable}
      </p>
    );
  if (!botPublishHasChanges(changes))
    return (
      <p className="text-xs fg-tertiary" data-testid="bot-publish-changes-none">
        {COPY.none}
      </p>
    );
  const { plugins, routines, instructions } = changes;
  return (
    <div className="flex flex-col gap-2" data-testid="bot-publish-changes">
      <ul className="flex flex-col gap-1">
        {changes.name !== null && (
          <Row label={COPY.name} testId="bot-publish-change-name">
            <span className={REPLAY_MASK_CLASS}>
              {COPY.renamed(changes.name.before, changes.name.after)}
            </span>
          </Row>
        )}
        {changes.details && (
          <Row label={COPY.details} testId="bot-publish-change-details">
            {COPY.edited}
          </Row>
        )}
        {instructions !== null && (
          <Row
            label={COPY.instructions}
            testId="bot-publish-change-instructions"
          >
            <span className="flex items-baseline gap-2">
              <span className="tabular-nums fg-success">
                +{String(instructions.added)}
              </span>
              <span className="tabular-nums fg-destructive">
                −{String(instructions.removed)}
              </span>
              <Button
                type="button"
                variant="link"
                aria-expanded={showDiff}
                data-testid="bot-publish-see-changes"
                onClick={(): void => setShowDiff((open) => !open)}
              >
                {showDiff ? COPY.hideChanges : COPY.seeChanges}
              </Button>
            </span>
          </Row>
        )}
        {plugins.added.length > 0 && (
          <Row
            label={COPY.pluginsAdded}
            testId="bot-publish-change-plugins-added"
          >
            <span className={REPLAY_MASK_CLASS}>
              {plugins.added.join(', ')}
            </span>
          </Row>
        )}
        {plugins.updated.length > 0 && (
          <Row
            label={COPY.pluginsUpdated}
            testId="bot-publish-change-plugins-updated"
          >
            <span className={REPLAY_MASK_CLASS}>
              {plugins.updated.join(', ')}
            </span>
          </Row>
        )}
        {plugins.removed.length > 0 && (
          <Row
            label={COPY.pluginsRemoved}
            testId="bot-publish-change-plugins-removed"
          >
            <span className={REPLAY_MASK_CLASS}>
              {plugins.removed.join(', ')}
            </span>
          </Row>
        )}
        {routines.added.length > 0 && (
          <Row
            label={COPY.routinesAdded}
            testId="bot-publish-change-routines-added"
          >
            <span className={REPLAY_MASK_CLASS}>
              {routines.added.join(', ')}
            </span>
          </Row>
        )}
        {routines.changed.length > 0 && (
          <Row
            label={COPY.routinesChanged}
            testId="bot-publish-change-routines-changed"
          >
            <span className={REPLAY_MASK_CLASS}>
              {routines.changed.join(', ')}
            </span>
          </Row>
        )}
        {routines.removed.length > 0 && (
          <Row
            label={COPY.routinesRemoved}
            testId="bot-publish-change-routines-removed"
          >
            <span className={REPLAY_MASK_CLASS}>
              {routines.removed.join(', ')}
            </span>
          </Row>
        )}
        {changes.other && (
          <Row label={COPY.other} testId="bot-publish-change-other">
            {COPY.otherDetail}
          </Row>
        )}
      </ul>
      {instructions !== null && showDiff && (
        // Bot content: UnifiedDiffView keeps it out of session replay.
        <div
          className="flex max-h-64 min-h-0 flex-col"
          data-testid="bot-publish-instructions-diff"
        >
          <UnifiedDiffView patch={instructions.patch} />
        </div>
      )}
    </div>
  );
}
