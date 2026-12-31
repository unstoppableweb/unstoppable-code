import path from 'node:path';
import { serveCodeGraphBuildHost } from '@canopy/code-graph/host/build-host';
import { getGitExecutableCommand } from '@canopy/desktop-shared/lib/git-executable';
import { installDesktopCodeGraphResources } from '@canopy/desktop-shared/node/code-graph/resources';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { connectExecutionHostChannel } from '@canopy/desktop-shared/node/execution-host/channel';
import { serveCodeGraphParseWorkerIfWorkerThread } from '@canopy/code-graph/parse/extraction-pool';

const OPEN_FILES_BLOCK_REPLACEMENT = hostOperatingSystem() === 'win32';
const FLUSH_REQUIRES_WRITE_HANDLE = hostOperatingSystem() === 'win32';

function codeGraphWorkerCpuProfileDirectory(): string | undefined {
  const directory =
    process.env.CANOPY_PERFORMANCE_UTILITY_CPU_PROFILE_DIR?.trim();
  return __CANOPY_E2E__ && directory && path.isAbsolute(directory)
    ? directory
    : undefined;
}

const channel = serveCodeGraphParseWorkerIfWorkerThread()
  ? null
  : connectExecutionHostChannel();
if (channel) {
  installDesktopCodeGraphResources();
  serveCodeGraphBuildHost(channel, {
    openFilesBlockReplacement: OPEN_FILES_BLOCK_REPLACEMENT,
    flushRequiresWriteHandle: FLUSH_REQUIRES_WRITE_HANDLE,
    cpuProfileDirectory: codeGraphWorkerCpuProfileDirectory(),
    gitExecutable: getGitExecutableCommand(process.env),
    parseWorkerScript: __filename,
  });
}
