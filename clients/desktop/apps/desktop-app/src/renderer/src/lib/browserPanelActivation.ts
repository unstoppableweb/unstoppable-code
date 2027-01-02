import { isInAppBrowserAvailable } from '@/lib/remote-control/in-app-browser-availability';

export type BrowserPanelPlacement = 'active-group' | 'content-panel';

export interface BrowserPanelActivationTarget {
  projectId: string;
  worktreeId: string;
  browserId: string;
  originChatTabId?: string;
  openerBrowserId?: string;
  focus?: boolean;
  placement?: BrowserPanelPlacement;
  queue?: boolean;
  preserveSelection?: boolean;
  complete: (activated: boolean) => void;
}

type Listener = (target: BrowserPanelActivationTarget) => void;

const listeners = new Set<Listener>();

export function requestBrowserPanel(
  projectId: string,
  worktreeId: string,
  browserId: string,
  originChatTabId?: string,
  options?: {
    focus?: boolean;
    placement?: BrowserPanelPlacement;
    queue?: boolean;
    preserveSelection?: boolean;
    openerBrowserId?: string;
  },
): Promise<boolean> {
  if (listeners.size === 0 || !isInAppBrowserAvailable()) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((complete) => {
    listeners.forEach((listener) => {
      listener({
        projectId,
        worktreeId,
        browserId,
        originChatTabId,
        ...(options?.focus === undefined ? {} : { focus: options.focus }),
        ...(options?.placement === undefined
          ? {}
          : { placement: options.placement }),
        ...(options?.queue === undefined ? {} : { queue: options.queue }),
        ...(options?.preserveSelection === undefined
          ? {}
          : { preserveSelection: options.preserveSelection }),
        ...(options?.openerBrowserId === undefined
          ? {}
          : { openerBrowserId: options.openerBrowserId }),
        complete,
      });
    });
  });
}

export function subscribeBrowserPanelActivation(
  listener: Listener,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
