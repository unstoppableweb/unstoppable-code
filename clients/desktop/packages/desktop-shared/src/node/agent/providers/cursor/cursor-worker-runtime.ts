import type { CursorProviderProcess } from '@canopy/desktop-shared/node/cursor/runtime-process';
import type { AgentProvider } from '@canopy/core-runtime/node/agent/session';
import {
  cursorHostPort,
  type CursorWorkerRuntime,
} from '@canopy/core-runtime/node/agent/providers/cursor';

export type { CursorWorkerRuntime };

class DesktopCursorWorkerRuntime implements CursorWorkerRuntime {
  readonly harness = 'cursor' as const;

  async providerFor(): Promise<AgentProvider> {
    const host = cursorHostPort();
    host.workerContext.assertAgentWorkerContext(
      'CursorWorkerRuntime.providerFor',
    );
    const { CursorProvider } = await host.session.loadCursorProviderClass();
    return new CursorProvider();
  }
}

const runtime = new DesktopCursorWorkerRuntime();

export function getCursorWorkerRuntime(): CursorWorkerRuntime {
  return runtime;
}

export function cursorProcessForWorkerRun(
  entry: string,
): CursorProviderProcess {
  const host = cursorHostPort();
  const context = host.workerContext.assertAgentWorkerContext(entry);
  return {
    spawner: host.workerContext.spawnProviderProcess,
    owner: { kind: context.kind, id: context.runId },
  };
}
