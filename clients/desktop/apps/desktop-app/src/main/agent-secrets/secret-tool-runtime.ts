import type {
  RunWithSecretsInput,
  RunWithSecretsResult,
  WriteSecretsFileInput,
  WriteSecretsFileResult,
} from '@canopy/agent-actions';
import { runWithSecrets } from './run-with-secrets';
import type {
  AgentSecretToolCallOptions,
  AgentSecretToolHost,
} from './secret-tool-host';
import { writeSecretsFile } from './write-secrets-file';
import { agentSessionRuntime } from '@canopy/core-runtime/node/agent/session';

export function agentSecretUseTools(host: AgentSecretToolHost): {
  runWithSecrets: (
    input: RunWithSecretsInput,
    options: AgentSecretToolCallOptions,
  ) => Promise<RunWithSecretsResult>;
  writeSecretsFile: (
    input: WriteSecretsFileInput,
    options: AgentSecretToolCallOptions,
  ) => Promise<WriteSecretsFileResult>;
} {
  const bound: AgentSecretToolHost = {
    ...host,
    stopTurn:
      host.stopTurn ??
      ((): void => {
        void Promise.resolve()
          .then(() =>
            agentSessionRuntime().cancelCurrentChatTurn(
              host.scope.projectId,
              host.scope.worktreeId,
              host.scope.chatId,
            ),
          )
          .catch(() => undefined);
      }),
  };
  return {
    runWithSecrets: (input, options) => runWithSecrets(bound, input, options),
    writeSecretsFile: (input, options) =>
      writeSecretsFile(bound, input, options),
  };
}
