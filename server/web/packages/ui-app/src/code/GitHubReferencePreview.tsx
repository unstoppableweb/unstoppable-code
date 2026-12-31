'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  LINEAR_PREVIEW_CACHE_LIMITS,
  githubOriginKey,
  githubPreviewKey,
  githubTitleSlot,
  useCapabilities,
  useLinearPreviewStore,
  type GitHubRepositoryName,
} from '@canopy/app-state';
import type {
  GitHubPreviewTarget,
  GitHubReferenceOrigin,
  ReferenceEnrichmentMode,
} from '@canopy/protocol/reference-previews';
import {
  TextLink,
  chatMessageLinkUrlProps,
  PREVIEW_CARD_SURFACE,
  HoverCard,
  usePrHoverCards,
  INLINE_CHIP_CLASS,
  INLINE_CHIP_GITHUB_ICON_CLASS,
  INLINE_CHIP_ICON_CLASS,
} from '@canopy/ui-shared/components';
import {
  GitHubReferencePreviewCard,
  gitHubItemStatus,
  type GitHubReferencePreviewCardLayout,
  type GitHubReferencePreviewCardView,
} from '@canopy/ui-shared/components/GitHubReferencePreviewCard';
import { GitHubIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useWatchWhileVisible } from './reference-preview-visibility';

const OPEN_DELAY_MS = 250;

export function useGitHubPreviewConnected(enabled = true): boolean | null {
  const supported = useCapabilities().referencePreviews === true;
  const connected = useLinearPreviewStore((state) =>
    supported && enabled ? state.githubConnected : null,
  );
  const ensure = useLinearPreviewStore((state) => state.ensureGitHubConnection);
  const epoch = useLinearPreviewStore((state) => state.githubEpoch);
  useEffect(() => {
    if (supported && enabled) ensure();
  }, [enabled, ensure, epoch, supported]);
  return connected;
}

export function useGitHubOriginRepository(
  origin: GitHubReferenceOrigin | null,
): GitHubRepositoryName | null | undefined {
  const supported = useCapabilities().referencePreviews === true;
  const projectId = origin?.kind === 'worktree' ? origin.projectId : null;
  const worktreeId = origin?.kind === 'worktree' ? origin.worktreeId : null;
  const key =
    supported && projectId !== null && worktreeId !== null
      ? githubOriginKey({ kind: 'worktree', projectId, worktreeId })
      : null;
  const repository = useLinearPreviewStore(
    (state): GitHubRepositoryName | null | undefined =>
      key === null ? null : state.githubOrigins[key],
  );
  const [resolvedKey, setResolvedKey] = useState<string | null>(null);
  useEffect(() => {
    if (key !== null && repository !== undefined) setResolvedKey(key);
  }, [key, repository]);
  const ensure = useLinearPreviewStore((state) => state.ensureGitHubOrigin);
  useEffect(() => {
    if (key !== null && projectId !== null && worktreeId !== null) {
      ensure({ kind: 'worktree', projectId, worktreeId });
    }
  }, [ensure, key, projectId, worktreeId]);
  return repository === undefined && resolvedKey === key ? null : repository;
}

function GitHubReferencePreviewContent({
  target,
  label,
  layout,
}: {
  target: GitHubPreviewTarget;
  label: string;
  layout: GitHubReferencePreviewCardLayout;
}): JSX.Element {
  const view = useLinearPreviewStore(
    (state) => state.githubViews[githubPreviewKey(target)],
  );
  const load = useLinearPreviewStore((state) => state.loadGitHub);
  const missing = view === undefined;
  const loadedRef = useRef(false);
  useEffect(() => {
    if (loadedRef.current && !missing) return;
    loadedRef.current = true;
    void load(target);
  }, [load, missing, target]);
  const cardView: GitHubReferencePreviewCardView =
    !view || view.status === 'loading'
      ? { status: 'loading' }
      : view.status === 'unavailable'
        ? view
        : {
            status: 'ready',
            preview: view.preview,
            checkedAt: view.checkedAt,
            stale:
              view.refreshing ||
              Date.now() - view.checkedAt > LINEAR_PREVIEW_CACHE_LIMITS.freshMs,
          };
  return (
    <GitHubReferencePreviewCard
      label={label}
      view={cardView}
      layout={layout}
      itemNumber={target.kind === 'item' ? target.number : undefined}
    />
  );
}

function GitHubReferenceLabel({
  target,
  label,
  expandTitle,
  bare,
  connected,
  children,
}: {
  target: GitHubPreviewTarget;
  label: string;
  expandTitle: boolean;
  bare: boolean;
  connected: boolean;
  children: ReactNode;
}): JSX.Element {
  const resolvable = useLinearPreviewStore((state) => {
    if (!expandTitle) return false;
    const view = state.githubViews[githubPreviewKey(target)];
    if (view?.status === 'ready') return true;
    const slot = githubTitleSlot(view);
    return slot.kind === 'title' || (slot.kind === 'pending' && connected);
  });
  return (
    <>
      <GitHubChipGlyph target={target} />
      {resolvable && !bare ? label : children}
    </>
  );
}

function GitHubChipGlyph({
  target,
}: {
  target: GitHubPreviewTarget;
}): JSX.Element {
  const preview = useLinearPreviewStore((state) => {
    const view = state.githubViews[githubPreviewKey(target)];
    return view?.status === 'ready' && view.preview.kind === 'item'
      ? view.preview
      : null;
  });
  const status = preview ? gitHubItemStatus(preview) : null;
  if (!status?.Icon) {
    return (
      <GitHubIcon
        aria-hidden="true"
        className={INLINE_CHIP_GITHUB_ICON_CLASS}
        exactSize
      />
    );
  }
  const { Icon } = status;
  return (
    <Icon
      aria-hidden="true"
      className={`${INLINE_CHIP_ICON_CLASS} ${status.ink}`}
      exactSize
      data-status={status.kind}
    />
  );
}

const GeneratedReferenceLink = forwardRef<
  HTMLSpanElement,
  ComponentPropsWithoutRef<'span'> & { target: GitHubPreviewTarget }
>(function GeneratedReferenceLink({ target, children, ...triggerProps }, ref) {
  const load = useLinearPreviewStore((state) => state.loadGitHub);
  const linkUrl = useLinearPreviewStore((state) => {
    const view = state.githubViews[githubPreviewKey(target)];
    return view?.status === 'ready' ? view.preview.url : null;
  });
  const openReference = (event: MouseEvent | KeyboardEvent): void => {
    const view = event.currentTarget.ownerDocument.defaultView ?? window;
    void load(target).then((preview) => {
      if (preview) view.open(preview.url, '_blank', 'noopener,noreferrer');
    });
  };
  return (
    <span
      {...triggerProps}
      ref={ref}
      role="link"
      tabIndex={0}
      data-testid="github-reference"
      className={`${INLINE_CHIP_CLASS} cursor-pointer`}
      onClick={openReference}
      onKeyDown={(event) => {
        if (event.key === 'Enter') openReference(event);
      }}
      {...chatMessageLinkUrlProps(linkUrl)}
    >
      {children}
    </span>
  );
});

export interface GitHubReferencePreviewProps {
  readonly target: GitHubPreviewTarget;
  readonly label: string;
  readonly href?: string;
  readonly mode?: ReferenceEnrichmentMode;
  readonly expandTitle?: boolean;
  readonly children: ReactNode;
}

export function GitHubReferencePreview({
  target,
  label,
  href,
  mode = 'replace',
  expandTitle = true,
  children,
}: GitHubReferencePreviewProps): JSX.Element {
  const supported = useCapabilities().referencePreviews === true;
  if (!supported || mode === 'off') {
    return href ? (
      <TextLink
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        variant="inline"
      >
        {children}
      </TextLink>
    ) : (
      <>{children}</>
    );
  }
  return (
    <SupportedGitHubReference
      target={target}
      label={label}
      href={href}
      mode={mode}
      expandTitle={expandTitle}
    >
      {children}
    </SupportedGitHubReference>
  );
}

function SupportedGitHubReference({
  target,
  label,
  href,
  mode = 'replace',
  expandTitle,
  children,
}: GitHubReferencePreviewProps & { expandTitle: boolean }): JSX.Element {
  const { owner, repository } = target;
  const number = target.kind === 'item' ? target.number : null;
  const stableTarget = useMemo<GitHubPreviewTarget>(
    () =>
      number === null
        ? { kind: 'repository', owner, repository }
        : { kind: 'item', owner, repository, number },
    [number, owner, repository],
  );
  const connected = useGitHubPreviewConnected() === true;
  const watchGitHub = useLinearPreviewStore((state) => state.watchGitHub);
  const epoch = useLinearPreviewStore((state) => state.githubEpoch);
  const triggerRef = useRef<HTMLElement | null>(null);
  const setTrigger = useCallback((element: HTMLElement | null): void => {
    triggerRef.current = element;
  }, []);
  useWatchWhileVisible(
    triggerRef,
    watchGitHub,
    stableTarget,
    epoch,
    connected && mode === 'replace',
  );
  const content =
    mode === 'hover' ? (
      <>
        <GitHubChipGlyph target={stableTarget} />
        {children}
      </>
    ) : (
      <GitHubReferenceLabel
        target={stableTarget}
        label={label}
        expandTitle={expandTitle}
        bare={href === undefined}
        connected={connected}
      >
        {children}
      </GitHubReferenceLabel>
    );
  const trigger = href ? (
    <TextLink
      ref={setTrigger}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="github-reference"
      variant="mention"
    >
      {content}
    </TextLink>
  ) : (
    <GeneratedReferenceLink ref={setTrigger} target={stableTarget}>
      {content}
    </GeneratedReferenceLink>
  );
  const prHoverCards = usePrHoverCards();
  return (
    <HoverCard
      deferUntilInteraction
      resetKey={`${epoch}:${githubPreviewKey(stableTarget)}`}
      content={
        <GitHubReferencePreviewContent
          target={stableTarget}
          label={label}
          layout={prHoverCards ? 'status' : 'classic'}
        />
      }
      openDelay={OPEN_DELAY_MS}
      focusOpenDelay={0}
      dismissOnEscape
      {...(prHoverCards ? PREVIEW_CARD_SURFACE : { surfacePadding: 'card' })}
      surfaceClassName={
        prHoverCards ? undefined : 'w-80 max-w-[calc(100vw-16px)]'
      }
      triggerWrapperClassName="inline!"
    >
      {trigger}
    </HoverCard>
  );
}
