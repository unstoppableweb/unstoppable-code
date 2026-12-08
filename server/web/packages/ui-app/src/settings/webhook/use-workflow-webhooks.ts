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

/**
 * Every mounted controller's refresh. A write in one view (Connections, a
 * workflow's Trigger tab, the dialog itself) refreshes every view, so the
 * two entry points never disagree about a binding.
 */
const mountedRefreshes = new Set<() => void>();

function refreshEveryView(): void {
  for (const refresh of Array.from(mountedRefreshes)) refresh();
}

export interface WorkflowWebhooksController {
  /** The last good read; kept while a refresh runs or fails. */
  readonly data: AccountWorkflowWebhooks | null;
  readonly loadError: SettingsFailure | null;
  readonly refresh: () => void;
  readonly binding: (bindingId: string) => WorkflowWebhookBindingView | null;
  /** Reads one computer's eligible workflows and destinations, live. */
  readonly readCatalog: (
    remoteId: string,
  ) => Promise<AccountWorkflowWebhookCatalogResult | null>;
  /** Enables a binding or approves a new revision. Null when the write failed. */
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

/**
 * The person's workflow webhook bindings: the one controller the Webhooks
 * section in Connections and a workflow's Trigger tab share. `workflowKey`
 * narrows the list to one exact workflow identity (source, project,
 * repository and file or saved ID; never a display name). A token's value is
 * returned to the caller once and never kept here.
 */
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
  // Bumped per read and per account, so an older answer never lands.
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
        // A refusal can still leave a pending binding to show and retry.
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
