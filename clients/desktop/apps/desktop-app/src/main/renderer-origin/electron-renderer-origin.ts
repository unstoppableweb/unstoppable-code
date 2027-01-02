import { protocol, session, WebContentsView } from 'electron';
import { RENDERER_SCHEME } from '@canopy/desktop-shared/lib/renderer-scheme';
import { VISUAL_IMAGE_SCHEME_PRIVILEGES } from '../browser/visual-image-scheme';
import {
  handleLiveShareMediaRequest,
  LIVE_SHARE_MEDIA_SCHEME,
  LIVE_SHARE_MEDIA_SCHEME_PRIVILEGES,
} from '../live-share/media-source';
import {
  createOriginStorageBridge,
  type BridgeContents,
} from './origin-storage-bridge';
import type { OriginStorageBridge } from './renderer-origin-migration';
import { createRendererSchemeHandler } from './renderer-scheme-handler';

export function registerRendererSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    VISUAL_IMAGE_SCHEME_PRIVILEGES,
    LIVE_SHARE_MEDIA_SCHEME_PRIVILEGES,
    {
      scheme: RENDERER_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        codeCache: true,
      },
    },
  ]);
}

export function registerLiveShareMediaSchemeHandler(): void {
  protocol.handle(LIVE_SHARE_MEDIA_SCHEME, handleLiveShareMediaRequest);
}

export function registerElectronRendererSchemeHandler(options: {
  rootDir: string;
  onError: (error: unknown) => void;
}): void {
  const handle = createRendererSchemeHandler(options);
  protocol.handle(RENDERER_SCHEME, (request) => handle(request));
}

export function createElectronOriginStorageBridge(
  rendererDir: string,
): OriginStorageBridge {
  return createOriginStorageBridge({
    rendererDir,
    createContents: (): BridgeContents => {
      const view = new WebContentsView({
        webPreferences: {
          session: session.defaultSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          spellcheck: false,
          backgroundThrottling: false,
        },
      });
      return view.webContents;
    },
    flushStorage: () => {
      session.defaultSession.flushStorageData();
    },
  });
}
