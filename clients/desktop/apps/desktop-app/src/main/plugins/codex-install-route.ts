import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CodexPluginCommand,
  CodexPluginOutcome,
} from '@canopy/protocol/canopy-core';

type Writer = (command: CodexPluginCommand) => Promise<CodexPluginOutcome>;
const writer = new AsyncLocalStorage<Writer | undefined>();

/** Scope the choice to the admitted session. A lost session can never
 * redispatch the same provider operation on the desktop connection. */
export function withCodexInstallRoute<T>(
  route: Writer | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return writer.run(route, operation);
}

export function codexInstallRoute(): Writer | undefined {
  return writer.getStore();
}
