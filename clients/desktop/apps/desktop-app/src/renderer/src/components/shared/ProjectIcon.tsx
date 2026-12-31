import { useEffect, useState, type JSX } from 'react';
import {
  ProjectAvatarBadge,
  type WorkspaceKind,
} from '@canopy/ui-shared/components';
import {
  clearCachedProjectAvatar,
  getCachedProjectAvatarUrl,
  isProjectAvatarLoaded,
  markProjectAvatarLoaded,
  resolveProjectAvatarUrl,
} from './project-icon-avatar';
import { useRemoteImagesAllowed } from '@/lib/remote-image';

export interface ProjectIconProps {
  readonly workspaceId?: string;
  readonly kind: WorkspaceKind;
  readonly color?: string;
  readonly temporary?: boolean;
  readonly repoPath?: string;
  readonly size?: 'sm' | 'md';
  readonly testIdSuffix?: string;
}

export function DesktopProjectIdentity({
  workspaceId,
  kind,
  color,
  temporary,
  repoPath,
  size = 'md',
  testIdSuffix,
}: ProjectIconProps): JSX.Element {
  const remoteImages = useRemoteImagesAllowed();
  const initialAvatarUrl =
    remoteImages && kind === 'single-repo' && repoPath
      ? getCachedProjectAvatarUrl(repoPath)
      : null;
  const [avatarUrl, setAvatarUrl] = useState<string | null>(initialAvatarUrl);

  useEffect(() => {
    let active = true;

    if (!remoteImages || kind !== 'single-repo' || !repoPath) {
      setAvatarUrl(null);
      return (): void => {
        active = false;
      };
    }

    setAvatarUrl(getCachedProjectAvatarUrl(repoPath));

    void resolveProjectAvatarUrl(repoPath).then((url) => {
      if (active) {
        setAvatarUrl(url);
      }
    });

    return (): void => {
      active = false;
    };
  }, [kind, remoteImages, repoPath]);

  return (
    <ProjectAvatarBadge
      workspaceId={workspaceId}
      testIdSuffix={testIdSuffix}
      kind={kind}
      color={color}
      temporary={temporary}
      size={size}
      avatarUrl={avatarUrl}
      avatarLoaded={avatarUrl !== null && isProjectAvatarLoaded(avatarUrl)}
      onAvatarLoad={markProjectAvatarLoaded}
      onAvatarError={(failedUrl): void => {
        if (repoPath) {
          clearCachedProjectAvatar(repoPath, failedUrl);
        }
        setAvatarUrl(null);
      }}
    />
  );
}

export { DesktopProjectIdentity as ProjectIcon };
