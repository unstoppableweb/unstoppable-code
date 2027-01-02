import { BrowserWindow, type WebContents, type WebFrameMain } from 'electron';
import {
  isOutboundMessageBlocked,
  sendToWebContents,
  retryRendererDelivery,
} from './web-contents-send';

type SendableWebFrameMain = Pick<WebFrameMain, 'detached' | 'isDestroyed'>;

interface SendableWebContents extends Pick<
  WebContents,
  'isCrashed' | 'isDestroyed' | 'send'
> {
  mainFrame: SendableWebFrameMain;
}

export interface SendableBrowserWindow {
  isDestroyed(): boolean;
  webContents: SendableWebContents;
}

export type WindowSendFailureReason =
  | 'no_window'
  | 'window_destroyed'
  | 'webcontents_destroyed'
  | 'webcontents_crashed'
  | 'frame_destroyed'
  | 'frame_detached'
  | 'render_frame_disposed';

export type WindowSendResult =
  | { delivered: true }
  | { delivered: false; reason: WindowSendFailureReason };

function isRendererUnavailableError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes('Render frame was disposed')
  );
}

function getSendFailureReason(
  window: SendableBrowserWindow | null,
): WindowSendFailureReason | null {
  if (!window) {
    return 'no_window';
  }

  if (window.isDestroyed()) {
    return 'window_destroyed';
  }

  const { webContents } = window;
  if (webContents.isDestroyed()) {
    return 'webcontents_destroyed';
  }
  if (webContents.isCrashed()) {
    return 'webcontents_crashed';
  }

  const { mainFrame } = webContents;
  if (mainFrame.isDestroyed()) {
    return 'frame_destroyed';
  }
  if (mainFrame.detached) {
    return 'frame_detached';
  }

  return null;
}

type MissingWindowSendObserver = (
  channel: string,
  args: readonly unknown[],
) => void;

const missingWindowSendObservers: MissingWindowSendObserver[] = [];

export function observeMissingWindowSends(
  observer: MissingWindowSendObserver,
): () => void {
  missingWindowSendObservers.push(observer);
  return (): void => {
    const index = missingWindowSendObservers.indexOf(observer);
    if (index >= 0) missingWindowSendObservers.splice(index, 1);
  };
}

function notifyMissingWindowSend(
  channel: string,
  args: readonly unknown[],
): void {
  for (const observer of missingWindowSendObservers.slice()) {
    try {
      observer(channel, args);
    } catch {}
  }
}

export function sendToWindowDetailed(
  window: SendableBrowserWindow | null,
  channel: string,
  ...args: unknown[]
): WindowSendResult {
  return deliverToWindow(window, channel, args, false);
}

export function retryWindowDelivery(
  window: SendableBrowserWindow,
  channel: string,
  ...args: unknown[]
): boolean {
  return deliverToWindow(window, channel, args, true).delivered;
}

function deliverToWindow(
  window: SendableBrowserWindow | null,
  channel: string,
  args: unknown[],
  retry: boolean,
): WindowSendResult {
  const failureReason = getSendFailureReason(window);
  if (failureReason) {
    if (
      !retry &&
      (failureReason === 'no_window' || failureReason === 'window_destroyed') &&
      !isOutboundMessageBlocked(channel, args)
    ) {
      notifyMissingWindowSend(channel, args);
    }
    return { delivered: false, reason: failureReason };
  }

  if (window === null) {
    throw new Error(
      'Expected a non-null window after sendability checks succeeded',
    );
  }

  try {
    const send = retry ? retryRendererDelivery : sendToWebContents;
    send(window.webContents, channel, ...args);
    return { delivered: true };
  } catch (error) {
    if (isRendererUnavailableError(error)) {
      return { delivered: false, reason: 'render_frame_disposed' };
    }
    throw error;
  }
}

export function sendToWindow(
  window: SendableBrowserWindow | null,
  channel: string,
  ...args: unknown[]
): boolean {
  return sendToWindowDetailed(window, channel, ...args).delivered;
}

export function sendToAllWindows(channel: string, ...args: unknown[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    sendToWindow(window, channel, ...args);
  }
}
