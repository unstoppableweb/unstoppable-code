import { useEffect, useRef, useState } from 'react';
import type { ChatActiveSessionInfo } from '@canopy/desktop-shared/types';
import {
  pendingTurnSettings,
  type PendingTurnSettings,
} from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { chatBackendFor } from '@/stores/chat/backend';

const SETTINGS_RETRY_DELAY_MS = 1_500;
const SETTINGS_RETRY_LIMIT = 3;

export function usePendingTurnSettings(input: {
  readonly projectId: string | undefined;
  readonly worktreeId: string | undefined;
  readonly chatId: string | undefined;
  readonly turnActive: boolean;
  readonly model: string | undefined;
  readonly thinkingLevel: string | undefined;
  readonly supportedThinkingLevels?: readonly string[];
}): PendingTurnSettings | null {
  const {
    projectId,
    worktreeId,
    chatId,
    turnActive,
    model,
    thinkingLevel,
    supportedThinkingLevels,
  } = input;
  const [session, setSession] = useState<ChatActiveSessionInfo | undefined>();
  const [tick, setTick] = useState(0);
  const retries = useRef({ key: '', count: 0 });
  useEffect(() => {
    if (!turnActive || !projectId || !worktreeId || !chatId) {
      setSession(undefined);
      return;
    }
    const key = [projectId, worktreeId, chatId, model, thinkingLevel].join(
      '\u0000',
    );
    if (retries.current.key !== key) retries.current = { key, count: 0 };
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void chatBackendFor({ projectId })
      .chat.activeSessions({ projectId, worktreeId })
      .then((active) => {
        if (cancelled) return;
        const found = (active.sessions ?? []).find(
          (entry) => entry.chatId === chatId,
        );
        setSession(found);
        const settingsPending =
          found === undefined ||
          (found.settingApplication !== undefined &&
            found.turnSettings === undefined);
        if (settingsPending && retries.current.count < SETTINGS_RETRY_LIMIT) {
          retries.current.count += 1;
          timer = setTimeout(() => {
            if (!cancelled) setTick((count) => count + 1);
          }, SETTINGS_RETRY_DELAY_MS);
        }
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setSession(undefined);
      });
    return (): void => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [projectId, worktreeId, chatId, turnActive, model, thinkingLevel, tick]);
  return pendingTurnSettings({
    turnActive,
    ...(session?.settingApplication
      ? { settingApplication: session.settingApplication }
      : {}),
    ...(session?.turnSettings ? { turnSettings: session.turnSettings } : {}),
    selected: {
      ...(model === undefined ? {} : { model }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    },
    ...(supportedThinkingLevels === undefined
      ? {}
      : { supportedThinkingLevels }),
  });
}
