import type { AgentChatTarget } from '@canopy/core-runtime/node/agent/session';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { logMainProcessWarn } from './main-process-logging';

export interface DesktopAuthPauseBridge {
  releaseAuthenticationPauseForStop(
    target: AgentChatTarget,
    attemptId?: string,
  ): string | undefined | Promise<string | undefined>;
  releaseAuthenticationPause(target: AgentChatTarget, attemptId: string): void;
}

let activeBridge: DesktopAuthPauseBridge | undefined;

const daemonBridge: DesktopAuthPauseBridge = {
  releaseAuthenticationPauseForStop: async (target, attemptId) => {
    const { releaseDaemonChatAuthenticationPause } =
      await import('../canopy-runtime/daemon-chat-ingest-route');
    return releaseDaemonChatAuthenticationPause(target, attemptId, {
      releaseRetryDelaysMs: [250],
    });
  },
  releaseAuthenticationPause: (target, attemptId): void => {
    void import('../canopy-runtime/daemon-chat-ingest-route')
      .then(({ releaseDaemonChatAuthenticationPause }) =>
        releaseDaemonChatAuthenticationPause(target, attemptId),
      )
      .catch((error: unknown) =>
        logMainProcessWarn('Could not end the sign-in pause of a chat.', error),
      );
  },
};

export function registerDesktopAuthPauseBridge(
  bridge: DesktopAuthPauseBridge,
): void {
  activeBridge = bridge;
}

export function getDesktopAuthPauseBridge():
  | DesktopAuthPauseBridge
  | undefined {
  return selectAgentHostRoute() === 'daemon' ? daemonBridge : activeBridge;
}
