/**
 * The browser's reads and revokes of a cloud chat's secrets, for its
 * Secrets chip (agent secret requests): `GET /api/cloud/chats/:chatId/secrets`
 * and `DELETE .../secrets/:name`, as `core.chat.secret.list` and
 * `core.chat.secret.revoke` answer over the web core. Names and dates only.
 * With the page's web core connection (canopy-web-core-client), the chip
 * calls those operations instead, each refusal read as the route's status.
 */
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  webCoreUnlessRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';

/** One secret a cloud chat's agent holds: metadata only. */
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

/**
 * The refusals the routes answer 404: no such chat or secret
 * (`core.chat.secret.notFound`), or the feature off (`capability_unavailable`,
 * coded by the handler or not by the rollout gate). A lost connection's 404
 * is also `not_found`, with no code, and says nothing about the secret.
 */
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

/**
 * The chat's secrets; none when it can't have any for this person (403,
 * 404); null when the read failed for now (an outage, the network), so what
 * shows stays.
 */
export async function listCloudChatSecrets(
  chatId: string,
  fetchBackend: CloudChatSecretsFetch = fetchBackendUrl,
  webCore: WebCoreConnection | null = null,
): Promise<CloudChatSecret[] | null> {
  // Refused for good, the routes stand in (CAN-6859).
  const connection = webCoreUnlessRefused(webCore);
  try {
    if (connection !== null) {
      const reply = await connection.invoker.request('core.chat.secret.list', {
        chatId: cloudExternalIdOf(chatId),
      });
      if (reply.ok) return readSecrets(reply.value);
      // The route's 403 (sign in) and 404 (no chat, or the feature off).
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

/** Revokes one; true once it is gone (404: it already was). */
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
