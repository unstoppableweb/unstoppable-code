'use client';

import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { SharedArtifactContentState } from '@canopy/app-state/shared-artifacts';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { SharedArtifactSiteBundleParseResult } from '@canopy/protocol/shared-artifacts';
import {
  CenteredLoadingSpinner,
  OverlayScrollArea,
} from '@canopy/ui-shared/primitives';
import { ErrorBanner } from '@canopy/ui-shared/components';
import { ImageArtifact } from './ImageArtifact';
import { SiteArtifactPageNotFound } from './SiteArtifactPageNotFound';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import type {
  SharedArtifactSitePageHost,
  SharedArtifactsHost,
} from './shared-artifacts-host';

// Each renderer loads only for its kind, so the share page's first load
// stays small: the frame, markdown and PDF.js load on demand.
const HtmlArtifactFrame = lazy(() =>
  import('./HtmlArtifactFrame').then((module) => ({
    default: module.HtmlArtifactFrame,
  })),
);
const SvgArtifactFrame = lazy(() =>
  import('./HtmlArtifactFrame').then((module) => ({
    default: module.SvgArtifactFrame,
  })),
);
const MarkdownArtifact = lazy(() =>
  import('./MarkdownArtifact').then((module) => ({
    default: module.MarkdownArtifact,
  })),
);
const PdfArtifact = lazy(() =>
  import('./PdfArtifact').then((module) => ({ default: module.PdfArtifact })),
);
const SiteArtifact = lazy(() =>
  import('./SiteArtifact').then((module) => ({ default: module.SiteArtifact })),
);

function decodeText(bytes: Uint8Array): string {
  // Non-fatal: invalid bytes become replacement characters.
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function failureCopy(
  content: Extract<SharedArtifactContentState, { status: 'failed' }>,
): string {
  if (content.reason === 'tooLarge')
    return SHARED_ARTIFACT_COPY.contentTooLarge;
  if (content.reason === 'mismatch')
    return SHARED_ARTIFACT_COPY.contentMismatch;
  return SHARED_ARTIFACT_COPY.contentFailed;
}

function Loading(): JSX.Element {
  return (
    <div className="flex min-h-0 w-full flex-1">
      <CenteredLoadingSpinner spacing="section" />
    </div>
  );
}

/**
 * Content that flows (markdown, an image, a notice) scrolls inside the
 * viewer's content area; the framed kinds fill it and scroll themselves.
 */
function Scrolls({ children }: { readonly children: ReactNode }): JSX.Element {
  return (
    <OverlayScrollArea className="min-h-0 flex-1">{children}</OverlayScrollArea>
  );
}

/**
 * The content area: one renderer per kind, or content failed with retry.
 * The chrome around it stays in every case.
 */
export function SharedArtifactContent({
  artifact,
  content,
  host,
  site,
  sitePage,
  onRetry,
}: {
  readonly artifact: SharedArtifact;
  readonly content: SharedArtifactContentState;
  readonly host: SharedArtifactsHost;
  /** A site's parsed bundle (`useSharedArtifactSiteBundle`); null otherwise. */
  readonly site: SharedArtifactSiteBundleParseResult | null;
  /** The page shown: the host's port, or the viewer's own state. */
  readonly sitePage: SharedArtifactSitePageHost;
  readonly onRetry: () => void;
}): JSX.Element {
  const [renderFailed, setRenderFailed] = useState(false);
  const bytes = content.status === 'ready' ? content.bytes : null;
  useEffect(() => setRenderFailed(false), [bytes]);
  const text = useMemo(
    () =>
      bytes !== null &&
      (artifact.kind === 'html' ||
        artifact.kind === 'markdown' ||
        (content.status === 'ready' && content.mediaType === 'image/svg+xml'))
        ? decodeText(bytes)
        : null,
    [artifact.kind, bytes, content],
  );

  // A page address on an artifact that isn't a site (CAN-8079). The viewer
  // has access by now, so this tells nobody new anything.
  if (artifact.kind !== 'site' && sitePage.path !== null)
    return (
      <Scrolls>
        <SiteArtifactPageNotFound
          onOpenEntry={(): void =>
            sitePage.navigate({ path: null, fragment: null })
          }
        />
      </Scrolls>
    );
  if (content.status === 'idle' || content.status === 'loading')
    return <Loading />;
  if (content.status === 'failed' || renderFailed) {
    return (
      <Scrolls>
        <div className="p-6" data-testid="shared-artifact-content-failed">
          <ErrorBanner
            className=""
            errorSource="shared-artifact-content"
            blockMessageFromReplay={false}
            error={
              content.status === 'failed'
                ? failureCopy(content)
                : SHARED_ARTIFACT_COPY.contentFailed
            }
            {...(content.status === 'failed' && content.reason === 'tooLarge'
              ? {}
              : {
                  onRetry: (): void => {
                    setRenderFailed(false);
                    onRetry();
                  },
                })}
          />
        </div>
      </Scrolls>
    );
  }

  const fail = (): void => setRenderFailed(true);
  const body = ((): JSX.Element => {
    if (artifact.kind === 'html')
      return (
        <HtmlArtifactFrame
          markup={text ?? ''}
          title={artifact.title}
          frame={host.frame}
        />
      );
    if (artifact.kind === 'markdown')
      return (
        <Scrolls>
          <MarkdownArtifact
            text={text ?? ''}
            openLink={host.frame.openLink}
            {...(host.frame.network === 'web' &&
            host.frame.allowImage !== undefined
              ? { allowImage: host.frame.allowImage }
              : {})}
          />
        </Scrolls>
      );
    if (artifact.kind === 'site')
      return site === null ? (
        <Loading />
      ) : (
        <SiteArtifact
          parsed={site}
          title={artifact.title}
          frame={host.frame}
          sitePage={sitePage}
          onFailure={fail}
        />
      );
    if (artifact.kind === 'pdf')
      return (
        <PdfArtifact
          bytes={content.bytes}
          title={artifact.title}
          resolveAssets={host.resolvePdfAssets}
          onFailure={fail}
        />
      );
    if (content.mediaType === 'image/svg+xml')
      return (
        <SvgArtifactFrame
          markup={text ?? ''}
          title={artifact.title}
          frame={host.frame}
        />
      );
    return (
      <Scrolls>
        <ImageArtifact
          bytes={content.bytes}
          mediaType={content.mediaType}
          title={artifact.title}
          onFailure={fail}
        />
      </Scrolls>
    );
  })();
  return <Suspense fallback={<Loading />}>{body}</Suspense>;
}
