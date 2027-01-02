import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  listWebCoreChatSecrets,
  revokeWebCoreChatSecret,
} from '@/stores/chat/web-core';
import type { ComposerAgentSecrets } from './useChatAgentSecrets';

type CloudSecrets = ComposerAgentSecrets['state']['secrets'];

const NONE: CloudSecrets = [];
const REVOKE_FAILED = "Couldn't revoke the secret. Try again.";

const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];

function refusedForGood(error: unknown): boolean {
  return (
    error instanceof CoreCoworkRequestError &&
    error.payload.retry.kind === 'never'
  );
}

function summaries(
  secrets: Awaited<ReturnType<typeof listWebCoreChatSecrets>>,
): CloudSecrets {
  return secrets.map((secret) => ({
    name: secret.name,
    scope: 'chat' as const,
    ...(secret.lastUsedAt === null
      ? {}
      : { lastUsedAt: Date.parse(secret.lastUsedAt) }),
  }));
}

export function useWebCoreChatSecrets(
  cloudChatId: string | undefined,
  settledKey: string,
): ComposerAgentSecrets {
  const chatId = cloudChatId;
  const [held, setHeld] = useState<{
    readonly chatId: string | undefined;
    readonly secrets: CloudSecrets;
  }>({ chatId: undefined, secrets: NONE });
  const secrets =
    chatId !== undefined && held.chatId === chatId ? held.secrets : NONE;
  const setSecrets = useCallback(
    (update: CloudSecrets | ((current: CloudSecrets) => CloudSecrets)): void =>
      setHeld((previous) => {
        const current = previous.chatId === chatId ? previous.secrets : NONE;
        return {
          chatId,
          secrets: typeof update === 'function' ? update(current) : update,
        };
      }),
    [chatId],
  );
  const generation = useRef(0);
  const shownChat = useRef<string | undefined>(undefined);
  const opening = useRef(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const read = useCallback(
    async (attempt = 0): Promise<void> => {
      if (!chatId) return;
      clearTimeout(retry.current);
      const started = (generation.current += 1);
      const current = (): boolean =>
        generation.current === started && shownChat.current === chatId;
      try {
        const next = summaries(await listWebCoreChatSecrets(chatId));
        if (current()) setSecrets(next);
      } catch (error) {
        toAppError(error);
        if (!current()) return;
        if (refusedForGood(error)) {
          setSecrets(NONE);
          return;
        }
        const delay = RETRY_DELAYS_MS[attempt];
        if (delay !== undefined)
          retry.current = setTimeout(() => void read(attempt + 1), delay);
      }
    },
    [chatId, setSecrets],
  );

  useEffect(() => {
    shownChat.current = chatId;
    opening.current += 1;
    return (): void => {
      shownChat.current = undefined;
      generation.current += 1;
      clearTimeout(retry.current);
      setHeld({ chatId: undefined, secrets: NONE });
    };
  }, [chatId]);
  useEffect(() => {
    void read();
  }, [read, settledKey]);

  const revoke = useCallback(
    async (name: string): Promise<string | undefined> => {
      if (!chatId) return REVOKE_FAILED;
      const opened = opening.current;
      const shown = (): boolean =>
        opening.current === opened && shownChat.current === chatId;
      const stale = (): undefined => {
        if (shownChat.current === chatId) void read();
        return undefined;
      };
      const failed = (error: unknown): string | undefined => {
        if (!shown()) return stale();
        if (refusedForGood(error)) {
          generation.current += 1;
          setSecrets(NONE);
        } else void read();
        return REVOKE_FAILED;
      };
      const gone = (): undefined => {
        setSecrets((current) =>
          current.filter((secret) => secret.name !== name),
        );
        void read();
        return undefined;
      };
      let revoked: boolean;
      try {
        revoked = await revokeWebCoreChatSecret(chatId, name);
      } catch (error) {
        toAppError(error);
        return failed(error);
      }
      if (!shown()) return stale();
      if (revoked) return gone();
      let stillHeld: boolean;
      try {
        stillHeld = (await listWebCoreChatSecrets(chatId)).some(
          (secret) => secret.name === name,
        );
      } catch (error) {
        toAppError(error);
        return failed(error);
      }
      if (!shown()) return stale();
      return stillHeld ? REVOKE_FAILED : gone();
    },
    [chatId, read, setSecrets],
  );
  const restart = useCallback((): Promise<void> => Promise.resolve(), []);
  const refresh = useCallback((): void => {
    void read();
  }, [read]);

  return useMemo(
    () => ({
      state: { secrets, ambient: 'none' as const },
      revoke,
      restart,
      refresh,
    }),
    [secrets, revoke, restart, refresh],
  );
}
