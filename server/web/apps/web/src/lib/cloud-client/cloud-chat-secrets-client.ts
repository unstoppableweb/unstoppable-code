import { fetchBackendUrl } from '@/lib/backend-api/base';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  webCoreUnlessRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';

export interface CloudChatSecret {
  readonly name: string;
  readonly lastUsedAt: string | null;
}

export type CloudChatSecretsFetch = (
  path: string,
  init?: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;

function secretsPath(chatId: string): string {
  return `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}/secrets`;
}

const answersRoute404 = (error: {
  readonly kind: string;
  readonly code?: string;
}): boolean =>
  error.kind === 'capability_unavailable' ||
  error.code === 'core.chat.secret.notFound';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readSecrets(body: unknown): CloudChatSecret[] {
  const secrets = isRecord(body) ? body.secrets : undefined;
  if (!Array.isArray(secrets)) return [];
  return secrets.flatMap((item) =>
    isRecord(item) &&
    typeof item.name === 'string' &&
    (item.lastUsedAt === null || typeof item.lastUsedAt === 'string')
      ? [{ name: item.name, lastUsedAt: item.lastUsedAt }]
      : [],
  );
}

export async function listCloudChatSecrets(
  chatId: string,
  fetchBackend: CloudChatSecretsFetch = fetchBackendUrl,
  webCore: WebCoreConnection | null = null,
): Promise<CloudChatSecret[] | null> {
  const connection = webCoreUnlessRefused(webCore);
  try {
    if (connection !== null) {
      const reply = await connection.invoker.request('core.chat.secret.list', {
        chatId: cloudExternalIdOf(chatId),
      });
      if (reply.ok) return readSecrets(reply.value);
      return answersRoute404(reply.error) ||
        reply.error.code === 'core.chat.secret.signInRequired'
        ? []
        : null;
    }
    const response = await fetchBackend(secretsPath(chatId));
    if (response.ok) return readSecrets(await response.json());
    return response.status === 403 || response.status === 404 ? [] : null;
  } catch {
    return null;
  }
}

export async function revokeCloudChatSecret(
  chatId: string,
  name: string,
  fetchBackend: CloudChatSecretsFetch = fetchBackendUrl,
  webCore: WebCoreConnection | null = null,
): Promise<boolean> {
  const connection = webCoreUnlessRefused(webCore);
  try {
    if (connection !== null) {
      const reply = await connection.invoker.request(
        'core.chat.secret.revoke',
        {
          chatId: cloudExternalIdOf(chatId),
          name,
        },
      );
      return reply.ok || answersRoute404(reply.error);
    }
    const response = await fetchBackend(
      `${secretsPath(chatId)}/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    );
    return response.ok || response.status === 404;
  } catch {
    return false;
  }
}
