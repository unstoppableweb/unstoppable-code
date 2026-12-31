import { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { BotTriggerChange } from '@canopy/protocol/bots/bot-triggers';
import type { BotWebhookHost } from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useRemoteControlStore } from '@/stores/remoteControlStore';

const FAILURES = {
  not_available: 'Bot triggers aren’t available for your account.',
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
  const [refusedUnpaired, setRefusedUnpaired] = useState(false);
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
    const device = useRemoteControlStore.getState().state.thisDevice;
    if (device === null) {
      setRefusedUnpaired(true);
      return;
    }
    busy.current = true;
    setFailure(null);
    setRefusedUnpaired(false);
    client
      .write('account.webhook.bots.rotate', {
        botId,
        deviceId: device.deviceId,
      })
      .then((result) => {
        if (!result.ok) {
          if (result.reason === 'computer_not_paired') setRefusedUnpaired(true);
          else setFailure(FAILURES[result.reason]);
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
  }, [botId, change, client, origin]);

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
  return {
    url,
    failure,
    rotate,
    remove,
    needsComputerSetup: deviceId === null || refusedUnpaired,
  };
}
