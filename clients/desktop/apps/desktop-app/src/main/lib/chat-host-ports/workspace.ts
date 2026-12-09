import {
  installWorkspacePort,
  type WorkspacePort,
} from '@canopy/core-runtime/node/chat/host/workspace';
import * as chatArchives from '../chat-archives';

// Each member looks the desktop export up on every call, so old-path
// jest.mock and jest.spyOn keep working after a consumer moves.
export const workspacePort: WorkspacePort = {
  toArchivedChatSummary: (...args) =>
    chatArchives.toArchivedChatSummary(...args),
  readChatArchivesFileForIndex: (...args) =>
    chatArchives.readChatArchivesFileForIndex(...args),
};

installWorkspacePort(workspacePort);
