import { useRef, useState, type JSX } from 'react';
import {
  MAX_TURN_FEEDBACK_COMMENT_LENGTH,
  TURN_FEEDBACK_REASONS,
  type TurnFeedbackReason,
} from '@canopy/protocol/turn-feedback';
import { Button } from '../primitives/Button';
import { Chip } from '../primitives/Chip';
import { DialogModal } from '../primitives/DialogModal';
import { TextArea } from '../primitives/Field';

const REASON_LABELS: Record<TurnFeedbackReason, string> = {
  'incorrect-or-didnt-work': "Incorrect or didn't work",
  'ignored-instructions': 'Ignored my instructions',
  'changed-more-than-asked': 'Changed more than I asked',
  'broke-something': 'Broke something that worked',
  'got-stuck': 'Got stuck or went in circles',
  'missed-context': 'Missed important context',
  'unsafe-action': 'Took an unsafe action',
  other: 'Something else',
};

export interface TurnFeedbackDialogProps {
  onClose: () => void;
  onSubmit: (detail: { reason?: TurnFeedbackReason; comment?: string }) => void;
  onOpenAppFeedback?: () => void;
}

export function TurnFeedbackDialog({
  onClose,
  onSubmit,
  onOpenAppFeedback,
}: TurnFeedbackDialogProps): JSX.Element {
  const [reason, setReason] = useState<TurnFeedbackReason | undefined>(
    undefined,
  );
  const [comment, setComment] = useState('');
  const commentRef = useRef<HTMLTextAreaElement | null>(null);

  const trimmed = comment.trim();
  const hasDetail = reason !== undefined || trimmed.length > 0;
  const submit = (): void => {
    onSubmit({
      ...(reason ? { reason } : {}),
      ...(trimmed.length > 0 ? { comment: trimmed } : {}),
    });
  };

  return (
    <DialogModal
      trapFocus
      initialFocusRef={commentRef}
      onClose={onClose}
      title="What went wrong?"
      subtitle="Optional, but it helps us fix it faster."
      maxWidth="md"
      headerBorder={false}
      dataTestId="turn-feedback-dialog"
    >
      <div className="flex flex-col gap-3">
        <div
          role="group"
          aria-label="Reason"
          data-testid="turn-feedback-reasons"
          className="flex flex-wrap gap-1.5 pointer-coarse:gap-y-5"
        >
          {TURN_FEEDBACK_REASONS.map((code) => {
            const selected = reason === code;
            return (
              <Chip
                key={code}
                selected={selected}
                actionTestId={`turn-feedback-reason-${code}`}
                onClick={(): void => {
                  setReason(selected ? undefined : code);
                }}
              >
                {REASON_LABELS[code]}
              </Chip>
            );
          })}
        </div>

        <TextArea
          id="turn-feedback-comment"
          ref={commentRef}
          data-testid="turn-feedback-comment"
          aria-label="Anything else you want to add?"
          placeholder="Anything else?"
          value={comment}
          onChange={(event): void => {
            setComment(event.target.value);
          }}
          onKeyDown={(event): void => {
            if (
              event.key !== 'Enter' ||
              !(event.metaKey || event.ctrlKey) ||
              event.nativeEvent.isComposing
            )
              return;
            event.preventDefault();
            if (hasDetail && !event.repeat) submit();
          }}
          rows={3}
          maxLength={MAX_TURN_FEEDBACK_COMMENT_LENGTH}
        />

        <div className="flex items-center justify-end gap-2 pt-1">
          {onOpenAppFeedback && (
            <Button
              variant="ghost"
              size="compact"
              data-testid="turn-feedback-open-app-feedback"
              onClick={onOpenAppFeedback}
              className="mr-auto"
            >
              Report a bug with logs
            </Button>
          )}
          <Button
            size="compact"
            data-testid="turn-feedback-skip"
            onClick={onClose}
          >
            Skip
          </Button>
          <Button
            variant="primary"
            size="compact"
            data-testid="turn-feedback-submit"
            disabled={!hasDetail}
            onClick={submit}
          >
            Send feedback
          </Button>
        </div>
      </div>
    </DialogModal>
  );
}
