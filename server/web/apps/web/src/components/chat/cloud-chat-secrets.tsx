'use client';

import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { ChatSecretsChip } from '@canopy/ui-shared/components/chat/ChatSecretsChip';
import { useBrowserAgentSecretRequests } from '@/lib/cloud-client/agent-secret-requests';
import {
  listCloudChatSecrets,
  revokeCloudChatSecret,
  type CloudChatSecret,
  type CloudChatSecretsFetch,
} from '@/lib/cloud-client/cloud-chat-secrets-client';
import {
  cloudInteractionStore,
  type CloudInteractionStore,
} from '@/lib/cloud-client/cloud-interaction-store';
import { webCoreRefused } from '@/lib/web-core-client/web-core-connection';
import { WebCoreCloudChatsContext } from './web-core-cloud-chat-thread';

export interface CloudChatSecretsProps {
  readonly chatId: string;
  readonly store?: CloudInteractionStore;
  /** For tests; defaults to the browser's backend fetch. */
  readonly fetchBackend?: CloudChatSecretsFetch;
}

/**
 * A cloud chat's Secrets chip (agent secret requests): the secrets its agent
 * holds, with Revoke. It reads again when it opens and whenever one of the
 * chat's secret requests settles; a read that fails for now keeps what
 * shows. Shown only while agent secret requests are on for this person.
 */
export function CloudChatSecrets({
  chatId,
  store = cloudInteractionStore,
  fetchBackend,
}: CloudChatSecretsProps): JSX.Element | null {
  const enabled = useBrowserAgentSecretRequests();
  // The page's web core connection when it has one; null keeps the routes.
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  // Reads again when a connection comes online or is refused for good.
  const webCoreState = useSyncExternalStore(
    useCallback(
      (listener: () => void) => webCore?.subscribe(listener) ?? (() => {}),
      [webCore],
    ),
    (): number | 'none' | 'refused' => {
      const snapshot = webCore?.getSnapshot();
      if (snapshot === undefined) return 'none';
      return webCoreRefused(snapshot) ? 'refused' : snapshot.generation;
    },
    (): number | 'none' | 'refused' => 'none',
  );
  const [secrets, setSecrets] = useState<CloudChatSecret[]>([]);
  const [revoking, setRevoking] = useState<ReadonlySet<string>>(new Set());
  const [errorMessage, setErrorMessage] = useState<string | undefined>();
  const generation = useRef(0);

  // Only the newest read lands; a failed one keeps what shows.
  const read = useCallback(async (): Promise<void> => {
    const started = (generation.current += 1);
    const next = await listCloudChatSecrets(chatId, fetchBackend, webCore);
    if (next !== null && generation.current === started) setSecrets(next);
  }, [chatId, fetchBackend, webCore]);

  // The chat's pending secret requests: one settling may add secrets.
  const pending = useSyncExternalStore(
    store.subscribe,
    () =>
      (store.get(chatId)?.interactions ?? [])
        .filter((item) => item.kind === 'secret_request')
        .map((item) => item.id)
        .join(','),
    () => '',
  );

  useEffect(() => {
    if (!enabled) return undefined;
    const started = (generation.current += 1);
    void listCloudChatSecrets(chatId, fetchBackend, webCore).then((next) => {
      if (next !== null && generation.current === started) setSecrets(next);
    });
    return undefined;
  }, [enabled, chatId, fetchBackend, webCore, webCoreState, pending]);

  const revoke = useCallback(
    async (name: string): Promise<void> => {
      setErrorMessage(undefined);
      setRevoking((current) => new Set(current).add(name));
      const revoked = await revokeCloudChatSecret(
        chatId,
        name,
        fetchBackend,
        webCore,
      );
      if (!revoked) setErrorMessage(`Couldn't revoke ${name}. Try again.`);
      setRevoking((current) => {
        const next = new Set(current);
        next.delete(name);
        return next;
      });
      await read();
    },
    [chatId, fetchBackend, webCore, read],
  );

  if (!enabled) return null;
  return (
    <ChatSecretsChip
      secrets={secrets.map((secret) => ({ ...secret, scope: 'chat' as const }))}
      revoking={revoking}
      {...(errorMessage === undefined ? {} : { errorMessage })}
      onRevoke={(name): void => void revoke(name)}
      onOpen={(): void => void read()}
    />
  );
}
