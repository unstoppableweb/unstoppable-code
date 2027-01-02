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

interface ScrollRequest {
  readonly fragment: string | null;
  readonly key: number;
}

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
  readonly onFailure: () => void;
}): JSX.Element | null {
  useEffect(() => {
    if (!parsed.ok) onFailure();
  }, [onFailure, parsed]);

  const location: SharedArtifactSiteLocation = sitePage;
  const navigate = sitePage.navigate;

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
