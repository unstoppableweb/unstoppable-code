import { isAbsolute } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { DAEMON_ARCHIVE_IO_DATA_ROOT_ENV } from '@canopy/core-platform/execution-host/daemon-payload';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { startArchiveIoWorker } from '@canopy/core-runtime/node/archive/io/archive-io-worker';
import { workflowAssistantChatsRoot } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { installChatScopeRootResolver } from '@canopy/core-runtime/node/chat/storage/chat-scope-file-codec';
import { installChatStorageDirectorySync } from '@canopy/core-runtime/node/chat/storage/directory-sync';
import { installChatTranscriptProjection } from '@canopy/core-runtime/node/chat/storage/transcript-projection';
import { installLocalGitHost } from '@canopy/core-runtime/node/git/local-git-host';
import { getWorktreeDeleteTimeoutMs } from '@canopy/core-runtime/node/git/safe-worktree-removal';
import {
  buildTrustedArtifactDispatchToolNames,
  KNOWN_APP_TOOL_NAMESPACES,
} from '@canopy/protocol/agent-artifacts';
import { reorderMessagesForDisplay } from '../../../lib/message-transforms';
import { collectTurnFiles } from '../../../lib/turn-files';
import {
  computeTurnSummary,
  countTurnRecoveredFailures,
  getTurnOutcomeStepStates,
  getTurnSafetyDeniedToolUseIds,
  getTurnStepCalls,
  groupIntoTurns,
  splitFinalMessages,
} from '../../../lib/turn-utils';
import { killProcessGroupByPid } from '../../lib/process-kill';

const channel = connectExecutionHostChannel();
if (!channel) throw new Error('Launched without an execution host channel.');
const dataRoot = process.env[DAEMON_ARCHIVE_IO_DATA_ROOT_ENV];
if (dataRoot === undefined || !isAbsolute(dataRoot))
  throw new Error('Launched without an absolute data root.');

const dispatchTools = buildTrustedArtifactDispatchToolNames(
  Array.from(new Set([BRAND.tools.namespace, ...KNOWN_APP_TOOL_NAMESPACES])),
);
installChatStorageDirectorySync(async (directory) => {
  await flushDirectory(directory);
});
installChatScopeRootResolver(() => workflowAssistantChatsRoot(dataRoot));
installChatTranscriptProjection({
  isArtifactDispatchTool: (toolName) => dispatchTools.has(toolName),
  groupIntoTurns,
  splitFinalMessages,
  computeTurnSummary,
  getTurnOutcomeStepStates,
  getTurnSafetyDeniedToolUseIds,
  getTurnStepCalls,
  countTurnRecoveredFailures,
  reorderMessagesForDisplay,
  collectTurnFiles,
});
installLocalGitHost({
  operatingSystem: hostOperatingSystem,
  requestEnvironment: (env) => env,
  killProcessGroup: killProcessGroupByPid,
  worktreeDeleteTimeoutMs: (env) =>
    getWorktreeDeleteTimeoutMs(env, BRAND.environment.prefixes),
});
startArchiveIoWorker(channel, (code) => channel.exit(code));
