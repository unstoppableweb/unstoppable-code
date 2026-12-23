'use client';

import { createContext, useContext, type ComponentType, type JSX } from 'react';
import { ProjectAvatarBadge } from './ProjectAvatarBadge';
import { FolderIcon, GitHubIcon } from '../icons/AppIcons';
import {
  DISPLAY_AVATAR_GLYPH_SIZE,
  DISPLAY_AVATAR_SIZE_PX,
  DisplayAvatar,
} from '../primitives/DisplayAvatar';

// Hosts with a remote-image policy supply their own resolver and fallback.
export interface RepositoryImageProps {
  readonly src: string;
  readonly children: (image: string | null) => JSX.Element;
}
export const RepositoryImageContext =
  createContext<ComponentType<RepositoryImageProps> | null>(null);

export function repositoryOwner(fullName: string): string {
  return /^([^/]+)\/[^/]+$/.exec(fullName)?.[1] ?? '';
}

export function ProjectBrowseAvatar({
  owner,
  name,
  github = false,
  size = 'lg',
}: {
  readonly owner?: string | undefined;
  readonly name: string;
  readonly github?: boolean;
  readonly size?: 'sm' | 'lg' | 'project';
}): JSX.Element {
  // Organization catalog owners can belong to other Git hosts. Only look up
  // public GitHub handles, and never send the repository name.
  const avatarSize = size === 'project' ? 'lg' : size;
  const image =
    github && owner && /^[a-z\d][a-z\d-]{0,38}$/i.test(owner)
      ? `https://github.com/${owner}.png?size=${String(DISPLAY_AVATAR_SIZE_PX[avatarSize] * 2)}`
      : null;
  const ResolveImage = useContext(RepositoryImageContext);
  const Icon = owner || github ? GitHubIcon : FolderIcon;
  const render = (src: string | null): JSX.Element =>
    size === 'project' ? (
      src ? (
        <ProjectAvatarBadge kind="single-repo" size="sm" avatarUrl={src} />
      ) : (
        <GitHubIcon size="lg" />
      )
    ) : (
      <DisplayAvatar
        name={owner ?? name}
        size={size}
        subject="group"
        replayBlocked
        image={src}
        glyph={<Icon size={DISPLAY_AVATAR_GLYPH_SIZE[size]} />}
      />
    );
  return ResolveImage && image ? (
    <ResolveImage src={image} key={image}>
      {render}
    </ResolveImage>
  ) : (
    render(image)
  );
}
