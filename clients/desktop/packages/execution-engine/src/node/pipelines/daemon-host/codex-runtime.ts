import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  CodexCapabilityStore,
  configureCodexRuntimeHostHooks,
  createCodexRuntimeService,
  getCodexRuntimeHostHooks,
  type CodexMcpLauncherCommand,
  type CodexRuntimeService,
} from '../../codex-runtime';
import { daemonHostSandboxDeniedReadPaths } from '../../codex-runtime/confined-sandbox';

export type DaemonPipelineCodexProcessEvent =
  | {
      readonly state: 'started';
      readonly id: string;
      readonly processGroupId: number;
    }
  | { readonly state: 'exited'; readonly id: string };

interface Holder {
  readonly dataRoot: string;
  readonly launcher: string;
  readonly service: CodexRuntimeService;
}

let holder: Holder | undefined;

function launcherKey(launcher: CodexMcpLauncherCommand): string {
  return JSON.stringify([launcher.command, ...launcher.args]);
}

export function acquireDaemonPipelineCodexRuntime(options: {
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly mcpLauncher: CodexMcpLauncherCommand;
  readonly onProcess: (event: DaemonPipelineCodexProcessEvent) => void;
}): CodexRuntimeService {
  const launcher = launcherKey(options.mcpLauncher);
  if (holder) {
    if (holder.dataRoot !== options.dataRoot || holder.launcher !== launcher)
      throw new Error(
        'The background service already runs Codex for another configuration.',
      );
    return holder.service;
  }
  const ids = new WeakMap<ChildProcess, string>();
  configureCodexRuntimeHostHooks({
    ...getCodexRuntimeHostHooks(),
    clientInfo: () => ({
      name: 'canopy-daemon-pipelines',
      title: null,
      version: '1',
    }),
    registerProcessOwner: (child) => {
      if (typeof child.pid !== 'number') return;
      const id = randomUUID();
      ids.set(child, id);
      options.onProcess({ state: 'started', id, processGroupId: child.pid });
    },
    unregisterProcessOwner: (child) => {
      const id = ids.get(child);
      if (id === undefined) return;
      ids.delete(child);
      options.onProcess({ state: 'exited', id });
    },
    sandboxDeniedReadPaths: () =>
      daemonHostSandboxDeniedReadPaths(options.dataRoot, {
        ...(options.secureDataRoot !== undefined && {
          secureDataRoot: options.secureDataRoot,
        }),
      }),
    sharedPluginDataDir: () => options.dataRoot,
    noteConfinedWrites: () =>
      Promise.reject(new Error('This step has no place for its note.')),
    checkSettings: () =>
      Promise.reject(new Error('This step has nobody to ask.')),
  });
  const service = createCodexRuntimeService({
    capabilityStore: new CodexCapabilityStore(options.dataRoot),
    mcpLauncher: options.mcpLauncher,
  });
  holder = { dataRoot: options.dataRoot, launcher, service };
  return service;
}

export async function shutdownDaemonPipelineCodexRuntime(): Promise<void> {
  const current = holder;
  holder = undefined;
  await current?.service.shutdown();
}
