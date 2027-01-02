export interface SubframeNavigationDetails {
  url: string;
  isMainFrame: boolean;
  frame: { origin: string; url: string; detached: boolean } | null;
}

export function isAllowedMainWindowFrameNavigation(
  details: SubframeNavigationDetails,
  isAllowedRendererFrameUrl: (url: string) => boolean,
): boolean {
  if (details.isMainFrame) return true;
  const { frame } = details;
  if (!frame || frame.detached) return false;
  if (frame.origin === 'null' || frame.url === 'about:srcdoc')
    return details.url === 'about:srcdoc';
  return isAllowedRendererFrameUrl(details.url);
}
