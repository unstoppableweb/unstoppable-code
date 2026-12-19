import { DESKTOP_INTEGRATION_TOKEN_ENV_VAR } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import { buildClaudeHookCallbackScript } from '@canopy/core-runtime/node/agent/claude-worker-launch';

// The hook scripts are core-runtime's, shared with core-daemon's Claude
// workers (CAN-9909 B3a); an interactive terminal's hook reads its token from
// the terminal env.
export {
  buildPosixNodeStub,
  buildWindowsNodeStub,
} from '@canopy/core-runtime/node/agent/claude-worker-launch';

export function buildClaudeTerminalHookCallbackScript(input: {
  hookUrl: string;
}): string {
  return buildClaudeHookCallbackScript({
    hookUrl: input.hookUrl,
    tokenSource: { kind: 'env', envVar: DESKTOP_INTEGRATION_TOKEN_ENV_VAR },
  });
}
