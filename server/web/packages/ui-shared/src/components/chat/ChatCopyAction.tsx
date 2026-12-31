import { useCallback, type JSX, type MouseEvent } from 'react';
import { CheckIcon } from '../../icons/CheckIcon';
import { CopyIcon } from '../../icons/CopyIcon';
import { stripOpaqueAgentCitationMarkers } from '../../lib/agent-citations';
import { Button } from '../../primitives/Button';
import { CLEAN_ICON_BUTTON_VARIANT } from '../chat-look';
import {
  CopyStatusRegion,
  useAnnouncedCopy,
} from '../../primitives/copy-feedback';
import { Tooltip } from '../../primitives/Tooltip';

interface ChatCopyActionProps {
  text: string;
  label?: string;
  dataTestId?: string;
}

export function ChatCopyAction(props: ChatCopyActionProps): JSX.Element {
  return <ChatCopyActionControl key={props.text} {...props} />;
}

function ChatCopyActionControl({
  text,
  label = 'Copy',
  dataTestId,
}: ChatCopyActionProps): JSX.Element {
  const { copied, announcement, copy } = useAnnouncedCopy();
  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      void copy(
        stripOpaqueAgentCitationMarkers(text),
        event.currentTarget.ownerDocument,
      );
    },
    [copy, text],
  );
  const name = copied ? 'Copied' : label;
  return (
    <span className="relative inline-flex shrink-0">
      <Tooltip label={name}>
        <Button
          variant={CLEAN_ICON_BUTTON_VARIANT}
          size="sm"
          iconOnly
          onClick={handleClick}
          aria-label={name}
          data-testid={dataTestId}
          data-copied={copied ? '' : undefined}
        >
          {copied ? (
            <CheckIcon size="sm" aria-hidden="true" />
          ) : (
            <CopyIcon size="sm" aria-hidden="true" />
          )}
        </Button>
      </Tooltip>
      <CopyStatusRegion
        announcement={announcement}
        {...(dataTestId === undefined
          ? {}
          : { dataTestId: `${dataTestId}-status` })}
      />
    </span>
  );
}
