'use client';

import { useRef, useState, type JSX, type ReactNode } from 'react';
import type {
  LiveArtifact,
  SharedArtifact,
} from '@canopy/protocol/canopy-core';
import {
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  type SharedArtifactSitePage,
} from '@canopy/protocol/shared-artifacts';
import {
  Button,
  DetailMoreMenu,
  Menu,
  MENU_GAP,
  MenuItem,
  MenuItemIcon,
  TextLink,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import { CheckIcon, ChevronDownIcon } from '@canopy/ui-shared/icons/AppIcons';
import { brandLogoWrapperProps } from '@canopy/ui-shared/lib';
import { DisplayAvatar, Divider, Heading } from '@canopy/ui-shared/primitives';
import { formatArtifactRelativeTime } from './artifacts-gallery-model';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import type {
  SharedArtifactChromeHost,
  SharedArtifactSitePageHost,
  SharedArtifactViewer,
} from './shared-artifacts-host';

export function sharedArtifactByline(
  artifact:
    | Pick<SharedArtifact, 'createdBy' | 'latestRevision'>
    | Pick<LiveArtifact, 'createdBy'>,
  viewer: SharedArtifactViewer,
  now: number,
): string | null {
  const { createdBy } = artifact;
  const latestRevision =
    'latestRevision' in artifact ? artifact.latestRevision : undefined;
  const name = createdBy.name?.trim() ?? '';
  const author =
    createdBy.userId !== null && createdBy.userId === viewer.userId
      ? SHARED_ARTIFACT_COPY.bylineYou
      : name === ''
        ? null
        : SHARED_ARTIFACT_COPY.bylineBy(name);
  if (latestRevision?.republish === undefined) return author;
  const when = formatArtifactRelativeTime(latestRevision.createdAt, now);
  return author === null
    ? SHARED_ARTIFACT_COPY.bylineUpdatedAutomaticallyAlone(when)
    : `${author} · ${SHARED_ARTIFACT_COPY.bylineUpdatedAutomatically(when)}`;
}

function HomeLink({
  chrome,
}: {
  readonly chrome: SharedArtifactChromeHost;
}): JSX.Element {
  return (
    <Button
      href={chrome.homeHref}
      variant="ghost"
      size="compact"
      iconOnly
      aria-label={SHARED_ARTIFACT_COPY.homeLabel(chrome.brandName)}
      data-testid="shared-artifact-home"
    >
      <span
        {...brandLogoWrapperProps({
          svgContent: chrome.brandLogoSvg,
          displayName: chrome.brandName,
          defaultSize: 16,
          'aria-hidden': true,
        })}
      />
    </Button>
  );
}

function ViewerAvatar({
  viewer,
}: {
  readonly viewer: SharedArtifactViewer;
}): JSX.Element | null {
  const name = viewer.name?.trim() ?? '';
  if (!viewer.signedIn || name === '') return null;
  return (
    <DisplayAvatar
      name={name}
      image={viewer.image ?? null}
      size="md"
      alt={SHARED_ARTIFACT_COPY.signedInAs(name)}
      className="hidden shrink-0 sm:inline-flex"
      testId="shared-artifact-viewer-avatar"
    />
  );
}

export function SharedArtifactViewerBar({
  chrome,
  viewer,
  children,
  actions,
}: {
  readonly chrome: SharedArtifactChromeHost | undefined;
  readonly viewer: SharedArtifactViewer;
  readonly children?: ReactNode;
  readonly actions?: ReactNode;
}): JSX.Element {
  return (
    <>
      <header
        className="flex h-11 shrink-0 items-center gap-2 px-3"
        data-testid="shared-artifact-header"
      >
        {chrome !== undefined && <HomeLink chrome={chrome} />}
        <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
        <div className="flex shrink-0 items-center gap-2">
          <ViewerAvatar viewer={viewer} />
          {actions}
        </div>
      </header>
      <Divider className="shrink-0" />
    </>
  );
}

export function SharedArtifactViewerTitle({
  title,
  pages,
  sitePage,
}: {
  readonly title: string;
  readonly pages: readonly SharedArtifactSitePage[] | null;
  readonly sitePage: SharedArtifactSitePageHost;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  if (pages === null || pages.length < 2)
    return (
      <Heading level={1} variant="title" truncate className="min-w-0">
        <span data-testid="shared-artifact-title">{title}</span>
      </Heading>
    );
  const current = sitePage.path ?? SHARED_ARTIFACT_SITE_ENTRY_PATH;
  return (
    <Heading level={1} variant="title" className="min-w-0 shrink">
      <span ref={anchorRef} className="inline-flex max-w-full">
        <Button
          type="button"
          variant="ghost"
          size="compact"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={(): void => setOpen((value) => !value)}
          data-testid="shared-artifact-page-switcher"
        >
          <span className="truncate" data-testid="shared-artifact-title">
            {title}
          </span>
          <ChevronDownIcon size="xs" aria-hidden />
        </Button>
      </span>
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-left"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={SHARED_ARTIFACT_COPY.pagesMenuLabel}
        data-testid="shared-artifact-page-switcher-menu"
        className="min-w-48 max-w-80"
      >
        {pages.map((page) => {
          const selected = page.path === current;
          return (
            <MenuItem
              key={page.path}
              role="menuitemradio"
              aria-checked={selected}
              data-testid={`shared-artifact-page-${page.path}`}
              onClick={(): void => {
                setOpen(false);
                if (!selected)
                  sitePage.navigate({
                    path:
                      page.path === SHARED_ARTIFACT_SITE_ENTRY_PATH
                        ? null
                        : page.path,
                    fragment: null,
                  });
              }}
            >
              <span className="min-w-0 flex-1 truncate">{page.path}</span>
              <MenuItemIcon>
                {selected && <CheckIcon size="sm" aria-hidden />}
              </MenuItemIcon>
            </MenuItem>
          );
        })}
      </Menu>
    </Heading>
  );
}

export function SharedArtifactViewerByline({
  byline,
  outside,
}: {
  readonly byline: string | null;
  readonly outside: boolean;
}): JSX.Element | null {
  if (!outside && byline === null) return null;
  return (
    <p
      className="hidden min-w-0 truncate text-xs fg-tertiary sm:block"
      data-testid={
        outside ? 'shared-artifact-ugc-caption' : 'shared-artifact-byline'
      }
    >
      {outside ? SHARED_ARTIFACT_COPY.userGeneratedCaption : byline}
    </p>
  );
}

export function SharedArtifactViewerMoreMenu({
  title,
  items,
}: {
  readonly title: string;
  readonly items: readonly DetailMoreMenuItem[];
}): JSX.Element | null {
  return (
    <DetailMoreMenu
      name={title}
      items={items}
      variant="ghost"
      placement="bottom-right"
      triggerTestId="shared-artifact-more"
      menuTestId="shared-artifact-more-menu"
    />
  );
}

export function SharedArtifactViewerFooter({
  chrome,
  outside,
  signedIn,
}: {
  readonly chrome: SharedArtifactChromeHost | undefined;
  readonly outside: boolean;
  readonly signedIn: boolean;
}): JSX.Element | null {
  const madeWith = !signedIn && chrome !== undefined ? chrome : null;
  if (!outside && madeWith === null) return null;
  return (
    <footer
      className={`flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 px-3 py-2 ${madeWith === null ? 'sm:hidden' : ''}`}
      data-testid="shared-artifact-footer"
    >
      {outside && (
        <p
          className="text-xs fg-tertiary sm:hidden"
          data-testid="shared-artifact-ugc-caption-narrow"
        >
          {SHARED_ARTIFACT_COPY.userGeneratedCaption}
        </p>
      )}
      {madeWith !== null && (
        <TextLink
          href={madeWith.homeHref}
          variant="quiet"
          size="xs"
          data-testid="shared-artifact-made-with"
        >
          {SHARED_ARTIFACT_COPY.madeWith(madeWith.brandName)}
        </TextLink>
      )}
    </footer>
  );
}
