import {
  MAIN_WINDOW_RENDERER_PAGE,
  appAdvisorDevServerUrl,
} from './renderer-pages';

export interface TrustedRendererPages {
  pages: string[];
  devUrl: string | undefined;
}

export interface MainWindowPermissionRequestInput {
  webContents: { isDestroyed(): boolean; getURL(): string };
  permission: string;
  details: {
    isMainFrame: boolean;
    requestingUrl: string;
    mediaTypes?: readonly ('video' | 'audio')[];
  };
}

export interface MainWindowPermissionPolicyDeps {
  getTrustedRendererPages: () => TrustedRendererPages;
  isPanelClipboardWriter: () => boolean;
  allowsRendererClipboardWrite: (
    sender: { isDestroyed(): boolean; getURL(): string },
    details: { isMainFrame: boolean; requestingUrl: string },
    trustedPageUrls: readonly string[],
    devServerUrl?: string,
    trustedPanelAuxiliary?: boolean,
  ) => boolean;
  isTrustedRendererPageRequest: (
    sender: { isDestroyed(): boolean; getURL(): string },
    details: { isMainFrame: boolean; requestingUrl: string },
    trustedPageUrls: readonly string[],
    devServerUrl?: string,
    trustedPanelAuxiliary?: boolean,
  ) => boolean;
  getHostOperatingSystem: () => NodeJS.Platform | null;
  isVoiceDictationPlatform: (platform: NodeJS.Platform) => boolean;
  isVoiceSystemAccessPlatform: (platform: NodeJS.Platform) => boolean;
  isMicrophoneAccessGranted: () => boolean;
}

/** The app's own renderer pages, which the permission checks below trust. */
export function buildTrustedRendererPages(
  basePageUrls: readonly string[],
  devUrl: string | undefined,
): TrustedRendererPages {
  const pages = [...basePageUrls];
  if (devUrl) {
    pages.push(new URL(MAIN_WINDOW_RENDERER_PAGE, devUrl).href);
    pages.push(appAdvisorDevServerUrl(devUrl));
  }
  return { pages, devUrl };
}

export function decideMainWindowPermissionRequest(
  input: MainWindowPermissionRequestInput,
  deps: MainWindowPermissionPolicyDeps,
): boolean {
  const { webContents, permission, details } = input;
  if (permission === 'clipboard-sanitized-write') {
    const { pages, devUrl } = deps.getTrustedRendererPages();
    return deps.allowsRendererClipboardWrite(
      webContents,
      details,
      pages,
      devUrl,
      deps.isPanelClipboardWriter(),
    );
  }
  // Voice dictation is the only renderer feature that requests media.
  // Grant microphone-only access, deny everything else (including video).
  if (permission !== 'media' || !('mediaTypes' in details)) {
    return false;
  }
  const hostOs = deps.getHostOperatingSystem();
  if (!hostOs || !deps.isVoiceDictationPlatform(hostOs)) {
    return false;
  }
  const mediaTypes = details.mediaTypes ?? [];
  const isAudioOnly =
    mediaTypes.length > 0 && mediaTypes.every((type) => type === 'audio');
  if (!isAudioOnly) {
    return false;
  }
  if (deps.isVoiceSystemAccessPlatform(hostOs)) {
    // macOS defers to its TCC decision.
    return deps.isMicrophoneAccessGranted();
  }
  // Linux has no system microphone permission (and no
  // getMediaAccessStatus), so the app is the only gate: allow audio-only
  // capture to the app's own renderer pages (the check the clipboard uses
  // too), and getUserMedia reports a missing or busy device.
  const { pages, devUrl } = deps.getTrustedRendererPages();
  return deps.isTrustedRendererPageRequest(webContents, details, pages, devUrl);
}
