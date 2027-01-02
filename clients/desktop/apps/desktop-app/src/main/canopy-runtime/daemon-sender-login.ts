import type { VoiceSenderLogin } from '@canopy/protocol/canopy-core';
import { claudeLoginOfShell } from '../agents/claude-shell-login';
import { daemonAnswersForItself } from './daemon-agent-custody';

export function loginToSend(
  client: Parameters<typeof daemonAnswersForItself>[0] & {
    readonly manifest: {
      readonly schemaRevisions?: ReadonlyMap<string, number> | undefined;
    };
  },
  operation: string,
  revision: number,
): VoiceSenderLogin | undefined {
  if ((client.manifest.schemaRevisions?.get(operation) ?? 1) < revision)
    return undefined;
  return {
    claudeLogin: claudeLoginOfShell(),
    ...(daemonAnswersForItself(client) && { serviceLogins: true as const }),
  };
}
