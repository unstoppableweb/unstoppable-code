import type { AgentChatTarget } from '@canopy/core-runtime/node/agent/session';
import { answerStopInTime } from '../canopy-runtime/main-hosted-stop-answer';
import { chatKey } from '../canopy-runtime/main-hosted-prompts';

interface WakeCarrier {
  take(
    data: unknown,
    markPersistenceSettled?: () => void,
  ): Promise<void> | undefined;
  sessionGone(): void;
  checkSession(): void;
  canStop(userMessageId: string | undefined): boolean;
  stop(userMessageId: string | undefined): Promise<void> | undefined;
  stopRun(turnRunId: string, isKnown: boolean): Promise<boolean>;
}

const owners = new Map<string, WakeCarrier>();
const askers = new Map<string, WakeCarrier>();
const stoppedRuns = new Set<string>();
const MAX_STOPPED_RUNS = 512;

function followersOf(chat: AgentChatTarget): WakeCarrier[] {
  const key = chatKey(chat);
  const asker = askers.get(key);
  const owner = owners.get(key);
  return [
    ...(asker ? [asker] : []),
    ...(owner && owner !== asker ? [owner] : []),
  ];
}

export function hasStoppableWake(
  chat: AgentChatTarget,
  userMessageId?: string,
): boolean {
  return followersOf(chat).some((follower) => follower.canStop(userMessageId));
}

export function stopAskedWakes(
  chat: AgentChatTarget,
  userMessageId?: string,
): Promise<void> | undefined {
  const stops = followersOf(chat).flatMap(
    (follower) => follower.stop(userMessageId) ?? [],
  );
  return stops.length === 0
    ? undefined
    : Promise.all(stops).then(() => undefined);
}

export async function stopAskedWakeRun(
  turnRunId: string,
  isKnown: boolean,
): Promise<boolean> {
  const followers = Array.from(
    new Set([...askers.values(), ...owners.values()]),
  );
  if (!isKnown && askers.size > 0) {
    stoppedRuns.add(turnRunId);
    const [oldest] = stoppedRuns;
    if (stoppedRuns.size > MAX_STOPPED_RUNS && oldest !== undefined)
      stoppedRuns.delete(oldest);
  }
  const stops = followers.map((follower) =>
    follower.stopRun(turnRunId, isKnown),
  );
  const answer = new Promise<boolean>((resolve) => {
    for (const stop of stops)
      void stop.then(
        (stopped) => {
          if (stopped) resolve(true);
        },
        () => undefined,
      );
    void Promise.allSettled(stops).then(() => resolve(false));
  });
  return answerStopInTime(answer).catch(() => false);
}
