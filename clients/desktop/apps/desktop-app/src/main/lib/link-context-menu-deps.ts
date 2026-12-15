import type { WebContents } from 'electron';
import {
  isLinkBrowserTargetAvailable,
  shouldOfferOpenInBrowser,
  type LinkContextMenuDeps,
} from './link-context-menu';
import type { IpcWindowLabel } from './web-contents-send';

export type { LinkContextMenuDeps };

export interface LinkContextMenuHostDeps<TContents = WebContents> {
  getMainWindowContents: () => TContents | null;
  isMainWindowRendererReady: () => boolean;
  ipcWindowLabel: (contents: TContents) => IpcWindowLabel;
  openLinkInBuiltInBrowser: (args: {
    url: string;
    sender: TContents | null;
  }) => Promise<boolean>;
  openExternalGuarded: (url: string) => Promise<void>;
}

/**
 * Link context menu actions for a page (CAN-2632). The window label is read
 * at right-click, after pull-outs registered theirs; "Open in browser" places
 * the tab through the main renderer, as left-click app links do.
 */
export function createLinkContextMenuDeps<TContents = WebContents>(
  contents: TContents,
  host: LinkContextMenuHostDeps<TContents>,
): LinkContextMenuDeps {
  return {
    canOpenInBrowser: () =>
      shouldOfferOpenInBrowser({
        label: host.ipcWindowLabel(contents),
        isMainWindow: contents === host.getMainWindowContents(),
        available: isLinkBrowserTargetAvailable(),
      }),
    openInBrowser: (url) =>
      host.openLinkInBuiltInBrowser({
        url,
        sender: host.isMainWindowRendererReady()
          ? host.getMainWindowContents()
          : null,
      }),
    openExternal: host.openExternalGuarded,
  };
}
