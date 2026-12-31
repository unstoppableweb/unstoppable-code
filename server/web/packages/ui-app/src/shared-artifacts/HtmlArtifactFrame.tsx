'use client';

import { useMemo, type JSX } from 'react';
import {
  AgentVisualFrame,
  useAgentVisualHostTheme,
} from '@canopy/ui-shared/components';
import {
  AGENT_VISUAL_LOAD_MAX_CHARS,
  buildAgentVisualSrcDoc,
  type AgentVisualNetworkAccess,
} from '@canopy/ui-shared/lib';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import type { SharedArtifactFrameHost } from './shared-artifacts-host';

export const SHARED_ARTIFACT_FRAME_TEST_IDS = {
  frame: 'shared-artifact-frame',
  interactButton: 'shared-artifact-frame-interact',
  expandButton: 'shared-artifact-frame-expand',
  saveButton: 'shared-artifact-frame-save',
  unavailableState: 'shared-artifact-frame-unavailable',
  errorState: 'shared-artifact-frame-error',
  retryButton: 'shared-artifact-frame-retry',
} as const;

export function fitsSharedArtifactFrame(
  markup: string,
  network: AgentVisualNetworkAccess,
): boolean {
  const built = buildAgentVisualSrcDoc(
    markup,
    { appearance: 'light', variables: {} },
    { network },
  );
  return built.length <= AGENT_VISUAL_LOAD_MAX_CHARS;
}

export function HtmlArtifactFrame({
  markup,
  title,
  frame,
  onNavigate,
  scrollTarget,
}: {
  readonly markup: string;
  readonly title: string;
  readonly frame: SharedArtifactFrameHost;
  readonly onNavigate?: (href: string) => boolean;
  readonly scrollTarget?: { readonly fragment: string; readonly key: number };
}): JSX.Element {
  const theme = useAgentVisualHostTheme();
  const fits = useMemo(
    () => fitsSharedArtifactFrame(markup, frame.network),
    [frame.network, markup],
  );
  if (!fits) {
    return (
      <p
        className="p-6 text-s fg-secondary"
        role="status"
        data-testid="shared-artifact-content-too-large-for-frame"
      >
        {SHARED_ARTIFACT_COPY.contentTooLargeForFrame}
      </p>
    );
  }
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <AgentVisualFrame
        document={markup}
        title={title}
        maxHeight={4096}
        theme={theme}
        onOpenLink={frame.openLink}
        variant="expanded"
        prioritized
        {...(frame.frameUrl === undefined ? {} : { frameUrl: frame.frameUrl })}
        network={frame.network}
        {...(onNavigate === undefined ? {} : { onNavigate })}
        {...(scrollTarget === undefined ? {} : { scrollTarget })}
        testIds={SHARED_ARTIFACT_FRAME_TEST_IDS}
      />
    </div>
  );
}

export function svgArtifactMarkup(svg: string): string {
  const body = svg
    .replace(/^\uFEFF/, '')
    .replace(/^\s*<\?xml[^>]*\?>/i, '')
    .replace(/^\s*<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/i, '');
  return `<style>html,body{margin:0;background:transparent}svg{display:block;width:100%;height:auto;max-width:100%}</style>${body}`;
}

export function SvgArtifactFrame({
  markup,
  ...props
}: {
  readonly markup: string;
  readonly title: string;
  readonly frame: SharedArtifactFrameHost;
}): JSX.Element {
  const wrapped = useMemo(() => svgArtifactMarkup(markup), [markup]);
  return <HtmlArtifactFrame {...props} markup={wrapped} />;
}
