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

/**
 * The chat detail row: its label and the level picker, in the same row
 * and box desktop's Settings → Appearance draws. Below it, "When a turn is
 * running" while Labs "Steer by default" is on.
 */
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

/**
 * `/account/appearance`: how chats look and behave, saved on the account.
 * It holds "Chat detail", the same picture tiles desktop shows under
 * Settings → Appearance, and, while Labs "Steer by default" is on, "When a
 * turn is running" (CAN-7352), which loads on its own. The chat detail
 * level shows its requested value while the save runs and goes back if the
 * save fails. Chats read it when they load. Saves stay with the account the
 * page loaded and keep their order when the page is left and opened again
 * (`account-row-saves`).
 */
// `account.appearance` page data is empty, so the page takes no props (it
// still satisfies the registry's `SettingsPageProps` component type).
export function AppearancePage(): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ACCOUNT_APPEARANCE_ERROR_SCOPE);
  const sendWhileRunning = useSendWhileRunningAccountSetting();
  const reload = useAccountRowsReload();
  const [saved, setSaved] = useState<AccountAppearanceForAccount | null>(null);
  const [requested, setRequested] = useState<ChatDetail | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  // Bumped by Retry so the load effect runs again.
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
        // Saves finish in order, so each success is what the account holds.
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
        // Cleared whether or not the page is on screen: a kept page hidden
        // during the save keeps this state and would stay busy when shown again.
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
