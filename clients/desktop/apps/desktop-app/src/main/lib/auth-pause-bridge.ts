import type { AgentChatTarget } from '@canopy/core-runtime/node/agent/session';

/**
 * Leaf registration bridge so `desktop-agent-session-host` can invoke
 * synchronous authentication-pause releases on `ChatQueueService` without a
 * top-level circular import back into `services/chat-queue-service`.
 */
export interface DesktopAuthPauseBridge {
  releaseAuthenticationPauseForStop(
    target: AgentChatTarget,
  ): string | undefined;
  releaseAuthenticationPause(target: AgentChatTarget, attemptId: string): void;
}

let activeBridge: DesktopAuthPauseBridge | undefined;

export function registerDesktopAuthPauseBridge(
  bridge: DesktopAuthPauseBridge,
): void {
  activeBridge = bridge;
}

export function getDesktopAuthPauseBridge():
  | DesktopAuthPauseBridge
  | undefined {
  return activeBridge;
}
