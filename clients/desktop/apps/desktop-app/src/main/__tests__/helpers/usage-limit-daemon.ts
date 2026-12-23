import {
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  CORE_AGENT_USAGE_LIMIT_GRANTS,
  CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { daemonUsageLimitedChats } from '../../../../../core-daemon/src/agent-usage-limited-chats';
import type { ResumeQueueCall } from '../../canopy-runtime/daemon-resume-queue-route';
import type { UsageLimitCall } from '../../canopy-runtime/daemon-usage-limited-chats-route';

/*
 * Core-daemon's usage-limited chats module (CAN-9909), answering main's real
 * route in process: the module's own handlers over the test's data root,
 * behind a dispatcher that checks the caller's grants, every request and
 * every reply against the wire schemas, as the daemon does. A suite flips
 * `reachable`, picks the caller, or holds a call in `beforeSend`.
 */

export type UsageLimitDaemonCaller = 'peer' | 'window' | 'cli';

export const usageLimitDaemon: {
  reachable: boolean;
  caller: UsageLimitDaemonCaller;
  /** Calls as sent, in order. */
  sent: UsageLimitCall['operation'][];
  beforeSend: ((call: UsageLimitCall) => Promise<void>) | undefined;
  reset(): void;
} = {
  reachable: true,
  caller: 'peer',
  sent: [],
  beforeSend: undefined,
  reset(): void {
    this.reachable = true;
    this.caller = 'peer';
    this.sent = [];
    this.beforeSend = undefined;
  },
};

function callerFor(
  kind: UsageLimitDaemonCaller,
  clientInstanceId = 'electron-main:usage-limited-chats',
): CanopyCallerDescriptor {
  const base = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId: 'test-usage-limited-chats',
  };
  switch (kind) {
    // The launching desktop's window-less peer: the daemon tags it.
    case 'peer':
      return {
        ...base,
        interfaceKind: 'desktop',
        grants: [CORE_AGENT_USAGE_LIMIT_GRANTS.host],
        dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      };
    // A window holding the grant but not the peer's tag: refused in the handler.
    case 'window':
      return {
        ...base,
        interfaceKind: 'desktop',
        grants: [CORE_AGENT_USAGE_LIMIT_GRANTS.host],
      };
    // A CLI client without the grant: refused before the handler.
    case 'cli':
      return { ...base, interfaceKind: 'cli', grants: [] };
  }
}

type UsageLimitDispatcher = CanopyDispatcher<
  Record<never, never>,
  typeof CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS,
  Record<never, never>
>;

function createUsageLimitDispatcher(dataRoot: string): UsageLimitDispatcher {
  const { handlers } = daemonUsageLimitedChats.create(dataRoot, {
    platform: hostPlatformOperatingSystem(),
  });
  return createCanopyDispatcher({
    profile: 'core+worker',
    definitions: {
      queries: {},
      instructions: CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: { queries: {}, instructions: handlers, streams: {} },
  });
}

const dispatchers = new Map<string, UsageLimitDispatcher>();

function dispatcherForCurrentRoot(): UsageLimitDispatcher {
  const dataRoot = getCanopyDataDir();
  let dispatcher = dispatchers.get(dataRoot);
  if (!dispatcher) {
    dispatcher = createUsageLimitDispatcher(dataRoot);
    dispatchers.set(dataRoot, dispatcher);
  }
  return dispatcher;
}

/** The daemon end of main's route: one call through the module's handlers. */
export async function sendToUsageLimitDaemon(
  call: UsageLimitCall,
): Promise<unknown> {
  usageLimitDaemon.sent.push(call.operation);
  await usageLimitDaemon.beforeSend?.(call);
  return dispatcherForCurrentRoot().instruction(call.operation, call.params, {
    caller: callerFor(usageLimitDaemon.caller),
    metadata: {},
  });
}

/** The daemon end of main's resume-queue route: one call through the module's handlers. */
export function sendToResumeQueueDaemon(
  call: ResumeQueueCall,
): Promise<unknown> {
  return dispatcherForCurrentRoot().instruction(call.operation, call.params, {
    caller: callerFor(usageLimitDaemon.caller, 'electron-main:resume-queue'),
    metadata: {},
  });
}
