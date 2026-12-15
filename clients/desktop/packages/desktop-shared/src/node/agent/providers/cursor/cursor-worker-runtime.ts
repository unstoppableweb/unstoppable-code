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
    // Defer the ACP SDK and Cursor process/hook runtime until Cursor is used.
    // The packaged Electron main smoke exercises this lazy resolution path.
    const { CursorProvider } = await host.session.loadCursorProviderClass();
    return new CursorProvider();
  }
}

const runtime = new DesktopCursorWorkerRuntime();

export function getCursorWorkerRuntime(): CursorWorkerRuntime {
  return runtime;
}

/**
 * The spawner and owner for a Cursor child started by the current worker run.
 * Throws AgentOutsideWorkerError outside a turn or subagent run.
 */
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
