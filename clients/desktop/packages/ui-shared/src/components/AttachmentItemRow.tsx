import { useId, type JSX, type MouseEventHandler, type ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { ListRow, ListRowStatic } from '../primitives/ListRow';

export interface AttachmentItemRowContentProps {
  readonly filename: string;
  readonly icon: ReactNode;
  readonly metadata?: ReactNode;
  readonly actions?: ReactNode | ((nameId: string) => ReactNode);
  readonly contentTestId?: string;
  readonly onOpen?: () => void;
  readonly openLabel?: string;
}

export interface AttachmentItemRowProps extends AttachmentItemRowContentProps {
  readonly as?: 'div' | 'li';
  readonly testId: string;
  readonly attachmentId?: string;
  readonly state?: 'ready';
  readonly actionsPinned?: boolean;
  readonly onMouseEnter?: MouseEventHandler<HTMLElement>;
  readonly onMouseLeave?: MouseEventHandler<HTMLElement>;
}

export function AttachmentItemRow({
  as: Root = 'div',
  testId,
  attachmentId,
  state,
  actionsPinned = false,
  onMouseEnter,
  onMouseLeave,
  filename,
  icon,
  metadata,
  actions,
  contentTestId,
  onOpen,
  openLabel = 'Open file',
}: AttachmentItemRowProps): JSX.Element {
  const nameId = useId();
  const controls = typeof actions === 'function' ? actions(nameId) : actions;
  const slots = {
    icon,
    trailing:
      metadata === undefined ? undefined : (
        <span className="text-2xs fg-secondary">{metadata}</span>
      ),
    actions: controls,
    actionsReveal: !actionsPinned,
  };
  const name = (
    <span
      id={nameId}
      className={`${REPLAY_BLOCK_CLASS} relative text-xs font-medium`}
      title={filename}
    >
      {filename}
    </span>
  );
  return (
    <Root
      data-testid={testId}
      data-attachment-id={attachmentId}
      data-state={state}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {onOpen === undefined ? (
        <ListRowStatic {...slots} data-testid={contentTestId}>
          {name}
        </ListRowStatic>
      ) : (
        <ListRow
          {...slots}
          aria-label={openLabel}
          aria-describedby={nameId}
          onClick={onOpen}
          data-testid={contentTestId}
        >
          {name}
        </ListRow>
      )}
    </Root>
  );
}
