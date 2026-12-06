'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Button,
  DetailMoreMenu,
  DialogModal,
  ErrorBanner,
  FormField,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsRowsGroup,
  Surface,
  TextInput,
} from '@canopy/ui-shared/components';
import { Copy, TrashIcon } from '@canopy/ui-shared/icons/AppIcons';
import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import {
  WEBHOOK_MESSAGES_PATH,
  WEBHOOK_TOKEN_NAME_MAX,
  type WebhookToken,
  type WebhookTokenComputer,
} from '@canopy/protocol/settings/account-webhook-tokens';
import {
  SettingsConfirmDialog,
  useSettingsHost,
  useSettingsPrivacy,
} from '../host';
import { withPrivacyClass } from '../account/privacy-class';
import {
  MessagingComputerPicker,
  firstOnlineComputer,
  type MessagingComputerOption,
} from '../messaging/MessagingAppDialogs';
import { MessagingAppRow } from '../messaging/MessagingAppRow';
import {
  NO_MESSAGING_CHANNEL,
  type MessagingChannelContribution,
} from '../messaging/MessagingAppsSection';
import {
  MESSAGING_THIS_COMPUTER_OPTION_LABEL,
  MESSAGING_TURN_ON_LABEL,
  messagingListenSaveFailedText,
  messagingNotListeningHereText,
} from '../messaging/messaging-apps-copy';
import { useMessagingThisComputer } from '../messaging/messaging-apps-host';
import {
  useWebhookTokens,
  type WebhookTokensController,
} from './use-webhook-tokens';
import {
  WEBHOOK_COPIED_LABEL,
  WEBHOOK_COPY_TOKEN_LABEL,
  WEBHOOK_CREATED_TEXT,
  WEBHOOK_CREATED_TITLE,
  WEBHOOK_CREATE_TEXT,
  WEBHOOK_CREATE_TITLE,
  WEBHOOK_CREATE_TOKEN_LABEL,
  WEBHOOK_EXAMPLE_LABEL,
  WEBHOOK_MANAGE_TEXT,
  WEBHOOK_MANAGE_TITLE,
  WEBHOOK_MANAGE_TOKENS_LABEL,
  WEBHOOK_NAME_LABEL,
  WEBHOOK_NOT_CONNECTED_TEXT,
  WEBHOOK_NO_COMPUTER_TEXT,
  WEBHOOK_REVOKE_LABEL,
  WEBHOOK_REVOKE_TEXT,
  WEBHOOK_TITLE,
  webhookCreateRefusalText,
  webhookCurlExample,
  webhookLastUsedText,
  webhookRevokeTitle,
  webhookTokensStateText,
} from './webhook-copy';

// ---------------------------------------------------------------------------
// The Webhook row in Settings → Connections → Messaging apps (CAN-9006),
// shared by desktop and web (mockups A1, A2, C1–C3, D4 and E3):
// - Available: "Webhook", what it's for, and Create token.
// - Connected (one or more active tokens): "Webhook", the token count and
//   the latest use, and Manage tokens.
// Manage tokens, Create, the token shown once and Revoke are dialogs. A
// created token's value lives only in the shown-once dialog's state and is
// dropped when it closes. Where the webhook isn't offered (its flag is off)
// it has no row.
// ---------------------------------------------------------------------------

type Dialog =
  | { readonly kind: 'none' }
  | { readonly kind: 'manage' }
  | { readonly kind: 'create'; readonly from: 'row' | 'manage' }
  | {
      readonly kind: 'created';
      readonly name: string;
      readonly secret: string;
    }
  | { readonly kind: 'revoke'; readonly token: WebhookToken };

function latestUse(tokens: readonly WebhookToken[]): string | null {
  let latest: string | null = null;
  for (const token of tokens) {
    if (token.lastUsedAt === null) continue;
    if (latest === null || token.lastUsedAt > latest) latest = token.lastUsedAt;
  }
  return latest;
}

function computerOptions(
  computers: readonly WebhookTokenComputer[],
  thisDeviceId: string | null,
): readonly MessagingComputerOption[] {
  return [...computers]
    .sort((a, b) => Number(b.online) - Number(a.online))
    .map((computer) => {
      const here =
        thisDeviceId !== null &&
        computer.deviceId !== undefined &&
        computer.deviceId === thisDeviceId;
      const name = here
        ? `${MESSAGING_THIS_COMPUTER_OPTION_LABEL} (${computer.name})`
        : computer.name;
      return {
        value: computer.remoteId,
        label: computer.online ? name : `${name} (offline)`,
        online: computer.online,
      };
    });
}

/** The desktop's own computer first, else the first online one. */
function defaultComputer(
  options: readonly MessagingComputerOption[],
  computers: readonly WebhookTokenComputer[],
  thisDeviceId: string | null,
): string | null {
  const here = computers.find(
    (computer) => thisDeviceId !== null && computer.deviceId === thisDeviceId,
  );
  return (
    here?.remoteId ?? firstOnlineComputer(options) ?? options[0]?.value ?? null
  );
}

function ManageTokensDialog({
  tokens,
  onCreate,
  onRevoke,
  onClose,
}: {
  readonly tokens: readonly WebhookToken[];
  readonly onCreate: () => void;
  readonly onRevoke: (token: WebhookToken) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  return (
    <DialogModal
      title={WEBHOOK_MANAGE_TITLE}
      subtitle={WEBHOOK_MANAGE_TEXT}
      maxWidth="sm"
      onClose={onClose}
      dataTestId="webhook-manage-dialog"
      footer={
        <Button
          size="compact"
          variant="primary"
          onClick={onClose}
          data-testid="webhook-manage-done"
        >
          Done
        </Button>
      }
    >
      <SettingsRowsGroup>
        {tokens.map((token) => (
          <SettingsListItemRow
            key={token.tokenId}
            dataTestId={`webhook-token-${token.tokenId}`}
            label={
              <span className="flex min-w-0 flex-col">
                <span
                  className={withPrivacyClass(
                    'truncate fg-primary',
                    privacy.blockClassName,
                  )}
                  title={token.name}
                >
                  {token.name}
                </span>
                <span
                  className={withPrivacyClass(
                    'truncate text-s fg-secondary',
                    privacy.blockClassName,
                  )}
                >
                  {`${token.computer.name} · ${webhookLastUsedText(token.lastUsedAt)}`}
                </span>
              </span>
            }
            control={
              <DetailMoreMenu
                name={token.name}
                variant="ghost"
                placement="bottom-right"
                triggerTestId={`webhook-token-${token.tokenId}-more`}
                menuTestId={`webhook-token-${token.tokenId}-menu`}
                items={[
                  {
                    id: 'revoke',
                    label: WEBHOOK_REVOKE_LABEL,
                    icon: <TrashIcon size={16} aria-hidden />,
                    testId: `webhook-token-${token.tokenId}-revoke`,
                    destructive: true,
                    onSelect: () => onRevoke(token),
                  },
                ]}
              />
            }
          />
        ))}
        <SettingsAddRow
          label={WEBHOOK_CREATE_TOKEN_LABEL}
          onClick={onCreate}
          data-testid="webhook-manage-create"
        />
      </SettingsRowsGroup>
    </DialogModal>
  );
}

function CreateTokenDialog({
  controller,
  computers,
  onCreated,
  onCancel,
}: {
  readonly controller: WebhookTokensController;
  readonly computers: readonly WebhookTokenComputer[];
  readonly onCreated: (name: string, secret: string, remoteId: string) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const formId = useId();
  const nameId = useId();
  const thisComputer = useMessagingThisComputer();
  const options = computerOptions(computers, thisComputer.deviceId);
  const [name, setName] = useState('');
  const [remoteId, setRemoteId] = useState(() =>
    defaultComputer(options, computers, thisComputer.deviceId),
  );
  const [refusal, setRefusal] = useState<string | null>(null);
  const canCreate = name.trim() !== '' && remoteId !== null;
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!canCreate || controller.creating) return;
    setRefusal(null);
    void controller.create({ name: name.trim(), remoteId }).then((result) => {
      if (result === null) return;
      if (result.ok)
        onCreated(
          result.token.name,
          result.secret,
          result.token.computer.remoteId,
        );
      else setRefusal(webhookCreateRefusalText(result.reason));
    });
  };
  const error = refusal ?? controller.actionError?.copy ?? null;
  return (
    <DialogModal
      title={WEBHOOK_CREATE_TITLE}
      subtitle={WEBHOOK_CREATE_TEXT}
      maxWidth="sm"
      onClose={onCancel}
      dataTestId="webhook-create-dialog"
      footer={
        <>
          <Button
            size="compact"
            onClick={onCancel}
            data-testid="webhook-create-cancel"
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            size="compact"
            variant="primary"
            disabled={!canCreate}
            loading={controller.creating}
            loadingLabel="Creating…"
            loadingSpinnerOnly
            data-testid="webhook-create-submit"
          >
            Create
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="flex flex-col gap-4">
        <FormField label={WEBHOOK_NAME_LABEL} id={nameId}>
          <TextInput
            id={nameId}
            density="settings"
            type="text"
            autoFocus
            required
            maxLength={WEBHOOK_TOKEN_NAME_MAX}
            value={name}
            onChange={(event) => setName(event.target.value)}
            data-testid="webhook-create-name"
          />
        </FormField>
        {options.length === 0 ? (
          <p
            className="text-s fg-secondary"
            data-testid="webhook-create-no-computer"
          >
            {WEBHOOK_NO_COMPUTER_TEXT}
          </p>
        ) : (
          <MessagingComputerPicker
            options={options}
            value={remoteId}
            onChange={setRemoteId}
            testId="webhook-create-computer"
          />
        )}
        {error === null ? null : (
          <ErrorBanner
            errorSource="webhook-create"
            className=""
            error={error}
          />
        )}
      </form>
    </DialogModal>
  );
}

function TokenCreatedDialog({
  name,
  secret,
  onDone,
}: {
  readonly name: string;
  readonly secret: string;
  readonly onDone: () => void;
}): JSX.Element {
  const host = useSettingsHost();
  const privacy = useSettingsPrivacy();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => (): void => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const copy = (): void => {
    void navigator.clipboard.writeText(secret).then(
      () => {
        setCopied(true);
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };
  return (
    <DialogModal
      title={WEBHOOK_CREATED_TITLE}
      subtitle={WEBHOOK_CREATED_TEXT}
      maxWidth="sm"
      onClose={onDone}
      dataTestId="webhook-created-dialog"
      footer={
        <>
          <Button
            size="compact"
            onClick={copy}
            data-testid="webhook-created-copy"
          >
            <Copy size={14} aria-hidden="true" />
            {copied ? WEBHOOK_COPIED_LABEL : WEBHOOK_COPY_TOKEN_LABEL}
          </Button>
          <Button
            size="compact"
            variant="primary"
            onClick={onDone}
            data-testid="webhook-created-done"
          >
            Done
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormField label={name}>
          <Surface
            variant="base"
            corner="8"
            className="overflow-hidden"
            aria-live="polite"
          >
            <code
              className={withPrivacyClass(
                'block break-all px-3 py-2 font-mono text-xs fg-primary',
                privacy.blockClassName,
              )}
              data-testid="webhook-created-token"
            >
              {secret}
            </code>
          </Surface>
        </FormField>
        <FormField label={WEBHOOK_EXAMPLE_LABEL}>
          {/* The example names the token only as `cwh_…`, so it is
              public text. */}
          <CodeBlock
            size="xs"
            wrap="anywhere"
            replay="inherit"
            data-testid="webhook-created-example"
          >
            {webhookCurlExample(`${host.webOrigin()}${WEBHOOK_MESSAGES_PATH}`)}
          </CodeBlock>
        </FormField>
      </div>
    </DialogModal>
  );
}

export interface WebhookMessagingAppProps {
  /** The signed-in session user; a change drops pending work and reloads. */
  readonly userId: string;
  /** Whether the page offers the webhook (its flag is on for this person). */
  readonly offered: boolean;
  readonly children: (webhook: MessagingChannelContribution) => ReactNode;
}

/** The webhook's contribution to the Messaging apps section. */
export function WebhookMessagingApp({
  userId,
  offered,
  children,
}: WebhookMessagingAppProps): JSX.Element {
  if (!offered) return <>{children(NO_MESSAGING_CHANNEL)}</>;
  return (
    <OfferedWebhookMessagingApp userId={userId}>
      {children}
    </OfferedWebhookMessagingApp>
  );
}

function OfferedWebhookMessagingApp({
  userId,
  children,
}: {
  readonly userId: string;
  readonly children: (webhook: MessagingChannelContribution) => ReactNode;
}): JSX.Element {
  const controller = useWebhookTokens({ userId });
  const thisComputer = useMessagingThisComputer();
  const [dialog, setDialog] = useState<Dialog>({ kind: 'none' });
  const [turningOn, setTurningOn] = useState(false);
  const [listenFailed, setListenFailed] = useState(false);
  const { data } = controller;
  const tokens = data?.tokens ?? [];
  const computers = data?.computers ?? [];
  const isHere = (computer: WebhookTokenComputer): boolean =>
    thisComputer.deviceId !== null &&
    computer.deviceId !== undefined &&
    computer.deviceId === thisComputer.deviceId;
  // Desktop only: whether this computer listens for webhook messages, and
  // the one control that changes it (the design review: Turn on in the
  // channel's row). A token for this computer turns it on, as Connect does
  // for the other channels, and revoking its last token here turns it off.
  const changeListening = (listening: boolean): Promise<void> => {
    const { setListening } = thisComputer;
    if (setListening === undefined) return Promise.resolve();
    setListenFailed(false);
    return setListening('webhook', listening).catch(() =>
      setListenFailed(true),
    );
  };
  const close = (): void => {
    controller.clearActionError();
    setDialog({ kind: 'none' });
  };
  const backToManage = (): void => {
    controller.clearActionError();
    setDialog(tokens.length > 0 ? { kind: 'manage' } : { kind: 'none' });
  };

  const overlays = (
    <>
      {dialog.kind === 'manage' ? (
        <ManageTokensDialog
          tokens={tokens}
          onCreate={() => setDialog({ kind: 'create', from: 'manage' })}
          onRevoke={(token) => setDialog({ kind: 'revoke', token })}
          onClose={close}
        />
      ) : null}
      {dialog.kind === 'create' ? (
        <CreateTokenDialog
          controller={controller}
          computers={computers}
          onCreated={(name, secret, remoteId) => {
            setDialog({ kind: 'created', name, secret });
            const computer = computers.find(
              (each) => each.remoteId === remoteId,
            );
            if (
              computer !== undefined &&
              isHere(computer) &&
              thisComputer.listening('webhook') === false
            )
              void changeListening(true);
          }}
          onCancel={dialog.from === 'manage' ? backToManage : close}
        />
      ) : null}
      {dialog.kind === 'created' ? (
        <TokenCreatedDialog
          name={dialog.name}
          secret={dialog.secret}
          onDone={close}
        />
      ) : null}
      {dialog.kind === 'revoke' ? (
        <SettingsConfirmDialog
          title={webhookRevokeTitle(dialog.token.name)}
          message={WEBHOOK_REVOKE_TEXT}
          confirmLabel={WEBHOOK_REVOKE_LABEL}
          busyLabel="Revoking…"
          busy={controller.revokingId === dialog.token.tokenId}
          destructive
          dataTestId="webhook-revoke-dialog"
          confirmTestId="webhook-revoke-confirm"
          errorMessage={controller.actionError?.copy}
          errorSource="webhook-revoke"
          onConfirm={() => {
            const revoking = dialog.token;
            void controller.revoke(revoking.tokenId).then((revoked) => {
              if (!revoked) return;
              const lastHere =
                isHere(revoking.computer) &&
                !tokens.some(
                  (other) =>
                    other.tokenId !== revoking.tokenId &&
                    isHere(other.computer),
                );
              if (lastHere && thisComputer.listening('webhook') === true)
                void changeListening(false);
              setDialog(
                tokens.length > 1 ? { kind: 'manage' } : { kind: 'none' },
              );
            });
          }}
          onCancel={backToManage}
        />
      ) : null}
    </>
  );

  if (data === null) {
    if (controller.loadError === null)
      return <>{children({ entries: [], overlays, loading: true })}</>;
    return (
      <>
        {children({
          loading: false,
          overlays,
          entries: [
            {
              key: 'webhook',
              connected: false,
              row: (
                <MessagingAppRow
                  channel="webhook"
                  title={WEBHOOK_TITLE}
                  state={WEBHOOK_NOT_CONNECTED_TEXT}
                  testIdPrefix="webhook"
                >
                  <ErrorBanner
                    errorSource="webhook-load"
                    className=""
                    error={controller.loadError.copy}
                    details={controller.loadError.details}
                    onRetry={() => controller.refresh()}
                  />
                </MessagingAppRow>
              ),
            },
          ],
        })}
      </>
    );
  }

  const connected = tokens.length > 0;
  const notListeningHere =
    thisComputer.listening('webhook') === false &&
    thisComputer.setListening !== undefined &&
    tokens.some((each) => isHere(each.computer));
  const listenError = listenFailed ? (
    <ErrorBanner
      errorSource="webhook-listen"
      className=""
      error={messagingListenSaveFailedText('webhook')}
    />
  ) : null;
  // Web, with no computer set up for agents and no token: the section says
  // how to get one instead.
  const noComputer =
    !connected && computers.length === 0 && thisComputer.deviceId === null;
  return (
    <>
      {children({
        loading: false,
        overlays,
        noComputer,
        entries: [
          {
            key: 'webhook',
            connected,
            row: (
              <MessagingAppRow
                channel="webhook"
                title={WEBHOOK_TITLE}
                state={
                  notListeningHere
                    ? messagingNotListeningHereText('webhook')
                    : connected
                      ? webhookTokensStateText(tokens.length, latestUse(tokens))
                      : WEBHOOK_NOT_CONNECTED_TEXT
                }
                attention={notListeningHere}
                working={
                  connected &&
                  !notListeningHere &&
                  tokens.some(
                    (each) => isHere(each.computer) || each.computer.online,
                  )
                }
                testIdPrefix="webhook"
                status={connected ? 'connected' : 'not_connected'}
                fix={
                  notListeningHere ? (
                    <Button
                      size="compact"
                      variant="secondary"
                      aria-disabled={turningOn}
                      aria-busy={turningOn}
                      onClick={() => {
                        if (turningOn) return;
                        setTurningOn(true);
                        void changeListening(true).finally(() =>
                          setTurningOn(false),
                        );
                      }}
                      data-testid="webhook-turn-on"
                    >
                      {MESSAGING_TURN_ON_LABEL}
                    </Button>
                  ) : (
                    <Button
                      size="compact"
                      variant="secondary"
                      onClick={() =>
                        setDialog(
                          connected
                            ? { kind: 'manage' }
                            : { kind: 'create', from: 'row' },
                        )
                      }
                      data-testid={
                        connected ? 'webhook-manage' : 'webhook-create'
                      }
                    >
                      {connected
                        ? WEBHOOK_MANAGE_TOKENS_LABEL
                        : WEBHOOK_CREATE_TOKEN_LABEL}
                    </Button>
                  )
                }
              >
                {listenError}
              </MessagingAppRow>
            ),
          },
        ],
      })}
    </>
  );
}
