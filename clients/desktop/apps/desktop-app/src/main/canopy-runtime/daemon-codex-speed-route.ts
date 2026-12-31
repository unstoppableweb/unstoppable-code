import type { CanopyClient } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CORE_CODEX_SPEED_QUERIES,
  CORE_CODEX_SPEED_INSTRUCTIONS,
  CodexSpeedConsumerChange,
  CodexSpeedConsumerState,
  CodexSpeedRead,
  CodexSpeedReadPlan,
  CodexSpeedRouteObservation,
  CodexSpeedRouteDecision,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonRouteSessions } from './electron-daemon-connection';

export const DAEMON_CODEX_SPEED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

type Client = CanopyClient<
  typeof CORE_CODEX_SPEED_QUERIES,
  typeof CORE_CODEX_SPEED_INSTRUCTIONS,
  Record<never, never>
>;
export interface CodexSpeedRoute {
  read(params: CodexSpeedRead): Promise<CodexSpeedReadPlan>;
  readRoute(
    params: CodexSpeedRouteObservation,
  ): Promise<CodexSpeedRouteDecision>;
  setActive(params: CodexSpeedConsumerChange): Promise<CodexSpeedConsumerState>;
}

export function createDaemonCodexSpeedRoute(
  sessions: () => Pick<ElectronDaemonRouteSessions<Client>, 'run'>,
): CodexSpeedRoute {
  return {
    read: (params) =>
      sessions().run('core.agent.codexSpeed.read', (client, options) =>
        client.query('core.agent.codexSpeed.read', params, options),
      ),
    readRoute: (params) =>
      sessions().run('core.agent.codexSpeed.readRoute', (client, options) =>
        client.query('core.agent.codexSpeed.readRoute', params, options),
      ),
    setActive: (params) =>
      sessions().run('core.agent.codexSpeed.setActive', (client, options) =>
        client.instruction('core.agent.codexSpeed.setActive', params, options),
      ),
  };
}

// A single, serial continuation per main frame. Invalidating it is synchronous:
// a reply from a destroyed or reloaded renderer cannot restart its timer.
export class CodexSpeedPage {
  private consumers: string[] = [];
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly route: Pick<CodexSpeedRoute, 'setActive'>,
    private readonly refresh: (active: boolean) => void,
  ) {}

  update(consumerId: string, active: boolean): Promise<void> {
    const next = this.tail.then(async () => {
      if (this.closed) return;
      const result = await this.route.setActive({
        previous: this.consumers,
        consumerId,
        active,
      });
      if (this.closed) return;
      this.consumers = result.consumers;
      this.refresh(result.refresh);
    });
    this.tail = next.catch(() => undefined);
    return next;
  }

  close(): void {
    this.closed = true;
    this.consumers = [];
    this.refresh(false);
  }
}
