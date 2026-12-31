'use client';

import { useProjectAppearance } from './project-badge-preference';
import { useCallback, useState, type JSX } from 'react';
import {
  WORKSPACE_GLYPH_RADIUS_CLASS,
  WorkspaceKindBadge,
  type WorkspaceKind,
} from './WorkspaceKindBadge';

export interface ProjectAvatarBadgeProps {
  readonly workspaceId?: string;
  kind: WorkspaceKind;
  temporary?: boolean;
  color?: string;
  fallbackColor?: string;
  size?: 'sm' | 'md';
  avatarUrl?: string | null;
  avatarLoaded?: boolean;
  onAvatarLoad?: (avatarUrl: string) => void;
  onAvatarError?: (avatarUrl: string) => void;
  testIdSuffix?: string;
}

export function ProjectAvatarBadge({
  workspaceId,
  kind,
  temporary,
  color,
  fallbackColor,
  size,
  avatarUrl,
  avatarLoaded = false,
  onAvatarLoad,
  onAvatarError,
  testIdSuffix = '',
}: ProjectAvatarBadgeProps): JSX.Element {
  const appearance = useProjectAppearance(temporary ? undefined : workspaceId);
  const url =
    !appearance?.glyph && kind === 'single-repo' && avatarUrl
      ? avatarUrl
      : null;
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showAvatar = url !== null && failedUrl !== url;
  const loaded = showAvatar && (avatarLoaded || loadedUrl === url);

  const adoptCompletedImage = useCallback(
    (image: HTMLImageElement | null): void => {
      if (url !== null && image?.complete && image.naturalWidth > 0) {
        setLoadedUrl(url);
      }
    },
    [url],
  );

  const badge = (
    <WorkspaceKindBadge
      testIdSuffix={testIdSuffix}
      kind={kind}
      temporary={temporary}
      color={color ?? appearance?.color ?? fallbackColor}
      glyph={appearance?.glyph}
      size={size}
      className={loaded ? 'invisible' : undefined}
    />
  );
  if (!showAvatar) return badge;

  return (
    <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center self-center">
      {badge}
      <img
        key={url}
        ref={adoptCompletedImage}
        src={url}
        alt=""
        aria-hidden="true"
        draggable={false}
        decoding="async"
        referrerPolicy="no-referrer"
        data-testid={`workspace-owner-avatar${testIdSuffix}`}
        className={`absolute inset-0 h-4 w-4 ${WORKSPACE_GLYPH_RADIUS_CLASS} object-cover outline-solid outline-[length:var(--border-hairline)] -outline-offset-[length:var(--border-hairline)] outline-line-base ${
          loaded ? '' : 'invisible'
        }`}
        onLoad={(): void => {
          setLoadedUrl(url);
          onAvatarLoad?.(url);
        }}
        onError={(): void => {
          setFailedUrl(url);
          onAvatarError?.(url);
        }}
      />
    </span>
  );
}
