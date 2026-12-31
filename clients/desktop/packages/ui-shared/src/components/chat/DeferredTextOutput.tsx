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
  details?: string;
  opened: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  onOpen: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onRetry: () => void;
  onClose: () => void;
  openLabel?: string;
  loadingLabel?: string;
}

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
  const label = useToolCallBoxLabel();
  const showBox = opened || preview.length > 0;
  return (
    <Stack gap="tight" data-testid="chat-deferred-output">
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
