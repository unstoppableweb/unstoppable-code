'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountWebhookTokenCreateResult,
  AccountWebhookTokens,
} from '@canopy/protocol/settings/account-webhook-tokens';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';

const ERROR_SCOPE = 'webhook-token-settings';

export interface WebhookTokensController {
  /** The last good read; kept while a refresh runs or fails. */
  readonly data: AccountWebhookTokens | null;
  readonly loadError: SettingsFailure | null;
  readonly refresh: () => void;
  /** Resolves with the result, or null when the write failed (see `actionError`). */
  readonly create: (input: {
    readonly name: string;
    readonly remoteId: string;
  }) => Promise<AccountWebhookTokenCreateResult | null>;
  readonly creating: boolean;
  /** Resolves true once the token is revoked. */
  readonly revoke: (tokenId: string) => Promise<boolean>;
  readonly revokingId: string | null;
  readonly actionError: SettingsFailure | null;
  readonly clearActionError: () => void;
}

/**
 * The person's webhook tokens (CAN-9006), read through the settings client.
 * A created token's value is returned to the caller once and never kept
 * here: the dialog that shows it holds it in component state only.
 */
export function useWebhookTokens({
  userId,
}: {
  readonly userId: string;
}): WebhookTokensController {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const [data, setData] = useState<AccountWebhookTokens | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<SettingsFailure | null>(null);
  // Bumped per read and per account, so an older answer never lands.
  const generation = useRef(0);

  const refresh = useCallback((): void => {
    const current = ++generation.current;
    void client
      .read('account.webhook.tokens.read', {})
      .then((next) => {
        if (current !== generation.current) return;
        setData(next);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (current !== generation.current) return;
        setLoadError(errorCopy.loadFailure(error));
      });
  }, [client, errorCopy]);

  useEffect(() => {
    setData(null);
    setActionError(null);
    refresh();
    return (): void => {
      generation.current += 1;
    };
  }, [userId, refresh]);

  const create = useCallback(
    async (input: {
      readonly name: string;
      readonly remoteId: string;
    }): Promise<AccountWebhookTokenCreateResult | null> => {
      setCreating(true);
      setActionError(null);
      try {
        const result = await client.write(
          'account.webhook.tokens.create',
          input,
        );
        if (result.ok) refresh();
        return result;
      } catch (error) {
        setActionError(
          errorCopy.actionFailure(error, { action: 'create the token' }),
        );
        return null;
      } finally {
        setCreating(false);
      }
    },
    [client, errorCopy, refresh],
  );

  const revoke = useCallback(
    async (tokenId: string): Promise<boolean> => {
      setRevokingId(tokenId);
      setActionError(null);
      try {
        await client.write('account.webhook.tokens.revoke', { tokenId });
        setData((current) =>
          current === null
            ? current
            : {
                ...current,
                tokens: current.tokens.filter(
                  (token) => token.tokenId !== tokenId,
                ),
              },
        );
        refresh();
        return true;
      } catch (error) {
        setActionError(
          errorCopy.actionFailure(error, { action: 'revoke the token' }),
        );
        return false;
      } finally {
        setRevokingId(null);
      }
    },
    [client, errorCopy, refresh],
  );

  return {
    data,
    loadError,
    refresh,
    create,
    creating,
    revoke,
    revokingId,
    actionError,
    clearActionError: () => setActionError(null),
  };
}
