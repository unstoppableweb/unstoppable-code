'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountWorkflowWebhookCatalogResult,
  AccountWorkflowWebhookPublishInput,
  AccountWorkflowWebhookPublishResult,
  AccountWorkflowWebhooks,
  AccountWorkflowWebhookTokenCreateResult,
  WorkflowWebhookBindingView,
} from '@canopy/protocol/settings/account-workflow-webhooks';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';

const ERROR_SCOPE = 'workflow-webhook-settings';

const mountedRefreshes = new Set<() => void>();

function refreshEveryView(): void {
  for (const refresh of Array.from(mountedRefreshes)) refresh();
}

export interface WorkflowWebhooksController {
  readonly data: AccountWorkflowWebhooks | null;
  readonly loadError: SettingsFailure | null;
  readonly refresh: () => void;
  readonly binding: (bindingId: string) => WorkflowWebhookBindingView | null;
  readonly readCatalog: (
    remoteId: string,
  ) => Promise<AccountWorkflowWebhookCatalogResult | null>;
  readonly publish: (
    input: AccountWorkflowWebhookPublishInput,
  ) => Promise<AccountWorkflowWebhookPublishResult | null>;
  readonly publishing: boolean;
  readonly disable: (bindingId: string) => Promise<boolean>;
  readonly disablingId: string | null;
  readonly createToken: (input: {
    readonly bindingId: string;
    readonly name: string;
  }) => Promise<AccountWorkflowWebhookTokenCreateResult | null>;
  readonly creatingToken: boolean;
  readonly revokeToken: (tokenId: string) => Promise<boolean>;
  readonly revokingTokenId: string | null;
  readonly actionError: SettingsFailure | null;
  readonly clearActionError: () => void;
}

export function useWorkflowWebhooks({
  userId,
  workflowKey,
}: {
  readonly userId: string;
  readonly workflowKey?: string;
}): WorkflowWebhooksController {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const [data, setData] = useState<AccountWorkflowWebhooks | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [disablingId, setDisablingId] = useState<string | null>(null);
  const [creatingToken, setCreatingToken] = useState(false);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<SettingsFailure | null>(null);
  const generation = useRef(0);

  const refresh = useCallback((): void => {
    const current = ++generation.current;
    void client
      .read(
        'account.webhook.workflows.read',
        workflowKey === undefined ? {} : { workflowKey },
      )
      .then((next) => {
        if (current !== generation.current) return;
        setData(next);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (current !== generation.current) return;
        setLoadError(errorCopy.loadFailure(error));
      });
  }, [client, errorCopy, workflowKey]);

  useEffect(() => {
    setData(null);
    setActionError(null);
    refresh();
    mountedRefreshes.add(refresh);
    return (): void => {
      mountedRefreshes.delete(refresh);
      generation.current += 1;
    };
  }, [userId, refresh]);

  const readCatalog = useCallback(
    async (
      remoteId: string,
    ): Promise<AccountWorkflowWebhookCatalogResult | null> => {
      setActionError(null);
      try {
        return await client.read('account.webhook.workflows.catalog.read', {
          remoteId,
        });
      } catch (error) {
        setActionError(
          errorCopy.actionFailure(error, {
            action: "read that computer's workflows",
          }),
        );
        return null;
      }
    },
    [client, errorCopy],
  );

  const publish = useCallback(
    async (
      input: AccountWorkflowWebhookPublishInput,
    ): Promise<AccountWorkflowWebhookPublishResult | null> => {
      setPublishing(true);
      setActionError(null);
      try {
        const result = await client.write(
          'account.webhook.workflows.publish',
          input,
        );
        refreshEveryView();
        return result;
      } catch (error) {
        setActionError(
          errorCopy.actionFailure(error, { action: 'enable the binding' }),
        );
        refreshEveryView();
        return null;
      } finally {
        setPublishing(false);
      }
    },
    [client, errorCopy],
  );

  const disable = useCallback(
    async (bindingId: string): Promise<boolean> => {
      setDisablingId(bindingId);
      setActionError(null);
      try {
        await client.write('account.webhook.workflows.disable', { bindingId });
        refreshEveryView();
        return true;
      } catch (error) {
        setActionError(
          errorCopy.actionFailure(error, { action: 'disable the binding' }),
        );
        return false;
      } finally {
        setDisablingId(null);
      }
    },
    [client, errorCopy],
  );

  const createToken = useCallback(
    async (input: {
      readonly bindingId: string;
      readonly name: string;
    }): Promise<AccountWorkflowWebhookTokenCreateResult | null> => {
      setCreatingToken(true);
      setActionError(null);
      try {
        const result = await client.write(
          'account.webhook.workflows.tokens.create',
          input,
        );
        if (result.ok) refreshEveryView();
        return result;
      } catch (error) {
        setActionError(
          errorCopy.actionFailure(error, { action: 'create the token' }),
        );
        return null;
      } finally {
        setCreatingToken(false);
      }
    },
    [client, errorCopy],
  );

  const revokeToken = useCallback(
    async (tokenId: string): Promise<boolean> => {
      setRevokingTokenId(tokenId);
      setActionError(null);
      try {
        await client.write('account.webhook.tokens.revoke', { tokenId });
        refreshEveryView();
        return true;
      } catch (error) {
        setActionError(
          errorCopy.actionFailure(error, { action: 'revoke the token' }),
        );
        return false;
      } finally {
        setRevokingTokenId(null);
      }
    },
    [client, errorCopy],
  );

  const binding = useCallback(
    (bindingId: string): WorkflowWebhookBindingView | null =>
      data?.bindings.find((each) => each.bindingId === bindingId) ?? null,
    [data],
  );

  return {
    data,
    loadError,
    refresh,
    binding,
    readCatalog,
    publish,
    publishing,
    disable,
    disablingId,
    createToken,
    creatingToken,
    revokeToken,
    revokingTokenId,
    actionError,
    clearActionError: () => setActionError(null),
  };
}
