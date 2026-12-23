import { useId, type JSX, type MouseEventHandler, type ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { ListRow, ListRowStatic } from '../primitives/ListRow';

export interface AttachmentItemRowContentProps {
  readonly filename: string;
  readonly icon: ReactNode;
  readonly metadata?: ReactNode;
  /**
   * The row's controls. Session replay records attributes, so a control names
   * the file through `aria-describedby` on the id passed here, never by
   * putting the filename in its label.
   */
  readonly actions?: ReactNode | ((nameId: string) => ReactNode);
  readonly contentTestId?: string;
  /**
   * Opens the file: the whole row becomes one button. Its label
   * is generic (`openLabel`) and it names the file through the row's blocked
   * name, as the actions do.
   */
  readonly onOpen?: () => void;
  readonly openLabel?: string;
}

export interface AttachmentItemRowProps extends AttachmentItemRowContentProps {
  readonly as?: 'div' | 'li';
  readonly testId: string;
  readonly attachmentId?: string;
  readonly state?: 'ready';
  /** Keep the actions up: the delete confirmation that replaced them. */
  readonly actionsPinned?: boolean;
  readonly onMouseEnter?: MouseEventHandler<HTMLElement>;
  readonly onMouseLeave?: MouseEventHandler<HTMLElement>;
}

/** One attachment on both hosts: the whole row opens it; actions stay the host's. */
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
      // `relative` keeps it above the row's press area, so hovering a cut
      // name still shows all of it.
      className={`${REPLAY_BLOCK_CLASS} relative text-xs font-medium`}
      // Safe in replay: the block class drops the element's attributes.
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
