import {
  installChatHostDiagnosticsPort,
  type ChatHostDiagnosticsPort,
} from '@canopy/core-runtime/node/chat/host/diagnostics';
import * as delegationActivity from '@canopy/core-runtime/node/agent/session';
import type * as mainProcessLogging from '../main-process-logging';

function warn(message: string, detail?: unknown): void {
  void import('../main-process-logging')
    .then(({ logMainProcessWarn }) =>
      detail === undefined
        ? logMainProcessWarn(message)
        : logMainProcessWarn(message, detail),
    )
    .catch(() => undefined);
}

export const chatHostDiagnosticsPort: ChatHostDiagnosticsPort = {
  warn,
  hasLiveDelegations: (...args) =>
    delegationActivity.hasLiveDelegations(...args),
};

installChatHostDiagnosticsPort(chatHostDiagnosticsPort);

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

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
