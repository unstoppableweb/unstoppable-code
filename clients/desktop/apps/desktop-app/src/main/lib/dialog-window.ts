import {
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type OpenDialogReturnValue,
  type WebContents,
} from 'electron';

export type RemoteOpenDialogProvider = (
  sender: WebContents,
  options: OpenDialogOptions,
) => Promise<OpenDialogReturnValue> | null;

let remoteOpenDialogProvider: RemoteOpenDialogProvider | null = null;

export function setRemoteOpenDialogProvider(
  provider: RemoteOpenDialogProvider | null,
): void {
  remoteOpenDialogProvider = provider;
}

export function showRemoteOpenDialogForEvent(
  event: Pick<IpcMainInvokeEvent, 'sender'> | undefined,
  options: OpenDialogOptions,
): Promise<OpenDialogReturnValue> | null {
  if (!event || !remoteOpenDialogProvider) return null;
  return remoteOpenDialogProvider(event.sender, options);
}

export function resolveDialogParentWindow(
  event: Pick<IpcMainInvokeEvent, 'sender'> | undefined,
): BrowserWindow | null {
  if (!event) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  return win && !win.isDestroyed() ? win : null;
}

export function showOpenDialogForEvent(
  event: Pick<IpcMainInvokeEvent, 'sender'> | undefined,
  options: OpenDialogOptions,
): Promise<OpenDialogReturnValue> {
  const remote = showRemoteOpenDialogForEvent(event, options);
  if (remote) return remote;
  const parent = resolveDialogParentWindow(event);
  return parent
    ? dialog.showOpenDialog(parent, options)
    : dialog.showOpenDialog(options);
}

export async function chooseFilesForEvent(
  event: Pick<IpcMainInvokeEvent, 'sender'> | undefined,
  title: string,
): Promise<string[]> {
  const result = await showOpenDialogForEvent(event, {
    title,
    properties: ['openFile', 'multiSelections'],
  });
  return result.canceled ? [] : result.filePaths;
}

export async function chooseDirectoryForEvent(
  event: Pick<IpcMainInvokeEvent, 'sender'> | undefined,
  title: string,
): Promise<string | null> {
  const result = await showOpenDialogForEvent(event, {
    title,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  return result.filePaths[0];
}
