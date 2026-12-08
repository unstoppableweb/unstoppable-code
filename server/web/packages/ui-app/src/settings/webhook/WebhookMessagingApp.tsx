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
  Notice,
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
  useSettingsBrand,
  useSettingsHost,
  useSettingsPrivacy,
} from '../host';
import { withPrivacyClass } from '../account/privacy-class';
import {
  MessagingComputerPicker,
  firstOnlineComputer,
  type MessagingComputerOption,
} from '../messaging/MessagingAppDialogs';
import {
  MESSAGING_THIS_COMPUTER_OPTION_LABEL,
  MESSAGING_TURN_ON_LABEL,
  messagingListenSaveFailedText,
  messagingNotListeningHereText,
} from '../messaging/messaging-apps-copy';
import {
  WebhookAddButton,
  WebhookItemRow,
  WebhookItems,
  WebhookTypeRow,
} from './webhook-rows';
import {
  MESSAGE_WEBHOOKS_TEXT,
  MESSAGE_WEBHOOKS_TITLE,
} from './workflow-webhook-copy';
import { useMessagingThisComputer } from '../messaging/messaging-apps-host';
import {
  messagingThisComputerSetupFailedText,
  resolveChannelComputer,
  withThisComputerOption,
} from '../messaging/this-computer-setup';
import { useChannelSetupAttempts } from '../messaging/use-channel-setup-attempts';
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
  WEBHOOK_NAME_LABEL,
  WEBHOOK_NO_COMPUTER_TEXT,
  WEBHOOK_REVOKE_LABEL,
  WEBHOOK_REVOKE_TEXT,
  WEBHOOK_TURN_ON_TEXT,
  webhookCreateRefusalText,
  webhookCurlExample,
  webhookLastUsedText,
  webhookRevokeTitle,
} from './webhook-copy';

// ---------------------------------------------------------------------------
// Message webhooks in Settings → Connections → Webhooks (CAN-9006, moved out
// of Messaging apps by personal webhook workflows), shared by desktop and
// web. Manage tokens, Create, the token shown once and Revoke are dialogs. A
// created token's value lives only in the shown-once dialog's state and is
// dropped when it closes. Where the webhook isn't offered (its flag is off)
// it has no rows.
// On a desktop, this computer is always a choice in Create, set up for
// agents or not: choosing it runs the setup every channel shares (listening
// for the webhook, Allow incoming, and a prompt-free pairing for agents) and
// waits for it before the token is made, as Connect Slack does.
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

function isHereComputer(
  computer: WebhookTokenComputer,
  thisDeviceId: string | null,
): boolean {
  return (
    thisDeviceId !== null &&
    computer.deviceId !== undefined &&
    computer.deviceId === thisDeviceId
  );
}

function listedComputerOptions(
  computers: readonly WebhookTokenComputer[],
  thisDeviceId: string | null,
): readonly MessagingComputerOption[] {
  return [...computers]
    .sort((a, b) => Number(b.online) - Number(a.online))
    .map((computer) => {
      const here = isHereComputer(computer, thisDeviceId);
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
  /** `setUp`: this computer was set up for the webhook just now. */
  readonly onCreated: (
    name: string,
    secret: string,
    remoteId: string,
    setUp: boolean,
  ) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const formId = useId();
  const nameId = useId();
  const brand = useSettingsBrand();
  const thisComputer = useMessagingThisComputer();
  // On a desktop, this computer first, even before it is set up for agents.
  const options = withThisComputerOption(
    listedComputerOptions(computers, thisComputer.deviceId),
    thisComputer,
    computers.some((computer) =>
      isHereComputer(computer, thisComputer.deviceId),
    ),
  );
  const [name, setName] = useState('');
  const [remoteId, setRemoteId] = useState(() =>
    defaultComputer(options, computers, thisComputer.deviceId),
  );
  const [refusal, setRefusal] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const attempts = useChannelSetupAttempts();
  const cancel = (): void => {
    attempts.cancel();
    onCancel();
  };
  const busy = preparing || controller.creating;
  const canCreate = name.trim() !== '' && remoteId !== null;
  /**
   * This computer is set up for agents first, and the token made only once
   * it is ready; any other computer is used as it is.
   */
  const createFor = async (tokenName: string, value: string): Promise<void> => {
    const wanted = attempts.begin();
    setRefusal(null);
    setPreparing(true);
    const target = await resolveChannelComputer(
      'webhook',
      value,
      computers.some(
        (computer) =>
          computer.remoteId === value &&
          isHereComputer(computer, thisComputer.deviceId),
      ),
      thisComputer,
    ).finally(() => setPreparing(false));
    // Closed while this computer was being set up: make no token.
    if (!wanted()) return;
    if (!target.ok) {
      setRefusal(
        messagingThisComputerSetupFailedText(
          target.reason,
          'webhook',
          brand.displayName,
        ),
      );
      return;
    }
    const result = await controller.create({
      name: tokenName,
      remoteId: target.remoteId,
    });
    if (result === null) return;
    if (result.ok)
      onCreated(
        result.token.name,
        result.secret,
        result.token.computer.remoteId,
        target.setUp,
      );
    else setRefusal(webhookCreateRefusalText(result.reason));
  };
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!canCreate || busy) return;
    void createFor(name.trim(), remoteId);
  };
  const error = refusal ?? controller.actionError?.copy ?? null;
  return (
    <DialogModal
      title={WEBHOOK_CREATE_TITLE}
      subtitle={WEBHOOK_CREATE_TEXT}
      maxWidth="sm"
      onClose={cancel}
      dataTestId="webhook-create-dialog"
      footer={
        <>
          <Button
            size="compact"
            onClick={cancel}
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
            loading={busy}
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

/** What the message webhook contributes to the Webhooks section. */
export interface MessageWebhooksPart {
  /** False where the message webhook isn't offered (its flag is off). */
  readonly offered: boolean;
  readonly loading: boolean;
  /** The parent row and its token rows. */
  readonly rows: ReactNode;
  readonly overlays: ReactNode;
}

export interface MessageWebhooksProps {
  /** The signed-in session user; a change drops pending work and reloads. */
  readonly userId: string;
  /** Whether the page offers the message webhook (its flag is on). */
  readonly offered: boolean;
  readonly children: (part: MessageWebhooksPart) => ReactNode;
}

const NOT_OFFERED: MessageWebhooksPart = {
  offered: false,
  loading: false,
  rows: null,
  overlays: null,
};

/**
 * Message webhooks in Settings → Connections → Webhooks: the parent row (the
 * messaging mark, what it does, Add) and one compact child row per token,
 * each with Manage. Add opens Create token over the page; Manage opens the
 * token list with Revoke. Message tokens still message the Orchestrator and
 * nothing else.
 */
export function MessageWebhooks({
  userId,
  offered,
  children,
}: MessageWebhooksProps): JSX.Element {
  if (!offered) return <>{children(NOT_OFFERED)}</>;
  return (
    <OfferedMessageWebhooks userId={userId}>{children}</OfferedMessageWebhooks>
  );
}

function OfferedMessageWebhooks({
  userId,
  children,
}: {
  readonly userId: string;
  readonly children: (part: MessageWebhooksPart) => ReactNode;
}): JSX.Element {
  const controller = useWebhookTokens({ userId });
  const thisComputer = useMessagingThisComputer();
  const privacy = useSettingsPrivacy();
  const addRef = useRef<HTMLButtonElement | null>(null);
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
  // the one control that changes it. A token for this computer turns it on,
  // and revoking its last token here turns it off.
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
          onCreated={(name, secret, remoteId, setUp) => {
            setDialog({ kind: 'created', name, secret });
            // The setup already turned listening on for the webhook.
            if (setUp) return;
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

  const notListeningHere =
    data !== null &&
    thisComputer.listening('webhook') === false &&
    thisComputer.setListening !== undefined &&
    tokens.some((each) => isHere(each.computer));
  const add = (
    <WebhookAddButton
      ref={addRef}
      onClick={() => setDialog({ kind: 'create', from: 'row' })}
      testId="webhook-create"
    />
  );
  const rows = (
    <WebhookTypeRow
      kind="message"
      title={MESSAGE_WEBHOOKS_TITLE}
      description={MESSAGE_WEBHOOKS_TEXT}
      action={add}
      testIdPrefix="message-webhooks"
    >
      {data === null && controller.loadError !== null ? (
        <ErrorBanner
          errorSource="webhook-load"
          className=""
          error={controller.loadError.copy}
          details={controller.loadError.details}
          onRetry={() => controller.refresh()}
        />
      ) : null}
      {tokens.length > 0 || notListeningHere ? (
        <WebhookItems testId="message-webhook-items">
          {tokens.map((each) => (
            <WebhookItemRow
              key={each.tokenId}
              kind="token"
              title={each.name}
              privateTitle
              meta={`${isHere(each.computer) ? MESSAGING_THIS_COMPUTER_OPTION_LABEL : each.computer.name} · ${webhookLastUsedText(each.lastUsedAt)}`}
              onManage={() => setDialog({ kind: 'manage' })}
              testIdPrefix={`webhook-token-row-${each.tokenId}`}
              privacy={privacy}
            />
          ))}
          {notListeningHere ? (
            <Notice
              intent="attention"
              title={messagingNotListeningHereText('webhook')}
              data-testid="webhook-not-listening"
              actions={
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
              }
            >
              {WEBHOOK_TURN_ON_TEXT}
            </Notice>
          ) : null}
        </WebhookItems>
      ) : null}
      {listenFailed ? (
        <ErrorBanner
          errorSource="webhook-listen"
          className=""
          error={messagingListenSaveFailedText('webhook')}
        />
      ) : null}
    </WebhookTypeRow>
  );
  return (
    <>
      {children({
        offered: true,
        loading: data === null && controller.loadError === null,
        rows,
        overlays,
      })}
    </>
  );
}
