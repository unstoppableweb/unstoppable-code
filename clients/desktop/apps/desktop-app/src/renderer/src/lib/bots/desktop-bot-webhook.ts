/**
 * A custom Bot's webhook URL on desktop (CAN-10218). The web creates, reads
 * and revokes it (`account.webhook.bots.*`); the Bot's triggers keep its id,
 * which is what this computer matches a call against. Create URL and
 * Regenerate rotate on the web, then save the new id; Remove revokes every
 * URL of the Bot, then removes the webhook. The URL shown is always the one
 * the stored id names, read again whenever the id changes.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { BotTriggerChange } from '@canopy/protocol/bots/bot-triggers';
import type { BotWebhookHost } from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useRemoteControlStore } from '@/stores/remoteControlStore';

const FAILURES = {
  not_available: 'Bot triggers aren’t available for your account.',
  computer_not_paired:
    'Set this computer up for agents in Settings before you create a URL.',
  too_many_webhooks: 'Your account has as many webhook URLs as it can hold.',
  rotate: 'Couldn’t create the URL. Try again.',
  read: 'Couldn’t load the URL.',
  remove: 'Couldn’t remove the URL. Try again.',
} as const;

function useWebOrigin(): string | null {
  const [origin, setOrigin] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void window.api
      .getCanopyCloudBaseUrl()
      .then((base) => {
        if (live && base) setOrigin(base.replace(/\/+$/, ''));
      })
      .catch(reportClientAppError);
    return (): void => {
      live = false;
    };
  }, []);
  return origin;
}

/**
 * The Webhook tab's host for one Bot, or `undefined` without account
 * settings (signed out), where the row says the URL is available soon.
 */
export function useDesktopBotWebhook(
  botId: string,
  webhookId: string | null,
  change: (change: BotTriggerChange) => void,
): BotWebhookHost | undefined {
  const canopy = useOptionalCanopyClient();
  const client =
    canopy?.capabilities.accountOrganizationSettings === true
      ? (canopy.settings ?? null)
      : null;
  const deviceId = useRemoteControlStore(
    (store) => store.state.thisDevice?.deviceId ?? null,
  );
  const origin = useWebOrigin();
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [failure, setFailure] = useState<string | null>(null);
  // One Create, Regenerate or Remove at a time, so answers can't land out
  // of order.
  const busy = useRef(false);

  useEffect(() => {
    if (client === null || origin === null) return undefined;
    if (webhookId === null) {
      setUrl(null);
      return undefined;
    }
    let live = true;
    setUrl(undefined);
    client
      .read('account.webhook.bots.read', { webhookId })
      .then((read) => {
        if (live) setUrl(read.path === null ? null : `${origin}${read.path}`);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!live) return;
        setUrl(null);
        setFailure(FAILURES.read);
      });
    return (): void => {
      live = false;
    };
  }, [client, origin, webhookId]);

  const rotate = useCallback((): void => {
    if (client === null || origin === null || busy.current) return;
    if (deviceId === null) {
      setFailure(FAILURES.computer_not_paired);
      return;
    }
    busy.current = true;
    setFailure(null);
    client
      .write('account.webhook.bots.rotate', { botId, deviceId })
      .then((result) => {
        if (!result.ok) {
          setFailure(FAILURES[result.reason]);
          return;
        }
        setUrl(`${origin}${result.path}`);
        change({ op: 'setWebhookId', webhookId: result.webhookId });
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setFailure(FAILURES.rotate);
      })
      .finally(() => {
        busy.current = false;
      });
  }, [botId, change, client, deviceId, origin]);

  const remove = useCallback((): void => {
    if (client === null || busy.current) return;
    busy.current = true;
    setFailure(null);
    client
      .write('account.webhook.bots.revoke', { botId })
      .then(() => change({ op: 'remove', source: 'webhook' }))
      .catch((error: unknown) => {
        reportClientAppError(error);
        setFailure(FAILURES.remove);
      })
      .finally(() => {
        busy.current = false;
      });
  }, [botId, change, client]);

  if (client === null) return undefined;
  return { url, failure, rotate, remove };
}
