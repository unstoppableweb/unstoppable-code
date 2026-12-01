'use client';

import { useCallback, useEffect, useState, type JSX } from 'react';
import {
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  findSharedArtifactSitePage,
  resolveSharedArtifactSiteNavigation,
  type SharedArtifactSiteBundleParseResult,
} from '@canopy/protocol/shared-artifacts';
import { HtmlArtifactFrame } from './HtmlArtifactFrame';
import { SiteArtifactPageNotFound } from './SiteArtifactPageNotFound';
import type {
  SharedArtifactFrameHost,
  SharedArtifactSiteLocation,
  SharedArtifactSitePageHost,
} from './shared-artifacts-host';

const ENTRY: SharedArtifactSiteLocation = { path: null, fragment: null };

/** What the frame scrolls to; `key` only grows, so each request is new. */
interface ScrollRequest {
  readonly fragment: string | null;
  readonly key: number;
}

/**
 * A site artifact (CAN-8079): the bundle the viewer parsed once per fetched
 * revision, one page at a time in the same sandboxed frame as an HTML
 * artifact. Every navigation decision comes from
 * `resolveSharedArtifactSiteNavigation`; this only acts on its answer. The
 * current page comes from the viewer's `sitePage`: the host's port when it
 * has one (the web keeps it in history), the viewer's own state otherwise,
 * which the header's page switcher moves too (CAN-8229).
 */
export function SiteArtifact({
  parsed,
  title,
  frame,
  sitePage,
  onFailure,
}: {
  readonly parsed: SharedArtifactSiteBundleParseResult;
  readonly title: string;
  readonly frame: SharedArtifactFrameHost;
  readonly sitePage: SharedArtifactSitePageHost;
  /** A bundle that doesn't parse: the content-failed state. */
  readonly onFailure: () => void;
}): JSX.Element | null {
  useEffect(() => {
    if (!parsed.ok) onFailure();
  }, [onFailure, parsed]);

  const location: SharedArtifactSiteLocation = sitePage;
  const navigate = sitePage.navigate;

  // A new location (a click, back or forward, a deep link) scrolls to its
  // fragment once the page is ready; a link to the page already shown asks
  // for a scroll with a new key and no new location.
  const [scroll, setScroll] = useState<ScrollRequest>({
    fragment: location.fragment,
    key: 0,
  });
  const [seen, setSeen] = useState<SharedArtifactSiteLocation>(location);
  if (seen.path !== location.path || seen.fragment !== location.fragment) {
    setSeen({ path: location.path, fragment: location.fragment });
    setScroll({ fragment: location.fragment, key: scroll.key + 1 });
  }

  const bundle = parsed.ok ? parsed.bundle : null;
  const page =
    bundle === null
      ? null
      : findSharedArtifactSitePage(
          bundle,
          location.path ?? SHARED_ARTIFACT_SITE_ENTRY_PATH,
        );

  // True when the link replaces the shown page, so the frame refocuses it.
  const onNavigate = useCallback(
    (href: string): boolean => {
      if (bundle === null || page === null) return false;
      const result = resolveSharedArtifactSiteNavigation(
        bundle,
        page.path,
        href,
      );
      switch (result.kind) {
        case 'page':
          navigate({
            path:
              result.path === SHARED_ARTIFACT_SITE_ENTRY_PATH
                ? null
                : result.path,
            fragment: result.fragment,
          });
          return true;
        case 'samePage':
          // An empty fragment scrolls to the top, as following the link would.
          setScroll((current) => ({
            fragment: result.fragment ?? '',
            key: current.key + 1,
          }));
          return false;
        case 'missing':
          navigate({ path: result.path, fragment: null });
          return true;
        case 'ignored':
          return false;
      }
    },
    [bundle, navigate, page],
  );

  if (bundle === null) return null;
  if (page === null)
    return (
      <SiteArtifactPageNotFound onOpenEntry={(): void => navigate(ENTRY)} />
    );
  return (
    <HtmlArtifactFrame
      markup={page.html}
      title={title}
      frame={frame}
      onNavigate={onNavigate}
      {...(scroll.fragment === null
        ? {}
        : { scrollTarget: { fragment: scroll.fragment, key: scroll.key } })}
    />
  );
}
