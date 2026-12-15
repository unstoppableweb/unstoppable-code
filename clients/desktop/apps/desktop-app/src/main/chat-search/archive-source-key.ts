import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkspaceChatArchivesFilePath } from '../lib/paths';
import { configureArchiveSourceKey } from '@canopy/core-runtime/node/chat/search/archive-source-key';

configureArchiveSourceKey(getWorkspaceChatArchivesFilePath, logMainProcessWarn);
export * from '@canopy/core-runtime/node/chat/search/archive-source-key';
