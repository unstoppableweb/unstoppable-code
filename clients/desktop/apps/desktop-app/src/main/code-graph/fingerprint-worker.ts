import { getGitExecutableCommand } from '@canopy/desktop-shared/lib/git-executable';
import { connectExecutionHostChannel } from '@canopy/desktop-shared/node/execution-host/channel';
import { serveCodeGraphFingerprintHost } from '@canopy/code-graph/host/fingerprint-host';

const channel = connectExecutionHostChannel();
if (channel)
  serveCodeGraphFingerprintHost(channel, {
    gitExecutable: getGitExecutableCommand(process.env),
  });
