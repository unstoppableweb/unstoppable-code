'use client';

import { Surface } from '@canopy/ui-shared/components';

import { PlanExcerpt } from '@canopy/ui-shared/components';
import { createPortal } from 'react-dom';
import { TextArea } from '@canopy/ui-shared/components';
import { MessageSquarePlus } from 'lucide-react';
import { Button } from '@canopy/ui-shared/components';
import type { CSSProperties, JSX, KeyboardEvent } from 'react';

/** Submit on Enter (Shift+Enter inserts a newline; ignores IME composition). */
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
  onOpenComposer: () => void;
  onChangeBody: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

/**
 * Floating affordance shown over a live plan-text selection (CAN-393): a
 * "Comment" button that expands into a composer to anchor a new comment thread
 * to the highlighted passage — the web analogue of the desktop highlight flow.
 *
 * PORTALED to `<body>`, like `Sheet` and `DialogModal`. `top`/`left` come from
 * `range.getBoundingClientRect()`, so they are VIEWPORT coordinates, and
 * `position: fixed` only resolves against the viewport while no ancestor
 * establishes a containing block for it. `AppSidebarShell` wraps every
 * protected route — including this one — in a content region carrying
 * `[container-type:size]` for its `100cqh` consumers, which computes to
 * `contain: size layout style`; layout containment does exactly that. Rendered
 * in place, the chip would sit offset right by the rail width and down by the
 * trial banner, nowhere near the text the reader highlighted.
 */
export function SelectionCommentPopover({
  selection,
  composerOpen,
  body,
  pending,
  onOpenComposer,
  onChangeBody,
  onSubmit,
  onCancel,
}: SelectionCommentPopoverProps): JSX.Element {
  const style: CSSProperties = {
    position: 'fixed',
    top: selection.top,
    left: selection.left,
    transform: 'translate(-50%, calc(-100% - 8px))',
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
          // Keep the highlight from collapsing before the click registers.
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
