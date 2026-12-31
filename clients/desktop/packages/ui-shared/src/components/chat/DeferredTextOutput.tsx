import { ToolCallBox, useToolCallBoxLabel } from './ToolCallBox';
import { memo, useEffect, useRef, type JSX } from 'react';
import { Button } from '../../primitives/Button';
import { Notice, NoticeButton } from '../../primitives/Notice';
import { CopyDetailsButton } from '../../primitives/CopyDetailsButton';
import { Stack } from '../../primitives/Stack';
import { TRY_AGAIN_LABEL } from '../../primitives/useRetry';

interface DeferredTextOutputProps {
  preview: string;
  text?: string;
  loading: boolean;
  error?: string;
  /** The raw failure behind `error`, offered through Copy details. */
  details?: string;
  opened: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  onOpen: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onRetry: () => void;
  onClose: () => void;
  /** Field-specific copy; tool output keeps the defaults. */
  openLabel?: string;
  loadingLabel?: string;
}

/**
 * A long output's box with its paging buttons under it. Host-owned reads keep
 * this shared viewer independent of disk/network APIs. It draws the step's
 * output box, so it sits in an opened step's body like any other output.
 */
export const DeferredTextOutput = memo(function DeferredTextOutput({
  preview,
  text,
  loading,
  error,
  details,
  opened,
  hasPrevious,
  hasNext,
  onOpen,
  onPrevious,
  onNext,
  onRetry,
  onClose,
  openLabel = 'View full output',
  loadingLabel = 'Loading output…',
}: DeferredTextOutputProps): JSX.Element {
  // Opening, closing and reaching the last page swap or disable the pressed
  // button, which drops keyboard focus to the page. After a press here, put
  // focus back on the controls, unless the user has moved it elsewhere.
  const controlsRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (!restoreFocus.current || loading) return;
    restoreFocus.current = false;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    controlsRef.current
      ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
      ?.focus({ preventScroll: true });
  }, [opened, loading, hasPrevious, hasNext]);
  // An opened step that shows its input too names this box "Output".
  const label = useToolCallBoxLabel();
  const showBox = opened || preview.length > 0;
  return (
    <Stack gap="tight" data-testid="chat-deferred-output">
      {/* A host that already shows the bounded output passes an empty
          preview; only the controls render until the full output opens. */}
      {showBox ? (
        <ToolCallBox label={label} dataTestId="chat-tool-output-text">
          {opened ? text : preview}
        </ToolCallBox>
      ) : label === undefined ? null : (
        <p className="text-xs fg-tertiary">{label}</p>
      )}
      <div
        ref={controlsRef}
        className="flex items-center gap-1"
        data-testid="chat-deferred-output-controls"
        onClickCapture={(): void => {
          restoreFocus.current = true;
        }}
      >
        {!opened ? (
          <Button
            variant="ghost"
            size="compact"
            data-testid="chat-tool-output-open"
            onClick={onOpen}
          >
            {openLabel}
          </Button>
        ) : (
          <>
            <Button
              variant="ghost"
              size="compact"
              data-testid="chat-tool-output-previous"
              // aria-disabled while a page loads keeps focus on the pressed button.
              disabled={!hasPrevious}
              aria-disabled={loading || undefined}
              onClick={onPrevious}
            >
              Previous
            </Button>
            <Button
              variant="ghost"
              size="compact"
              data-testid="chat-tool-output-next"
              // aria-disabled while a page loads keeps focus on the pressed button.
              disabled={!hasNext}
              aria-disabled={loading || undefined}
              onClick={onNext}
            >
              Next
            </Button>
            <Button
              variant="ghost"
              size="compact"
              data-testid="chat-tool-output-close"
              onClick={onClose}
            >
              Show preview
            </Button>
          </>
        )}
        {loading && (
          // Said in words, as a running step is, with no spinner.
          <span
            className="px-3 text-xs fg-tertiary"
            role="status"
            data-testid="chat-output-loading"
          >
            {loadingLabel}
          </span>
        )}
      </div>
      {error && (
        <Notice
          errorSource="deferred-text-output"
          intent="destructive"
          liveRegionScope="content"
          actions={
            <>
              {details === undefined ? null : (
                <CopyDetailsButton details={details} />
              )}
              <NoticeButton
                data-testid="chat-tool-output-retry"
                onClick={onRetry}
              >
                {TRY_AGAIN_LABEL}
              </NoticeButton>
            </>
          }
        >
          {error}
        </Notice>
      )}
    </Stack>
  );
});
