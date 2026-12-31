'use client';

import { ErrorBanner, Surface } from '@canopy/ui-shared/components';

import { PlanExcerpt } from '@canopy/ui-shared/components';
import { createPortal } from 'react-dom';
import { TextArea } from '@canopy/ui-shared/components';
import { MessageSquarePlus } from 'lucide-react';
import { Button } from '@canopy/ui-shared/components';
import type { CSSProperties, JSX, KeyboardEvent } from 'react';

function submitOnEnter(
  event: KeyboardEvent<HTMLTextAreaElement>,
  submit: () => void,
): void {
  if (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.nativeEvent.isComposing
  ) {
    event.preventDefault();
    submit();
  }
}

export interface SelectionCommentPopoverProps {
  selection: { text: string; top: number; left: number };
  composerOpen: boolean;
  body: string;
  pending: boolean;
  error: string | null;
  onOpenComposer: () => void;
  onChangeBody: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function SelectionCommentPopover({
  selection,
  composerOpen,
  body,
  pending,
  error,
  onOpenComposer,
  onChangeBody,
  onSubmit,
  onCancel,
}: SelectionCommentPopoverProps): JSX.Element {
  const style: CSSProperties = {
    position: 'fixed',
    top: selection.top,
    left: `clamp(9.5rem, ${selection.left}px, 100vw - 9.5rem)`,
    transform: `translate(-50%, max(-100% - 8px, ${8 - selection.top}px))`,
    zIndex: 50,
  };

  const portalTarget = typeof document !== 'undefined' ? document.body : null;
  const place = (node: JSX.Element): JSX.Element =>
    portalTarget ? createPortal(node, portalTarget) : node;

  if (!composerOpen) {
    return place(
      <div style={style}>
        <Button
          size="compact"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onOpenComposer}
          data-testid="plan-selection-comment"
        >
          <MessageSquarePlus size={13} />
          Comment
        </Button>
      </div>,
    );
  }

  return place(
    <div style={style} className="w-72">
      <Surface
        variant="floating"
        padding="tight"
        gap="inline"
        data-testid="plan-selection-composer"
      >
        <PlanExcerpt variant="selection">“{selection.text}”</PlanExcerpt>
        <TextArea
          autoFocus
          value={body}
          onChange={(event) => onChangeBody(event.target.value)}
          onKeyDown={(event) => submitOnEnter(event, onSubmit)}
          rows={3}
          aria-label="Comment"
          data-testid="plan-selection-input"
          placeholder="Comment on the highlighted text…"
        />
        <ErrorBanner className="" errorSource="shared-plan" error={error} />
        <div className="flex items-center justify-end gap-2">
          <Button size="compact" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="compact"
            onClick={onSubmit}
            disabled={pending || body.trim().length === 0}
            data-testid="plan-selection-submit"
          >
            Add comment
          </Button>
        </div>
      </Surface>
    </div>,
  );
}
