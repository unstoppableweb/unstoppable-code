'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  accountAppearanceForAccountSchema,
  accountAppearanceSchema,
  DEFAULT_CHAT_DETAIL,
  type AccountAppearanceForAccount,
  type ChatDetail,
} from '@canopy/protocol/chat-detail';
import {
  CHAT_DETAIL_LABEL,
  CHAT_DETAIL_COPY,
  ChatDetailControl,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  SettingsRowsGroup,
  SettingsRowsRow,
  Skeleton,
} from '@canopy/ui-shared/components';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy } from '../errors';
import type { SettingsFailure } from '../errors';
import {
  SendWhileRunningAccountRow,
  useSendWhileRunningAccountSetting,
  type SendWhileRunningAccountSetting,
} from './SendWhileRunningAccountRow';
import {
  ACCOUNT_CHANGED_COPY,
  loadAccountRow,
  queueAccountRowSave,
  useAccountRowsReload,
} from './account-row-saves';

const ACCOUNT_APPEARANCE_ERROR_SCOPE = 'settings.account.appearance';

function parseChatDetail(value: unknown): ChatDetail {
  const parsed = accountAppearanceSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid account appearance response');
  return parsed.data.chatDetail;
}

function parseLoad(value: unknown): AccountAppearanceForAccount {
  const parsed = accountAppearanceForAccountSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid account appearance response');
  return parsed.data;
}

const noop = (): void => undefined;

function ChatsCard({
  value,
  onChange,
  error,
  sendWhileRunning = null,
}: {
  readonly value: ChatDetail;
  readonly onChange: (chatDetail: ChatDetail) => void;
  readonly error: SettingsFailure | null;
  readonly sendWhileRunning?: SendWhileRunningAccountSetting | null;
}): JSX.Element {
  return (
    <SettingsRowsGroup dataTestId="account-appearance-chats">
      <SettingsRowsRow
        label={CHAT_DETAIL_LABEL}
        description={CHAT_DETAIL_COPY[value].description}
        dataTestId="settings-chat-detail-row"
        control={<ChatDetailControl value={value} onChange={onChange} />}
      >
        {error !== null && (
          <ErrorBanner
            errorSource="chats-card"
            className=""
            error={error?.copy}
            details={error?.details}
          />
        )}
      </SettingsRowsRow>
      {sendWhileRunning !== null && (
        <SendWhileRunningAccountRow setting={sendWhileRunning} />
      )}
    </SettingsRowsGroup>
  );
}

export function AppearancePage(): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ACCOUNT_APPEARANCE_ERROR_SCOPE);
  const sendWhileRunning = useSendWhileRunningAccountSetting();
  const reload = useAccountRowsReload();
  const [saved, setSaved] = useState<AccountAppearanceForAccount | null>(null);
  const [requested, setRequested] = useState<ChatDetail | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const next = await loadAccountRow('chatDetail', async () =>
          parseLoad(await client.read('account.appearance.read', {})),
        );
        if (!active || next === null) return;
        setSaved(next);
        setLoadError(null);
      } catch (caught: unknown) {
        if (active) setLoadError(errorCopy.loadFailure(caught));
      }
    };
    void load();
    return (): void => {
      active = false;
    };
  }, [client, errorCopy, loadAttempt, reload]);

  const retryLoad = useCallback((): void => {
    setLoadError(null);
    setSaved(null);
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  const account = saved?.account ?? null;
  const onChange = useCallback(
    (chatDetail: ChatDetail): void => {
      if (account === null) return;
      setRequested(chatDetail);
      setError(null);
      queueAccountRowSave({
        key: 'chatDetail',
        account,
        write: async () =>
          parseChatDetail(
            await client.write('account.appearance.update', {
              chatDetail,
              account,
            }),
          ),
        onSaved: (next) => {
          if (mounted.current) setSaved({ chatDetail: next, account });
        },
        onFailed: (caught) => {
          if (mounted.current)
            setError(
              errorCopy.actionFailure(caught, { action: 'save your choice' }),
            );
        },
        onRefused: () => {
          if (mounted.current) setError({ copy: ACCOUNT_CHANGED_COPY });
        },
        onSettled: () => setRequested(null),
      });
    },
    [account, client, errorCopy],
  );

  const shown = requested ?? saved?.chatDetail ?? null;
  return (
    <div className="flex flex-col gap-6" data-testid="account-appearance-page">
      {loadError !== null ? (
        <ErrorBanner
          errorSource="appearance-page-load"
          error={loadError?.copy}
          details={loadError?.details}
          onRetry={retryLoad}
        />
      ) : shown === null ? (
        <DelayedLoadingPlaceholder>
          <Skeleton
            loading
            label="Loading appearance settings"
            testId="settings-skeleton-form"
          >
            <ChatsCard
              value={DEFAULT_CHAT_DETAIL}
              onChange={noop}
              error={null}
            />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      ) : (
        <ChatsCard
          value={shown}
          onChange={onChange}
          error={error}
          sendWhileRunning={sendWhileRunning}
        />
      )}
    </div>
  );
}
