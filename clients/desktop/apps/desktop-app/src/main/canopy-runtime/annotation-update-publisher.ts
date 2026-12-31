import { AsyncLocalStorage } from 'node:async_hooks';
import {
  IPC_CHANNELS,
  type FileAnnotationsUpdatedEvent,
} from '@canopy/desktop-shared/types';
import type {
  AnnotationScope,
  CanonicalFileAnnotationDocument,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  sendToAllWindows,
  sendToWindow,
  type SendableBrowserWindow,
} from '../lib/window-send';
import {
  createHostAnnotationProjection,
  toHostFileAnnotationDocument,
} from './annotation-legacy-projection';

type UpdateWindows = () => ReadonlyArray<SendableBrowserWindow | null>;

const ipcUpdateWindows = new AsyncLocalStorage<UpdateWindows>();

export function withFileAnnotationsUpdateWindows<Result>(
  windows: UpdateWindows,
  write: () => Promise<Result>,
): Promise<Result> {
  return ipcUpdateWindows.run(windows, async () => write());
}

export async function publishFileAnnotationsUpdated(
  scope: AnnotationScope,
  document: CanonicalFileAnnotationDocument,
): Promise<void> {
  try {
    const event: FileAnnotationsUpdatedEvent = {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      document: toHostFileAnnotationDocument(
        document,
        await createHostAnnotationProjection(scope),
      ),
    };
    const windows = ipcUpdateWindows.getStore();
    if (!windows) {
      sendToAllWindows(IPC_CHANNELS.fileAnnotationsUpdated, event);
      return;
    }
    for (const window of windows()) {
      sendToWindow(window, IPC_CHANNELS.fileAnnotationsUpdated, event);
    }
  } catch (error) {
    logMainProcessWarn('[file-annotations] update was not published', error);
  }
}
