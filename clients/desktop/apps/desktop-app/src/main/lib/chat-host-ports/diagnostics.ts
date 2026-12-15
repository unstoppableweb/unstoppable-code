import {
  installChatHostDiagnosticsPort,
  type ChatHostDiagnosticsPort,
} from '@canopy/core-runtime/node/chat/host/diagnostics';
import * as delegationActivity from '@canopy/core-runtime/node/agent/session';
import type * as mainProcessLogging from '../main-process-logging';

// Cold metadata-only chat transactions must not load the Electron logging
// host, so a warning loads it on first use. It never throws: a diagnostic
// must not fail the chat work it describes.
function warn(message: string, detail?: unknown): void {
  void import('../main-process-logging')
    .then(({ logMainProcessWarn }) =>
      detail === undefined
        ? logMainProcessWarn(message)
        : logMainProcessWarn(message, detail),
    )
    .catch(() => undefined);
}

// Each member looks the desktop export up on every call, so old-path
// jest.mock and jest.spyOn keep working after a consumer moves.
export const chatHostDiagnosticsPort: ChatHostDiagnosticsPort = {
  warn,
  hasLiveDelegations: (...args) =>
    delegationActivity.hasLiveDelegations(...args),
};

installChatHostDiagnosticsPort(chatHostDiagnosticsPort);

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// The port's structural types must stay equal to the host originals.
export type ChatHostDiagnosticsPortTypesMatchTheHost = [
  Same<
    ChatHostDiagnosticsPort['warn'],
    typeof mainProcessLogging.logMainProcessWarn
  >,
  Same<
    ChatHostDiagnosticsPort['hasLiveDelegations'],
    typeof delegationActivity.hasLiveDelegations
  >,
] extends true[]
  ? true
  : never;
export const chatHostDiagnosticsPortTypesMatchTheHost: ChatHostDiagnosticsPortTypesMatchTheHost = true;
