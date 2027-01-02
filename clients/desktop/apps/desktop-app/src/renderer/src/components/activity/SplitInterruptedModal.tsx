import { DialogActionFooter } from '@canopy/ui-shared/components';
import { type JSX } from 'react';
import { DialogModal } from '@/components/shared/DialogModal';
import { Button, Surface } from '@canopy/ui-shared/components';

export interface SplitInterruptedModalProps {
  worktreeName: string;
  childTotal: number;
  onResume: () => void;
  onDiscard: () => void;
  onDismiss: () => void;
}

export function SplitInterruptedModal({
  worktreeName,
  childTotal,
  onResume,
  onDiscard,
  onDismiss,
}: SplitInterruptedModalProps): JSX.Element {
  return (
    <DialogModal
      inset="flush"
      onClose={onDismiss}
      title="Split PR interrupted"
      subtitle={`Worktree ${worktreeName}`}
      maxWidth="lg"
      dataTestId="split-interrupted-modal"
    >
      <div className="flex flex-col px-6 py-4 gap-3">
        <p className="text-s fg-primary/90">
          A Split PR run for this worktree was interrupted before it finished
          {childTotal > 0
            ? ` (${childTotal} ${childTotal === 1 ? 'child' : 'children'})`
            : ''}
          .
        </p>
        <Surface variant="subtle" corner="8">
          <p
            className="px-3 py-2 text-xs fg-secondary"
            data-testid="split-interrupted-resume-note"
          >
            Resuming after a restart re-plans the split. Unchanged plans resume
            from where they left off; if you change the plan, discard the split
            state and start over instead.
          </p>
        </Surface>
      </div>

      <DialogActionFooter wrap center>
        <Button
          size="compact"
          onClick={onDismiss}
          data-testid="split-interrupted-dismiss"
        >
          Dismiss
        </Button>
        <Button
          variant="ghost-destructive"
          size="compact"
          onClick={onDiscard}
          data-testid="split-interrupted-discard"
        >
          Discard split state
        </Button>
        <Button
          variant="primary"
          size="compact"
          onClick={onResume}
          data-testid="split-interrupted-resume"
        >
          Resume
        </Button>
      </DialogActionFooter>
    </DialogModal>
  );
}
