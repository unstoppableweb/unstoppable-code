import { ControlButton } from '@canopy/ui-shared/components';
import type { JSX, ReactNode } from 'react';
import { ComposerAttachmentSurface } from '@canopy/ui-shared/components';
import { CloseIcon } from '@canopy/ui-shared/icons/AppIcons';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';

export function AttachmentTileRemoveButton({
  label,
  onRemove,
  testId,
}: {
  readonly label: string;
  readonly onRemove: () => void;
  readonly testId?: string;
}): JSX.Element {
  return (
    <ControlButton
      type="button"
      onClick={onRemove}
      data-testid={testId}
      aria-label={`Remove ${label}`}
      presentation="attachment-remove"
    >
      <CloseIcon size="sm" />
    </ControlButton>
  );
}

export function AttachmentCardTile({
  kind,
  preview,
  icon,
  name,
  badge,
}: {
  readonly kind: 'file' | 'selection';
  readonly preview: ReactNode;
  readonly icon: ReactNode;
  readonly name: string;
  readonly badge?: ReactNode;
}): JSX.Element {
  return (
    <ComposerAttachmentSurface kind={kind}>
      <span className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
        {preview}
      </span>
      <span className="flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-xs fg-primary">
        {icon}
        <span className="min-w-0 truncate">{name}</span>
        {badge}
      </span>
    </ComposerAttachmentSurface>
  );
}

export function AttachmentTextPreview({
  text,
}: {
  readonly text: string;
}): JSX.Element {
  return (
    <span
      className={`${POSTHOG_REPLAY_BLOCK_CLASS} block h-full w-full overflow-hidden whitespace-pre-wrap break-all px-2.5 pt-2 font-mono text-3xs leading-snug fg-tertiary`}
    >
      {text}
    </span>
  );
}
