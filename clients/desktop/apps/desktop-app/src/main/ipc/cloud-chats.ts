import { join } from 'node:path';
import { app, BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  IPC_CHANNELS,
  type CloudChatFileDownloadResult,
  type CloudChatFilesWakeResult,
  type CloudChatAttachmentUploadResult,
  type CloudChatsReconnectResult,
  type CloudWorkspaceFileUploadResult,
} from '@canopy/desktop-shared/types';
import { getFeatureFlagService } from '../feature-flags';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { resolveCanopyCloudCredentialContext } from '../canopy-cloud/client';
import type {
  WebCoreBindingOptions,
  WebCoreCredentials,
} from '../canopy-cloud/web-core-connection';
import { createWebCoreReconnect } from '../canopy-cloud/web-core-reconnect';
import {
  createCloudChatAttachmentUpload,
  createWebCoreAttachmentSender,
} from '../canopy-cloud/cloud-chat-attachments';
import {
  createCloudChatFileDownload,
  createWebCoreFileReader,
} from '../canopy-cloud/cloud-chat-file-download';
import {
  createCloudFilesWake,
  createWebCoreFilesWaker,
} from '../canopy-cloud/cloud-files-wake';
import {
  createCloudWorkspaceFileUpload,
  createWebCoreWorkspaceFileWriter,
} from '../canopy-cloud/cloud-workspace-files';
import type {
  RendererRelayEvent,
  RendererRelaySurfaceResolution,
} from '../canopy-runtime/renderer-relay/relay';
import { registerIpcHandler } from './register';

export function cloudChatsEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key,
  );
}

export async function signedInAccountId(): Promise<string | null> {
  const read = await readCanopyCloudAccountWithStatus();
  return (read.status === 'ok' ? read.entry?.account?.id : null) ?? null;
}

async function readWebCoreCredentials(): Promise<WebCoreCredentials> {
  const [context, accountId] = await Promise.all([
    resolveCanopyCloudCredentialContext(),
    signedInAccountId(),
  ]);
  if (accountId === null) throw new Error('No signed-in cloud account.');
  return { baseUrl: context.baseUrl, apiKey: context.apiKey, accountId };
}

export function desktopWebCoreBindingOptions(): WebCoreBindingOptions {
  return {
    isEnabled: cloudChatsEnabled,
    readCredentials: readWebCoreCredentials,
    onAccountChange: (listener) =>
      subscribeCanopyCloudAccountChanges((entry) =>
        listener(
          entry === null
            ? null
            : { apiKey: entry.apiKey, accountId: entry.account?.id ?? '' },
        ),
      ),
  };
}

export function registerCloudChatsHandlers(
  resolveSurface: (event: RendererRelayEvent) => RendererRelaySurfaceResolution,
  followsCloudChat: (event: RendererRelayEvent, chatId: string) => boolean,
): void {
  const reconnect = createWebCoreReconnect({
    isEnabled: cloudChatsEnabled,
    currentAccountId: signedInAccountId,
    readCredentials: readWebCoreCredentials,
  });
  const requireMainWindow = (event: RendererRelayEvent): void => {
    let trusted = false;
    try {
      trusted = resolveSurface(event).surface === 'main';
    } catch {}
    if (!trusted) throw new Error('Untrusted cloud chats sender.');
  };
  registerIpcHandler<[], CloudChatsReconnectResult>(
    IPC_CHANNELS.cloudChatsReconnect,
    (event) => {
      requireMainWindow(event);
      return reconnect();
    },
  );
  const binding = desktopWebCoreBindingOptions();
  const upload = createCloudChatAttachmentUpload({
    isEnabled: binding.isEnabled,
    send: createWebCoreAttachmentSender(binding, app.getVersion()),
  });
  registerIpcHandler<[unknown, unknown], CloudChatAttachmentUploadResult>(
    IPC_CHANNELS.cloudChatsUploadAttachment,
    (event, target, file) => {
      requireMainWindow(event);
      return upload(target, file);
    },
  );
  const uploadWorkspaceFile = createCloudWorkspaceFileUpload({
    isEnabled: binding.isEnabled,
    withWriter: createWebCoreWorkspaceFileWriter(binding, app.getVersion()),
  });
  registerIpcHandler<[unknown], CloudWorkspaceFileUploadResult>(
    IPC_CHANNELS.cloudChatsUploadWorkspaceFile,
    (event, request) => {
      requireMainWindow(event);
      return uploadWorkspaceFile(request);
    },
  );
  const reader = createWebCoreFileReader(binding, app.getVersion());
  registerIpcHandler<[unknown, unknown], CloudChatFileDownloadResult>(
    IPC_CHANNELS.cloudChatsDownloadFile,
    (event, target, file) => {
      requireMainWindow(event);
      return createCloudChatFileDownload({
        isEnabled: binding.isEnabled,
        choosePath: (filename) => chooseSavePath(event, filename),
        withReader: reader,
      })(target, file);
    },
  );
  const wakeFiles = createCloudFilesWake({
    isEnabled: binding.isEnabled,
    wake: createWebCoreFilesWaker(binding, app.getVersion()),
  });
  registerIpcHandler<[unknown], CloudChatFilesWakeResult>(
    IPC_CHANNELS.cloudChatsWakeFiles,
    (event, target) => {
      requireMainWindow(event);
      return wakeFiles(target, (chatId) => followsCloudChat(event, chatId));
    },
  );
}

async function chooseSavePath(
  event: IpcMainInvokeEvent,
  filename: string,
): Promise<string | null> {
  const options = { defaultPath: join(app.getPath('downloads'), filename) };
  const window = BrowserWindow.fromWebContents(event.sender);
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options);
  return result.canceled || result.filePath === undefined
    ? null
    : result.filePath;
}
