import 'server-only';
import {
  CORE_INTEGRATION_PROVIDER_KEY_INSTRUCTIONS as I,
  CORE_INTEGRATION_PROVIDER_KEY_QUERIES as Q,
} from '@canopy/protocol/canopy-core';
import { keyedHashHex } from '@/lib/crypto/envelope-encryption';
import {
  normalizeProviderApiKey,
  ProviderKeyError,
  providerKeysEnabledFor,
  readProviderKeyStatuses,
  removeProviderKey,
  saveProviderKey,
} from '@/lib/model-provider-keys/provider-key-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { withIdempotency } from '@/lib/web-core/idempotency';
import { receiptKeyVersion } from '@/lib/web-core/integration-credentials';
import {
  defineWebCoreOperation,
  refuse,
  WEB_CORE_KEYED_META,
  type WebCoreError,
} from '@/lib/web-core/operations';

/**
 * A person's own Anthropic and OpenAI keys for cloud chats, behind the
 * server-only provider-keys flag. Desktop core and the daemon don't serve
 * these; their clients read `-32601` as `capability_unavailable`.
 */
const available = (session: WebCoreSession): Promise<boolean> =>
  providerKeysEnabledFor(session.user.id);

/** Keyed calls retry with the same key; the others repeat the request. */
function refusal(error: unknown, keyed = false): WebCoreError {
  const retryKind = keyed ? 'same_idempotency_key' : 'same_request';
  if (!(error instanceof ProviderKeyError)) {
    return refuse(
      'unavailable',
      "Your key can't be saved right now. Try again.",
      {
        code: 'core.integration.providerKey.storageUnavailable',
        retry: { kind: retryKind, delayMs: 1000 },
        cause: error,
      },
    );
  }
  switch (error.kind) {
    case 'flag_off':
    case 'user_unavailable':
      return refuse('capability_unavailable', error.message);
    case 'invalid':
      return refuse('invalid_argument', error.message);
    case 'rejected':
      return refuse('invalid_argument', error.message, {
        ...(error.code ? { code: error.code } : {}),
      });
    case 'changed':
      return refuse('conflict', error.message, {
        ...(error.code ? { code: error.code } : {}),
      });
    case 'rate_limited':
      return refuse('resource_exhausted', error.message, {
        ...(error.code ? { code: error.code } : {}),
        ...(error.retryAfterSeconds !== null
          ? {
              retry: {
                kind: retryKind,
                delayMs: error.retryAfterSeconds * 1000,
              },
            }
          : {}),
      });
    case 'unreachable':
    case 'storage_unavailable':
      return refuse('unavailable', error.message, {
        ...(error.code ? { code: error.code } : {}),
        retry: { kind: retryKind, delayMs: 1000 },
      });
  }
}

const SET = I['core.integration.providerKey.set'];

export const WEB_CORE_PROVIDER_KEY_OPERATIONS = {
  'core.integration.providerKey.list': defineWebCoreOperation(
    'core.integration.providerKey.list',
    Q['core.integration.providerKey.list'],
    async ({ session }) => {
      try {
        return { keys: await readProviderKeyStatuses(session.user.id) };
      } catch (error) {
        throw refusal(error);
      }
    },
    available,
  ),
  'core.integration.providerKey.set': defineWebCoreOperation(
    'core.integration.providerKey.set',
    { ...SET, params: SET.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      // The receipt digests a keyed MAC of the key, never the key or a plain
      // hash of it.
      let receiptSecret: string;
      try {
        // The key as saved, so a retry differing only in whitespace replays.
        receiptSecret = keyedHashHex(
          normalizeProviderApiKey(params.apiKey),
          'cloud-provider-key.receipt',
          process.env,
          receiptKeyVersion(),
        );
      } catch (error) {
        throw refusal(error, true);
      }
      return withIdempotency(
        session,
        { name: 'core.integration.providerKey.set', result: SET.result },
        params._meta.idempotencyKey,
        {
          provider: params.provider,
          apiKey: receiptSecret,
          expectedRevision: params.expectedRevision ?? null,
        },
        async () => {
          try {
            return {
              key: await saveProviderKey({
                userId: session.user.id,
                provider: params.provider,
                apiKey: params.apiKey,
                ...(params.expectedRevision !== undefined
                  ? { expectedRevision: params.expectedRevision }
                  : {}),
              }),
            };
          } catch (error) {
            throw refusal(error, true);
          }
        },
      );
    },
    available,
  ),
  'core.integration.providerKey.clear': defineWebCoreOperation(
    'core.integration.providerKey.clear',
    I['core.integration.providerKey.clear'],
    async ({ session, params }) => {
      try {
        return {
          key: await removeProviderKey({
            userId: session.user.id,
            provider: params.provider,
            ...(params.expectedRevision !== undefined
              ? { expectedRevision: params.expectedRevision }
              : {}),
          }),
        };
      } catch (error) {
        throw refusal(error);
      }
    },
    available,
  ),
};
