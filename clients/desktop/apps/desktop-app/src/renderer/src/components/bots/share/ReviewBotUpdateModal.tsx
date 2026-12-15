import { type JSX, useCallback, useEffect, useState } from 'react';
import type {
  BotSharedUpdateApplyResult,
  BotSharedUpdateDiff,
} from '@canopy/protocol/canopy-core';
import {
  Button,
  CodeBlock,
  DialogModal,
  Surface,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { DiffContentView } from '@/components/activity/DiffContentView';
import {
  applySharedBotUpdate,
  reviewSharedBotUpdate,
} from '@/lib/bots/shared-bot-updates';

/** Desktop-only copy, as the install modal's (CAN-9527). */
const COPY = {
  title: 'Review update',
  loading: 'Checking the update…',
  loadFailed: 'Couldn’t load the update. Try again.',
  upToDate: 'This Bot is up to date.',
  noChanges: 'This update doesn’t change anything on your copy.',
  replaced: 'Your changes will be replaced',
  unfinished: 'The last update hasn’t finished.',
  nameReplaced: (after: string): string =>
    `Name: changed by the creator to ${after}`,
  nameKept: (before: string, after: string): string =>
    `Name: changed by the creator to ${after}. Your Bot keeps the name you gave it, ${before}.`,
  nameInUse: (before: string, after: string): string =>
    `Name: changed by the creator to ${after}. Another Bot has that name, so this one stays ${before}.`,
  details: 'Description and icon: updated by the creator',
  instructions: 'Instructions: updated by the creator',
  pluginsAdded: (names: readonly string[]): string =>
    `Plugins added: ${names.join(', ')}`,
  pluginsRemoved: (names: readonly string[]): string =>
    `Plugins removed: ${names.join(', ')}`,
  pluginsListed: (names: readonly string[]): string =>
    `Plugins in this version: ${names.join(', ')}`,
  pluginsKept: 'The plugins you picked for this Bot stay as they are.',
  routinesAdded: (names: readonly string[]): string =>
    `New routines, added off and held for your review: ${names.join(', ')}`,
  routinesChanged: (names: readonly string[]): string =>
    `Changed routines, turned off and held for your review again: ${names.join(', ')}`,
  routinesRemoved: (names: readonly string[]): string =>
    `Removed routines: ${names.join(', ')}`,
  workflowsAdded: (names: readonly string[]): string =>
    `New workflow routines, added off and held for your review: ${names.join(', ')}`,
  workflowsChanged: (names: readonly string[]): string =>
    `Changed workflow routines, turned off and held for your review again: ${names.join(', ')}`,
  workflowsRemoved: (names: readonly string[]): string =>
    `Removed workflow routines: ${names.join(', ')}`,
  // Every schedule of a workflow whose text Update writes is held.
  ownSchedulesHeld:
    'Your own schedules of a changed workflow turn off too, until you review it and turn them on.',
  newInstructions: 'New instructions',
  instructionsDiff: 'Instructions before and after',
  update: 'Update',
  updating: 'Updating…',
  close: 'Close',
  tryAgain: 'Try again',
  reviewAgain: 'Review again',
} as const;

type RefusalReason = Extract<
  BotSharedUpdateApplyResult,
  { status: 'refused' }
>['reason'];

/**
 * Main's closed refusal reasons, in this window's words. `retry` loads the
 * review again; `failed` from Update tries Update again instead.
 */
const REFUSALS: Readonly<
  Record<RefusalReason, { readonly message: string; readonly retry: boolean }>
> = {
  experiment_off: { message: 'Bots is a Labs feature.', retry: false },
  login_required: { message: 'Log in to review this update.', retry: true },
  not_found: {
    message: 'This Bot isn’t shared anymore, or you can’t see it.',
    retry: false,
  },
  not_installable: {
    message:
      'This version can’t be shown. Update the app and try again, or ask its creator to share it again.',
    retry: false,
  },
  newer_version: {
    message: 'A newer version arrived. Review it again.',
    retry: true,
  },
  failed: { message: COPY.loadFailed, retry: true },
};

const UPDATE_FAILED = 'The update didn’t finish. Try again.';

type Phase =
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'message';
      readonly message: string;
      readonly retry: boolean;
      /** Update stopped part way: Try again repeats it for this version. */
      readonly resume?: string;
      /** The share moved since Review: the retry reads "Review again". */
      readonly newer?: true;
    }
  | {
      readonly kind: 'ready';
      readonly diff: BotSharedUpdateDiff;
      readonly latestContentHash: string;
      readonly unfinished: boolean;
      readonly applying: boolean;
    };

/** What Update does with the copy's name, when the creator renamed it. */
function nameLine({
  before,
  after,
  result,
}: NonNullable<BotSharedUpdateDiff['name']>): string {
  switch (result) {
    case 'replaced':
      return COPY.nameReplaced(after);
    case 'kept':
      return COPY.nameKept(before, after);
    case 'in_use':
      return COPY.nameInUse(before, after);
  }
}

/**
 * One line per change, then "Your changes will be replaced" where the
 * person edited it. The instructions follow as text.
 */
function summaryLines(diff: BotSharedUpdateDiff): string[] {
  const { name, identity, instructions, plugins, routines } = diff;
  const { workflows } = routines;
  const part = (line: string, edited: boolean): string =>
    edited ? `${line}. ${COPY.replaced}.` : line;
  const list = (
    names: readonly string[],
    line: (names: readonly string[]) => string,
  ): string[] => (names.length > 0 ? [line(names)] : []);
  const lines = [
    ...(name === undefined ? [] : [nameLine(name)]),
    ...(identity.changed ? [part(COPY.details, identity.locallyEdited)] : []),
    ...(instructions.changed
      ? [part(COPY.instructions, instructions.locallyEdited)]
      : []),
    ...(plugins.changed
      ? [
          ...(plugins.known
            ? [
                ...list(plugins.added, COPY.pluginsAdded),
                ...list(plugins.removed, COPY.pluginsRemoved),
              ]
            : [COPY.pluginsListed(plugins.added)]),
          COPY.pluginsKept,
        ]
      : []),
    ...list(routines.added, COPY.routinesAdded),
    ...list(routines.changed, COPY.routinesChanged),
    ...list(routines.removed, COPY.routinesRemoved),
    ...list(workflows.added, COPY.workflowsAdded),
    ...list(workflows.changed, COPY.workflowsChanged),
    ...(workflows.textChanged ? [COPY.ownSchedulesHeld] : []),
    ...list(workflows.removed, COPY.workflowsRemoved),
    ...list(
      routines.locallyEdited,
      (names) => `${COPY.replaced}: ${names.join(', ')}`,
    ),
  ];
  return lines.length > 0 ? lines : [COPY.noChanges];
}

/** The diff viewer shows no change for a final newline alone. */
function withoutFinalNewline(text: string): string {
  return text.replace(/\r?\n$/, '');
}

/**
 * The instructions before and after, as a diff. The new text alone when
 * there is nothing to compare: main left out the old one (both are too
 * long), or the copy already has the new one.
 */
function InstructionsChange({
  before,
  after,
}: {
  readonly before: string | undefined;
  readonly after: string;
}): JSX.Element {
  const comparable =
    before !== undefined &&
    withoutFinalNewline(before) !== withoutFinalNewline(after);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="text-s fg-secondary">
        {comparable ? COPY.instructionsDiff : COPY.newInstructions}
      </p>
      {comparable ? (
        <Surface variant="outline" className="overflow-hidden">
          <div
            className="diff-wrap-prose flex max-h-60 flex-col"
            data-testid="bot-update-instructions-diff"
          >
            <DiffContentView
              oldValue={before}
              newValue={after}
              viewMode="unified"
              loading={false}
              truncated={false}
              binary={false}
              variant="compact"
            />
          </div>
        </Surface>
      ) : (
        <CodeBlock
          variant="tint"
          size="xs"
          font="sans"
          // CodeBlock blocks its own content in replay.
          className="max-h-60"
          data-testid="bot-update-instructions"
        >
          {after}
        </CodeBlock>
      )}
    </div>
  );
}

interface ReviewBotUpdateModalProps {
  readonly botId: string;
  readonly onClose: () => void;
  /**
   * The copy has no update to take, or Update just wrote it: its notice is
   * checked again.
   */
  readonly onUpToDate: () => void;
}

/**
 * Review update for a shared Bot's copy (CAN-9529): what an update would
 * change, with "Your changes will be replaced" on the parts the person
 * edited, the instructions before and after, and Update (S7b), which writes
 * the version shown and closes. Update reads "Try again" while an earlier
 * one hasn't finished.
 */
export function ReviewBotUpdateModal({
  botId,
  onClose,
  onUpToDate,
}: ReviewBotUpdateModalProps): JSX.Element {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });

  const load = useCallback((): void => {
    setPhase({ kind: 'loading' });
    reviewSharedBotUpdate(botId)
      .then((response) => {
        if (response.status === 'ready') {
          setPhase({
            kind: 'ready',
            diff: response.diff,
            latestContentHash: response.latestContentHash,
            unfinished: response.unfinished,
            applying: false,
          });
          return;
        }
        if (response.status === 'none') {
          onUpToDate();
          setPhase({ kind: 'message', message: COPY.upToDate, retry: false });
          return;
        }
        setPhase({ kind: 'message', ...REFUSALS[response.reason] });
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setPhase({ kind: 'message', message: COPY.loadFailed, retry: true });
      });
  }, [botId, onUpToDate]);

  useEffect(load, [load]);

  const update = useCallback(
    (latestContentHash: string): void => {
      setPhase((current) =>
        current.kind === 'ready' ? { ...current, applying: true } : current,
      );
      applySharedBotUpdate(botId, latestContentHash)
        .then((result) => {
          if (result.status === 'applied') {
            onUpToDate();
            onClose();
            return;
          }
          setPhase(
            result.reason === 'failed'
              ? {
                  kind: 'message',
                  message: UPDATE_FAILED,
                  retry: true,
                  resume: latestContentHash,
                }
              : {
                  kind: 'message',
                  ...REFUSALS[result.reason],
                  ...(result.reason === 'newer_version' ? { newer: true } : {}),
                },
          );
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          setPhase({
            kind: 'message',
            message: UPDATE_FAILED,
            retry: true,
            resume: latestContentHash,
          });
        });
    },
    [botId, onClose, onUpToDate],
  );

  return (
    <DialogModal
      title={COPY.title}
      titleId="review-bot-update-title"
      maxWidth="lg"
      onClose={onClose}
      dataTestId="review-bot-update-modal"
      trapFocus
    >
      <div className="flex min-w-0 flex-col gap-3">
        {phase.kind === 'loading' && (
          <p className="text-s fg-secondary">{COPY.loading}</p>
        )}
        {phase.kind === 'message' && (
          <p className="text-s fg-secondary" data-testid="bot-update-message">
            {phase.message}
          </p>
        )}
        {phase.kind === 'ready' && (
          <>
            {phase.unfinished && (
              <p
                className="text-s fg-secondary"
                data-testid="bot-update-unfinished"
              >
                {COPY.unfinished}
              </p>
            )}
            <ul
              className={`flex min-w-0 flex-col gap-1 text-s fg-secondary ${REPLAY_MASK_CLASS}`}
              data-testid="bot-update-changes"
            >
              {summaryLines(phase.diff).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            {phase.diff.instructions.after !== undefined && (
              <InstructionsChange
                before={phase.diff.instructions.before}
                after={phase.diff.instructions.after}
              />
            )}
          </>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          {phase.kind === 'message' && phase.retry && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                if (phase.resume === undefined) load();
                else update(phase.resume);
              }}
              data-testid="bot-update-retry"
            >
              {phase.newer === true ? COPY.reviewAgain : COPY.tryAgain}
            </Button>
          )}
          <Button
            type="button"
            variant={phase.kind === 'ready' ? 'secondary' : 'primary'}
            onClick={onClose}
            data-testid="bot-update-close"
          >
            {COPY.close}
          </Button>
          {phase.kind === 'ready' && (
            <Button
              type="button"
              variant="primary"
              disabled={phase.applying}
              onClick={() => update(phase.latestContentHash)}
              data-testid="bot-update-apply"
            >
              {phase.applying
                ? COPY.updating
                : phase.unfinished
                  ? COPY.tryAgain
                  : COPY.update}
            </Button>
          )}
        </div>
      </div>
    </DialogModal>
  );
}
