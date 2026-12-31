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

export type UsageLimitDaemonCaller = 'peer' | 'window' | 'cli';

export const usageLimitDaemon: {
  reachable: boolean;
  caller: UsageLimitDaemonCaller;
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
    case 'peer':
      return {
        ...base,
        interfaceKind: 'desktop',
        grants: [CORE_AGENT_USAGE_LIMIT_GRANTS.host],
        dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      };
    case 'window':
      return {
        ...base,
        interfaceKind: 'desktop',
        grants: [CORE_AGENT_USAGE_LIMIT_GRANTS.host],
      };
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

export function sendToResumeQueueDaemon(
  call: ResumeQueueCall,
): Promise<unknown> {
  return dispatcherForCurrentRoot().instruction(call.operation, call.params, {
    caller: callerFor(usageLimitDaemon.caller, 'electron-main:resume-queue'),
    metadata: {},
  });
}
