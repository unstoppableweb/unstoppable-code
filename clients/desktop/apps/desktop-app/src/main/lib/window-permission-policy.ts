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
    return deps.isMicrophoneAccessGranted();
  }
  const { pages, devUrl } = deps.getTrustedRendererPages();
  return deps.isTrustedRendererPageRequest(webContents, details, pages, devUrl);
}
