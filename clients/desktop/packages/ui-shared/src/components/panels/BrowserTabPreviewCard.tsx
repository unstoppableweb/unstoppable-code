import { useState, type JSX, type ReactNode } from 'react';
import { GlobeIcon } from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';

export interface BrowserTabPreviewCardProps {
  title: string;
  url: string;
  previewSrc: string | null;
  fallbackIcon?: ReactNode;
}

export function browserTabPreviewLocation(url: string): string {
  const match = /^https?:\/\/(.+)$/.exec(url);
  if (!match) return url;
  const rest = match[1];
  return rest.endsWith('/') && rest.indexOf('/') === rest.length - 1
    ? rest.slice(0, -1)
    : rest;
}

export function BrowserTabPreviewCard({
  title,
  url,
  previewSrc,
  fallbackIcon,
}: BrowserTabPreviewCardProps): JSX.Element {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = previewSrc !== null && previewSrc !== failedSrc;
  return (
    <div
      className="-mx-1 flex flex-col gap-2.5 pt-2 text-xs"
      data-testid="browser-tab-preview"
    >
      <div className="flex min-w-0 flex-col gap-0.5 px-2">
        <span
          className={`truncate fg-primary ${REPLAY_BLOCK_CLASS}`}
          data-testid="browser-tab-preview-title"
        >
          {title}
        </span>
        {url.length > 0 ? (
          <span
            className={`truncate fg-tertiary ${REPLAY_BLOCK_CLASS}`}
            data-testid="browser-tab-preview-url"
          >
            {browserTabPreviewLocation(url)}
          </span>
        ) : null}
      </div>
      <div
        className={`aspect-video overflow-hidden rounded-md bg-secondary ${REPLAY_BLOCK_CLASS}`}
        data-testid="browser-tab-preview-frame"
      >
        {showImage ? (
          <img
            src={previewSrc}
            alt=""
            draggable={false}
            className="block size-full object-cover object-top"
            data-testid="browser-tab-preview-image"
            onError={(): void => setFailedSrc(previewSrc)}
          />
        ) : (
          <div
            className="flex size-full items-center justify-center fg-quaternary"
            data-testid="browser-tab-preview-placeholder"
          >
            {fallbackIcon ?? <GlobeIcon size={20} aria-hidden />}
          </div>
        )}
      </div>
    </div>
  );
}
