import { CodeBlock } from '../../primitives/CodeBlock';
import type { JSX, RefObject } from 'react';
import type { ApprovalFileChange } from '@canopy/protocol/approvals';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { DialogModal } from '../../primitives/DialogModal';
import { ApprovalFileChangePreview } from './ApprovalFileChangePreview';

export type ApprovalContentModalContent =
  | { kind: 'text'; text: string }
  | { kind: 'change'; change: ApprovalFileChange };

export interface ApprovalContentModalProps {
  title: string;
  subtitle?: string;
  content: ApprovalContentModalContent;
  onClose: () => void;
  restoreFocusRef?: RefObject<HTMLElement | null>;
}

export function ApprovalContentModal({
  title,
  subtitle,
  content,
  onClose,
  restoreFocusRef,
}: ApprovalContentModalProps): JSX.Element {
  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title={title}
      subtitle={
        subtitle === undefined ? undefined : (
          <span
            data-testid="tool-approval-content-modal-subtitle"
            className={`${REPLAY_BLOCK_CLASS} break-all`}
          >
            {subtitle}
          </span>
        )
      }
      titleId="tool-approval-content-modal-title"
      maxWidth="3xl"
      dataTestId="tool-approval-content-modal"
      trapFocus
      restoreFocusRef={restoreFocusRef}
    >
      {content.kind === 'text' ? (
        <div className="px-6 pb-6 pt-4">
          <CodeBlock
            data-testid="tool-approval-content-modal-body"
            variant="approval-document"
            size="xs"
            wrap="all"
            tone="muted-primary"
            replay="block"
            overflow="visible"
            selectable
          >
            {content.text}
          </CodeBlock>
        </div>
      ) : (
        <div
          data-testid="tool-approval-content-modal-body"
          className={`${REPLAY_BLOCK_CLASS} select-text px-6 pb-6 pt-4`}
        >
          <ApprovalFileChangePreview change={content.change} mode="expanded" />
        </div>
      )}
    </DialogModal>
  );
}
